import { env } from "cloudflare:workers"
import { and, eq } from "drizzle-orm"
import { drizzle } from "drizzle-orm/d1"
import { Effect, Layer } from "effect"
import { describe, expect, it } from "vitest"
import { D1Binding } from "../src/storage/D1.ts"
import {
  PluginStore,
  layer as plugins,
} from "../src/persistence/PluginStore.ts"
import {
  ConnectionStore,
  layer as connections,
} from "../src/persistence/ConnectionStore.ts"
import {
  ImportArchive,
  layer as archives,
} from "../src/persistence/ImportArchive.ts"
import type { Payload, Provenance, Scope } from "../src/persistence/Model.ts"
import {
  connectionOwners,
  connectionRecords,
  pluginRecords,
} from "../src/persistence/schema.ts"

const layer = Layer.mergeAll(plugins, connections, archives).pipe(
  Layer.provide(Layer.succeed(D1Binding, env.DB)),
)
const run = <A, E>(
  effect: Effect.Effect<A, E, PluginStore | ConnectionStore | ImportArchive>,
) => Effect.runPromise(effect.pipe(Effect.provide(layer)))
const scope: Scope = { _tag: "Workspace", workspaceId: "workspace" }
const provenance: Provenance = {
  sourceStore: "plugin_kv_asphodel",
  sourceKey: "spool",
  sourceVersion: "legacy-v1",
  importId: null,
}
const bytes: Payload = { _tag: "Bytes", base64: "AP+A8J+YgA==" }

describe("cloud auxiliary persistence", () => {
  it("guards concurrent plugin writes, keeps opaque bytes and tombstone revisions, and isolates namespaces across pages", async () => {
    await run(
      Effect.gen(function* () {
        const store = yield* PluginStore
        const address = { scope, plugin: "asphodel", key: "spool" }
        const first = yield* store.compareAndSet({
          ...address,
          expectedRevision: 0,
          value: bytes,
          provenance,
        })
        expect(first).toEqual({
          key: "spool",
          revision: 1,
          value: bytes,
          provenance,
        })
        const competing = yield* Effect.all(
          [
            store
              .compareAndSet({
                ...address,
                expectedRevision: 1,
                value: { _tag: "Json", content: { pending: ["one"] } },
                provenance,
              })
              .pipe(Effect.result),
            store
              .compareAndSet({
                ...address,
                expectedRevision: 1,
                value: { _tag: "Json", content: { pending: ["two"] } },
                provenance,
              })
              .pipe(Effect.result),
          ],
          { concurrency: 2 },
        )
        expect(
          competing.filter((result) => result._tag === "Success"),
        ).toHaveLength(1)
        expect(
          competing.filter((result) => result._tag === "Failure"),
        ).toHaveLength(1)
        expect((yield* store.get(address))?.revision).toBe(2)
        yield* store.compareAndSet({
          ...address,
          expectedRevision: 2,
          value: null,
          provenance,
        })
        expect(
          (yield* store
            .compareAndSet({
              ...address,
              expectedRevision: 0,
              value: bytes,
              provenance,
            })
            .pipe(Effect.flip)).reason,
        ).toBe("conflict")
        expect((yield* store.get(address))?.value).toBeNull()

        const machineScope: Scope = {
          _tag: "Machine",
          workspaceId: "workspace",
          machineId: "desktop",
        }
        yield* store.compareAndSet({
          ...address,
          scope: machineScope,
          expectedRevision: 0,
          value: bytes,
          provenance,
        })
        expect(
          (yield* store.get({ ...address, scope: machineScope }))?.value,
        ).toEqual(bytes)
        expect(
          yield* store.get({
            ...address,
            scope: { ...machineScope, machineId: "laptop" },
          }),
        ).toBeNull()
        expect(
          yield* store.get({
            ...address,
            scope: { ...machineScope, workspaceId: "other" },
          }),
        ).toBeNull()
        expect(yield* store.get({ ...address, plugin: "sentry" })).toBeNull()
        for (const key of ["a", "b", "c"])
          yield* store.compareAndSet({
            ...address,
            key,
            expectedRevision: 0,
            value: bytes,
            provenance,
          })
        const firstPage = yield* store.list({
          scope,
          plugin: "asphodel",
          limit: 2,
        })
        expect(firstPage.items.map((row) => row.key)).toEqual(["a", "b"])
        expect(firstPage.next).toBe("b")
        const next = yield* store.list({
          scope,
          plugin: "asphodel",
          limit: 2,
          after: "b",
        })
        expect(next.items.map((row) => row.key)).toEqual(["c", "spool"])
        expect(next.next).toBeNull()
        expect(
          (yield* store
            .list({ scope, plugin: "asphodel", limit: 51 })
            .pipe(Effect.flip)).reason,
        ).toBe("invalid_input")
        expect(
          (yield* store
            .compareAndSet({
              ...address,
              key: "huge",
              expectedRevision: 0,
              value: { _tag: "Json", content: "x".repeat(8 * 1024 * 1024) },
              provenance,
            })
            .pipe(Effect.flip)).reason,
        ).toBe("invalid_input")
      }),
    )
  })

  it("refuses corrupt persisted plugin data without dropping source content", async () => {
    await run(
      Effect.gen(function* () {
        const store = yield* PluginStore
        yield* store.compareAndSet({
          scope,
          plugin: "asphodel",
          key: "spool",
          expectedRevision: 0,
          value: bytes,
          provenance,
        })
      }),
    )
    await drizzle(env.DB)
      .update(pluginRecords)
      .set({ value: '{"_tag":"Bytes","base64":"not bytes!"}' })
      .where(
        and(
          eq(pluginRecords.workspaceId, "workspace"),
          eq(pluginRecords.key, "spool"),
        ),
      )
    await run(
      Effect.gen(function* () {
        const store = yield* PluginStore
        expect(
          (yield* store
            .get({ scope, plugin: "asphodel", key: "spool" })
            .pipe(Effect.flip)).reason,
        ).toBe("corrupt_store")
      }),
    )
  })

  it("designates one connector for every shard and guards owner-scoped resume updates", async () => {
    await run(
      Effect.gen(function* () {
        const store = yield* ConnectionStore
        const owner = { workspaceId: "workspace", connectorId: "desktop" }
        const intruder = { ...owner, connectorId: "laptop" }
        const address = { connectionId: "discord", shardId: "0" }
        yield* store.designate(owner, { connectionId: "discord" })
        yield* store.designate(owner, { connectionId: "discord" })
        expect(
          (yield* store
            .designate(intruder, { connectionId: "discord" })
            .pipe(Effect.flip)).reason,
        ).toBe("forbidden")
        const resume: Payload = {
          _tag: "Json",
          content: {
            sessionId: "gateway-session",
            sequence: 42,
            resumeUrl: "wss://gateway.example",
          },
        }
        yield* store.update(owner, { ...address, expectedRevision: 0, resume })
        expect((yield* store.get(owner, address))?.resume).toEqual(resume)
        expect(
          (yield* store.get(intruder, address).pipe(Effect.flip)).reason,
        ).toBe("forbidden")
        expect(
          (yield* store
            .update(intruder, {
              ...address,
              shardId: "1",
              expectedRevision: 0,
              resume,
            })
            .pipe(Effect.flip)).reason,
        ).toBe("forbidden")
        const results = yield* Effect.all(
          [
            store
              .update(owner, { ...address, expectedRevision: 1, resume: null })
              .pipe(Effect.result),
            store
              .update(owner, { ...address, expectedRevision: 1, resume })
              .pipe(Effect.result),
          ],
          { concurrency: 2 },
        )
        expect(
          results.filter((result) => result._tag === "Success"),
        ).toHaveLength(1)
        expect((yield* store.get(owner, address))?.revision).toBe(2)
        yield* store.update(owner, {
          ...address,
          shardId: "1",
          expectedRevision: 0,
          resume,
        })
        const page = yield* store.list(owner, {
          connectionId: "discord",
          limit: 1,
        })
        expect(page.items.map((row) => row.shardId)).toEqual(["0"])
        expect(page.next).toBe("0")
        expect(
          (yield* store.list(owner, {
            connectionId: "discord",
            limit: 1,
            after: "0",
          })).items.map((row) => row.shardId),
        ).toEqual(["1"])
        expect(
          (yield* store
            .list(
              { ...owner, workspaceId: "other" },
              { connectionId: "discord", limit: 1 },
            )
            .pipe(Effect.flip)).reason,
        ).toBe("not_found")
        // Simulate tenure changes in storage; no transfer endpoint exists yet.
        const preserved = yield* store.get(owner, address)
        for (const [connectorId, ownershipGeneration] of [
          ["laptop", 2],
          ["desktop", 3],
        ] as const) {
          yield* Effect.promise(() =>
            drizzle(env.DB).batch([
              drizzle(env.DB)
                .update(connectionOwners)
                .set({ connectorId, ownershipGeneration }),
              drizzle(env.DB).update(connectionRecords).set({ connectorId }),
            ]),
          )
          for (const read of [
            store.get(owner, address).pipe(Effect.asVoid),
            store
              .list(owner, { connectionId: "discord", limit: 1 })
              .pipe(Effect.asVoid),
            store
              .update(owner, {
                ...address,
                expectedRevision: 2,
                resume: null,
              })
              .pipe(Effect.asVoid),
          ])
            expect((yield* read.pipe(Effect.flip)).reason).toBe("forbidden")
          const current = { ...owner, connectorId, ownershipGeneration }
          expect(yield* store.get(current, address)).toEqual(preserved)
        }
      }),
    )
  })

  it("retains versioned source history idempotently and exports immutable bounded pages only after sealing", async () => {
    await run(
      Effect.gen(function* () {
        const archive = yield* ImportArchive
        const identity = { workspaceId: "workspace", importId: "import-1" }
        const source = {
          archiveVersion: 1,
          sourceId: "desktop-sqlite-export",
          sourceVersion: "legacy-v1",
          exportedAt: 1234,
          metadata: {
            _tag: "Json",
            content: { chad_meta: { schema: 7 }, migrationHashes: ["hash"] },
          },
        } satisfies Parameters<typeof archive.register>[0]["source"]
        yield* archive.register({ ...identity, source })
        expect(yield* archive.register({ ...identity, source })).toEqual(source)
        expect(
          (yield* archive
            .register({ ...identity, source: { ...source, exportedAt: 1235 } })
            .pipe(Effect.flip)).reason,
        ).toBe("conflict")
        const store = { ...identity, sourceStore: "cluster_runner_locks" }
        const record = {
          sourceKey: "a",
          sourceVersion: "legacy-v1",
          disposition: "retained_history",
          payload: bytes,
          provenance: {
            ...provenance,
            sourceStore: store.sourceStore,
            sourceKey: "a",
            importId: identity.importId,
          },
        } satisfies Parameters<typeof archive.retain>[0]["record"]
        expect(yield* archive.retain({ ...store, record })).toEqual(record)
        expect(yield* archive.retain({ ...store, record })).toEqual(record)
        expect(
          (yield* archive
            .retain({
              ...store,
              record: {
                ...record,
                payload: { _tag: "Json", content: "changed" },
              },
            })
            .pipe(Effect.flip)).reason,
        ).toBe("conflict")
        for (const sourceKey of ["b", "c"])
          yield* archive.retain({
            ...store,
            record: {
              ...record,
              sourceKey,
              provenance: { ...record.provenance, sourceKey },
            },
          })
        expect(
          (yield* archive.exportPage({ ...store, limit: 2 }).pipe(Effect.flip))
            .reason,
        ).toBe("conflict")
        yield* archive.seal(identity)
        const first = yield* archive.exportPage({ ...store, limit: 2 })
        expect(first.source).toEqual(source)
        expect(first.items.map((row) => row.sourceKey)).toEqual(["a", "b"])
        expect(first.next).toBe("b")
        expect(first.items[0]?.payload).toEqual(bytes)
        const last = yield* archive.exportPage({
          ...store,
          after: "b",
          limit: 2,
        })
        expect(last.items.map((row) => row.sourceKey)).toEqual(["c"])
        expect(last.next).toBeNull()
        expect(
          (yield* archive
            .retain({
              ...store,
              record: {
                ...record,
                sourceKey: "d",
                provenance: { ...record.provenance, sourceKey: "d" },
              },
            })
            .pipe(Effect.flip)).reason,
        ).toBe("conflict")
        expect(yield* archive.retain({ ...store, record })).toEqual(record)
        expect(
          (yield* archive.listStores({ ...identity, limit: 1 })).items,
        ).toEqual(["cluster_runner_locks"])
        expect(
          (yield* archive
            .source({ ...identity, workspaceId: "other" })
            .pipe(Effect.flip)).reason,
        ).toBe("not_found")
      }),
    )
  })
})
