import { createHash } from "node:crypto"
import { env } from "cloudflare:workers"
import { Effect, Layer, Schema } from "effect"
import { expect, it } from "vitest"
import { canonicalJson } from "../../src/shared/HistoryCodec.ts"
import { ImportInvalid } from "../src/import/Envelope.ts"
import { gateLayer, ImportGate } from "../src/import/Gate.ts"
import {
  makePagedProtocol,
  OperationPageBytes,
  SourceChunkBytes,
} from "../src/import/Paged.ts"
import { planImport, sha256 } from "../src/import/Plan.ts"
import { ImportAuthorization } from "../src/import/Writer.ts"
import {
  ImportArchive,
  layer as archives,
} from "../src/persistence/ImportArchive.ts"
import * as M from "../src/persistence/Model.ts"
import {
  PluginStore,
  layer as plugins,
} from "../src/persistence/PluginStore.ts"
import { D1Binding } from "../src/storage/D1.ts"

const Operation = Schema.Struct({
  _tag: Schema.Literal("PutPlugin"),
  key: M.Identifier,
  value: M.Payload,
})
const protocol = makePagedProtocol(Operation)
const storage = Layer.mergeAll(
  plugins,
  archives,
  gateLayer.pipe(Layer.provide(plugins)),
).pipe(Layer.provide(Layer.succeed(D1Binding, env.DB)))

const prepare = (size: number) =>
  Effect.gen(function* () {
    const records = [
      [{ type: "text", value: "source-private-".repeat(Math.ceil(size / 15)) }],
    ]
    const sql = "CREATE TABLE audit (value TEXT)"
    const text = JSON.stringify({
      format: "chad-sqlite-export",
      version: 1,
      provenance: {
        sourceFile: "fixture.sqlite",
        exportedAt: "2026-12-18T00:00:00Z",
        sqliteVersion: "3.53.0",
        userVersion: 0,
        schemaVersion: 1,
        snapshot: "sqlite-read-transaction",
      },
      schema: [{ type: "table", name: "audit", tableName: "audit", sql }],
      tables: [
        {
          name: "audit",
          columns: ["value"],
          rowCount: 1,
          recordBytes: new TextEncoder().encode(JSON.stringify(records[0]))
            .byteLength,
          records,
        },
      ],
    })
    const plan = yield* planImport(text, {
      workspaceId: "workspace",
      importId: "paged-import",
      sourceId: "fixture",
      sessions: [],
      timers: [],
      namespaces: [],
      retained: [
        {
          table: "audit",
          expectedSql: sql,
          disposition: "retained-archive",
          reason: "Owner retained exact historical audit data",
        },
      ],
    })
    const operations = Array.from({ length: 35 }, (_, index) =>
      Operation.make({
        _tag: "PutPlugin",
        key: `row-${index}`,
        value: { _tag: "Json", content: "normalized-private-".repeat(4500) },
      }),
    )
    return { text, ...(yield* protocol.prepare(text, plan, operations)) }
  })

it("imports a 10 MiB source through bounded durable pages and recovers after a committed write without opening the gate", async () => {
  const prepared = await Effect.runPromise(prepare(10 * 1024 * 1024))
  expect(new TextEncoder().encode(prepared.text).byteLength).toBeGreaterThan(
    9 * 1024 * 1024,
  )
  expect(prepared.manifest.sourceBytes).toBeLessThan(11 * 1024 * 1024)
  expect(prepared.manifest.pages.length).toBeGreaterThan(2)
  expect(
    prepared.manifest.pages.every(
      (page) => page.bytes <= OperationPageBytes && page.count <= 32,
    ),
  ).toBe(true)
  const owner = {
    workspaceId: prepared.manifest.workspaceId,
    importId: prepared.manifest.importId,
    planDigest: prepared.manifest.planDigest,
  }
  const authorization = Layer.succeed(ImportAuthorization, {
    authorize: (request) =>
      request.workspaceId === owner.workspaceId &&
      request.importId === owner.importId &&
      request.sourceDigest === prepared.manifest.sourceDigest &&
      request.planDigest === owner.planDigest
        ? Effect.void
        : Effect.fail(new ImportInvalid({ reason: "Authorization" })),
  })
  let interruptAfterWrite = true
  const targets = Layer.effect(
    protocol.PagedTargets,
    Effect.gen(function* () {
      const store = yield* PluginStore
      const gate = yield* ImportGate
      return protocol.PagedTargets.of({
        apply: Effect.fnUntraced(function* (identity, operations) {
          expect((yield* gate.status)?.phase).toBe("Activating")
          for (const operation of operations) {
            const address = {
              scope: M.Scope.make({
                _tag: "Workspace",
                workspaceId: identity.workspaceId,
              }),
              plugin: "fixture-normalized",
              key: operation.key,
            }
            const previous = yield* store
              .get(address)
              .pipe(
                Effect.mapError(
                  () => new ImportInvalid({ reason: "Conflict" }),
                ),
              )
            if (previous === null) {
              yield* store
                .compareAndSet({
                  ...address,
                  expectedRevision: 0,
                  value: operation.value,
                  provenance: {
                    sourceStore: "fixture",
                    sourceKey: operation.key,
                    sourceVersion: identity.sourceDigest,
                    importId: identity.importId,
                  },
                })
                .pipe(
                  Effect.mapError(
                    () => new ImportInvalid({ reason: "Conflict" }),
                  ),
                )
            } else {
              expect(previous.value).toEqual(operation.value)
              expect(previous.revision).toBe(1)
            }
            if (interruptAfterWrite) {
              interruptAfterWrite = false
              return yield* new ImportInvalid({ reason: "Target" })
            }
          }
        }),
      })
    }),
  ).pipe(Layer.provide(storage))
  const app = Layer.mergeAll(storage, authorization, targets)
  const run = <A, E>(
    effect: Effect.Effect<
      A,
      E,
      | ImportGate
      | PluginStore
      | ImportArchive
      | ImportAuthorization
      | typeof protocol.PagedTargets.Identifier
    >,
  ) => Effect.runPromise(effect.pipe(Effect.provide(app)))

  await run(protocol.begin(prepared.manifest))
  for (const [index, base64] of prepared.sourceChunks.entries()) {
    expect(base64.length).toBeLessThanOrEqual(
      4 * Math.ceil(SourceChunkBytes / 3),
    )
    await run(protocol.putSource({ ...owner, index, base64 }))
  }
  for (const [index, text] of prepared.recordPages.entries()) {
    await run(protocol.putPage({ ...owner, index, text }))
  }
  expect(
    (await run(protocol.applyPage({ ...owner, index: 0 }).pipe(Effect.flip)))
      .reason,
  ).toBe("Blocked")
  expect(
    (await run(protocol.verifySource({ ...owner, index: 1 }).pipe(Effect.flip)))
      .reason,
  ).toBe("Blocked")
  for (const index of prepared.sourceChunks.keys()) {
    await run(protocol.verifySource({ ...owner, index }))
  }
  expect(
    (await run(protocol.applyPage({ ...owner, index: 0 }).pipe(Effect.flip)))
      .reason,
  ).toBe("Target")
  expect(
    await run(
      Effect.gen(function* () {
        return yield* (yield* ImportGate).executionAllowed
      }),
    ),
  ).toBe(false)
  for (const index of prepared.recordPages.keys()) {
    const result = await run(protocol.applyPage({ ...owner, index }))
    expect(result.operationalMigrationComplete).toBe(false)
    expect(result.nextCursor).toBe(
      index + 1 === prepared.recordPages.length ? null : index + 1,
    )
  }
  expect(
    (await run(protocol.applyPage({ ...owner, index: 0 }))).nextCursor,
  ).toBe(1)
  expect(await run(protocol.applied(owner))).toMatchObject({
    preparedPagesApplied: true,
    operationalMigrationComplete: false,
    liveHandoverAuthorized: false,
  })
  await run(
    Effect.gen(function* () {
      const store = yield* PluginStore
      const page = yield* store.listHeads({
        scope: M.Scope.make({
          _tag: "Workspace",
          workspaceId: owner.workspaceId,
        }),
        plugin: "fixture-normalized",
        limit: 50,
      })
      expect(page.items).toHaveLength(35)
      expect(page.items.every((record) => record.revision === 1)).toBe(true)
      expect((yield* (yield* ImportGate).status)?.phase).toBe("Activating")
      expect(yield* (yield* ImportGate).executionAllowed).toBe(false)
      const hash = createHash("sha256")
      let after: string | undefined
      const archive = yield* ImportArchive
      for (;;) {
        const page = yield* archive.exportPage({
          workspaceId: owner.workspaceId,
          importId: owner.importId,
          sourceStore: "sqlite-envelope",
          limit: 1,
          ...(after === undefined ? {} : { after }),
        })
        for (const record of page.items) {
          if (record.payload._tag !== "Bytes")
            throw new Error("Expected source bytes")
          hash.update(
            yield* Schema.decodeEffect(Schema.Uint8ArrayFromBase64)(
              record.payload.base64,
            ),
          )
        }
        if (page.next === null) break
        after = page.next
      }
      expect(hash.digest("hex")).toBe(prepared.manifest.sourceDigest)
    }),
  )
}, 120000)

it("rejects changed approval, source bytes and operation pages before native writes and stays closed on incomplete archives", async () => {
  const prepared = await Effect.runPromise(prepare(100))
  const owner = {
    workspaceId: prepared.manifest.workspaceId,
    importId: prepared.manifest.importId,
    planDigest: prepared.manifest.planDigest,
  }
  const app = Layer.mergeAll(
    storage,
    Layer.succeed(ImportAuthorization, {
      authorize: (request) =>
        request.planDigest === owner.planDigest
          ? Effect.void
          : Effect.fail(new ImportInvalid({ reason: "Authorization" })),
    }),
  )
  const run = <A, E>(
    effect: Effect.Effect<
      A,
      E,
      ImportGate | PluginStore | ImportArchive | ImportAuthorization
    >,
  ) => Effect.runPromise(effect.pipe(Effect.provide(app)))
  expect(
    (
      await run(
        protocol
          .begin({ ...prepared.manifest, sourceId: "changed" })
          .pipe(Effect.flip),
      )
    ).reason,
  ).toBe("Conflict")
  const alternateBody = {
    ...prepared.manifest,
    sourceId: "changed",
    planDigest: undefined,
  }
  const { planDigest: _, ...body } = alternateBody
  const changed = {
    ...body,
    planDigest: await Effect.runPromise(sha256(canonicalJson(body))),
  }
  expect((await run(protocol.begin(changed).pipe(Effect.flip))).reason).toBe(
    "Authorization",
  )
  await run(protocol.begin(prepared.manifest))
  expect(
    (
      await run(
        protocol
          .putSource({ ...owner, index: 0, base64: btoa("wrong") })
          .pipe(Effect.flip),
      )
    ).reason,
  ).toBe("Conflict")
  expect(
    (
      await run(
        protocol
          .putPage({
            ...owner,
            index: 0,
            text: JSON.stringify({
              version: 1,
              operations: [{ sql: "DELETE FROM execution_sessions" }],
            }),
          })
          .pipe(Effect.flip),
      )
    ).reason,
  ).toBe("Conflict")
  expect(
    (await run(protocol.verifySource({ ...owner, index: 0 }).pipe(Effect.flip)))
      .reason,
  ).toBe("Blocked")
  const base64 = prepared.sourceChunks[0]
  await run(protocol.putSource({ ...owner, index: 0, base64 }))
  await run(protocol.verifySource({ ...owner, index: 0 }))
  expect(
    await run(
      Effect.gen(function* () {
        return yield* (yield* ImportGate).executionAllowed
      }),
    ),
  ).toBe(false)
})

it("rejects an approved page with a correct hash when its operation is outside the fixed target schema", async () => {
  const prepared = await Effect.runPromise(prepare(100))
  const text = JSON.stringify({
    version: 1,
    operations: [
      {
        _tag: "PutPlugin",
        key: "unsafe",
        value: { _tag: "Json", content: "fixture" },
        sql: "DELETE FROM execution_sessions",
      },
    ],
  })
  const { planDigest: _, ...original } = prepared.manifest
  const body = {
    ...original,
    pages: [
      {
        digest: await Effect.runPromise(sha256(text)),
        bytes: new TextEncoder().encode(text).byteLength,
        first: 0,
        count: 1,
        weight: 1,
      },
    ],
    totalOperations: 1,
  }
  const manifest = {
    ...body,
    planDigest: await Effect.runPromise(sha256(canonicalJson(body))),
  }
  const owner = {
    workspaceId: manifest.workspaceId,
    importId: manifest.importId,
    planDigest: manifest.planDigest,
  }
  const app = Layer.mergeAll(
    storage,
    Layer.succeed(ImportAuthorization, {
      authorize: (request) =>
        request.planDigest === owner.planDigest
          ? Effect.void
          : Effect.fail(new ImportInvalid({ reason: "Authorization" })),
    }),
  )
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* protocol.begin(manifest)
      expect(
        (yield* protocol
          .putPage({
            ...owner,
            index: 0,
            text,
          })
          .pipe(Effect.flip)).reason,
      ).toBe("Envelope")
      expect(
        yield* (yield* PluginStore).get({
          scope: M.Scope.make({
            _tag: "Workspace",
            workspaceId: owner.workspaceId,
          }),
          plugin: "fixture-normalized",
          key: "unsafe",
        }),
      ).toBeNull()
      expect(yield* (yield* ImportGate).executionAllowed).toBe(false)
    }).pipe(Effect.provide(app)),
  )
})
