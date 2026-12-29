import { expect, test } from "bun:test"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { ReplicaPersistence } from "@yielded/sync/client/ReplicaPersistence"
import { Deferred, Effect, Schema, Stream } from "effect"
import { Intent } from "@yielded/sync/client/Model"
import { connect, enqueue, persistence, recovery as readRecovery } from "./sync"
import { saveStore } from "./native"
import type { Store } from "./domain"

test("removing rejected intent atomically retains its payload across a fresh persistence runtime", async () => {
  await mkdir(join(import.meta.dir, "../../.amp/in/orb-backup"), {
    recursive: true,
  })
  const folder = await mkdtemp(
    join(import.meta.dir, "../../.amp/in/orb-backup/mobile-sync-"),
  )
  const start = Object.getOwnPropertyDescriptor(globalThis, "__suServiceStart")
  const stop = Object.getOwnPropertyDescriptor(globalThis, "__suServiceStop")
  let refuseWrites = false
  let projected = false
  let executions = 0
  Reflect.set(
    globalThis,
    "__suServiceStart",
    (
      name: string,
      input: string,
      receive: (event: string, payload: string) => void,
    ) => {
      if (name === "SyncRequest") {
        const request = Schema.decodeUnknownSync(
          Schema.fromJsonString(
            Schema.Struct({
              kind: Schema.Literals(["tasks", "notes"]),
              body: Schema.String,
            }),
          ),
        )(input)
        const body = Schema.decodeUnknownSync(
          Schema.fromJsonString(Schema.Struct({ _tag: Schema.String })),
        )(request.body)
        if (body._tag === "Execute") executions += 1
        const response =
          body._tag === "Execute"
            ? {
                _tag: "Rejected",
                error: { _tag: "NoteError", reason: "conflict" },
              }
            : {
                _tag: "Snapshot",
                protocolVersion: 1,
                address: { kind: request.kind, id: "personal" },
                schemaVersion: 1,
                position: {
                  sourceAuthorityGeneration:
                    "00000000-0000-4000-8000-000000000000",
                  cursor: 0,
                },
                snapshot: { source: { [request.kind]: [] }, plugins: {} },
              }
        receive(
          "result",
          JSON.stringify({ status: 200, body: JSON.stringify(response) }),
        )
        return 1
      }
      if (name === "SaveStore") {
        projected = true
        receive(
          "result",
          JSON.stringify({ saved: true, saveId: 1, captures: [] }),
        )
        return 1
      }
      const file = Schema.decodeUnknownSync(
        Schema.fromJsonString(
          Schema.Struct({
            name: Schema.String,
            write: Schema.optionalKey(Schema.String),
          }),
        ),
      )(input)
      expect(name).toBe("SyncFile")
      const url = join(folder, file.name)
      const work = async () => {
        if (refuseWrites && file.write !== undefined)
          throw new Error("disk full")
        if (file.write !== undefined) await writeFile(url, file.write)
        let json: string | null = null
        try {
          json = await readFile(url, "utf8")
        } catch (error) {
          if (!(
            error instanceof Error &&
            "code" in error &&
            error.code === "ENOENT"
          ))
            throw error
        }
        receive("result", JSON.stringify({ json }))
      }
      work().catch(() => receive("error", "disk failure"))
      return 1
    },
  )
  Reflect.set(globalThis, "__suServiceStop", () => {})
  const address = { kind: "notes", id: "personal" }
  const intent: typeof Intent.Type = {
    formatVersion: 1,
    command: {
      protocolVersion: 1,
      commandId: "rejected-edit",
      address,
      admittedGeneration: null,
      namespace: "$source",
      action: "change",
      schemaVersion: 1,
      payload: {
        _tag: "Edit",
        id: "note",
        expectedRevision: 1,
        title: "Phone",
        body: "Unique phone text",
        project: null,
      },
    },
    order: 0,
    phase: "Pending",
    boundGeneration: null,
    confirmedAt: null,
    outcome: null,
  }
  const row = {
    address,
    commandId: intent.command.commandId,
    value: Schema.encodeSync(Intent)(intent),
  }
  const run = <A, E>(
    use: (store: ReplicaPersistence["Service"]) => Effect.Effect<A, E>,
  ) =>
    Effect.runPromise(
      Effect.gen(function* () {
        return yield* use(yield* ReplicaPersistence)
      }).pipe(Effect.provide(persistence("notes", "phone"))),
    )
  try {
    await run((store) =>
      store.intentJournal.commit(address, {
        insert: [row],
        replace: [],
        remove: [],
      }),
    )
    refuseWrites = true
    await expect(
      run((store) =>
        store.intentJournal.commit(address, {
          insert: [],
          replace: [],
          remove: [row.commandId],
        }),
      ),
    ).rejects.toThrow()
    expect(
      await run((store) => store.intentJournal.load(address, 100)),
    ).toEqual([row])
    refuseWrites = false
    await run((store) =>
      store.intentJournal.commit(address, {
        insert: [],
        replace: [],
        remove: [row.commandId],
      }),
    )
    expect(
      await run((store) => store.intentJournal.load(address, 100)),
    ).toEqual([])
    const saved = JSON.parse(
      await readFile(join(folder, "journal-notes"), "utf8"),
    )
    expect(saved.recovered).toEqual([row])
    // Reopening and writing again must not clear the recovery copy.
    await run((store) =>
      store.intentJournal.commit(address, {
        insert: [],
        replace: [],
        remove: [],
      }),
    )
    expect(
      JSON.parse(await readFile(join(folder, "journal-notes"), "utf8"))
        .recovered,
    ).toEqual([row])
    // Use the real Yielded runtime and production connect/settle seam, not a
    // fabricated failure view. The original edit must survive dismissal.
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const ready = yield* Deferred.make<void>()
          const rejected = yield* Deferred.make<void>()
          const refusedCapture = yield* Deferred.make<void>()
          yield* connect("phone").pipe(
            Stream.runForEach((view) =>
              Effect.gen(function* () {
                yield* Deferred.succeed(ready, undefined)
                if (view.rejected > 0) {
                  expect(view.recoveryCopies).toBeGreaterThan(1)
                  yield* Deferred.succeed(rejected, undefined)
                  if (view.recoveryCopies === 3)
                    yield* Deferred.succeed(refusedCapture, undefined)
                }
              }),
            ),
            Effect.forkScoped,
          )
          yield* Deferred.await(ready)
          yield* enqueue([
            {
              kind: "notes",
              action: "change",
              payload: {
                _tag: "Edit",
                id: "removed-note",
                expectedRevision: 1,
                title: "Phone",
                body: "Rejected through real runtime",
                project: null,
              },
            },
          ])
          yield* Deferred.await(rejected)
          yield* enqueue([
            {
              kind: "notes",
              action: "capture",
              payload: {
                id: "refused",
                title: "Capture",
                body: "Refused capture",
                project: null,
              },
            },
          ])
          yield* Deferred.await(refusedCapture)
        }),
      ).pipe(Effect.timeout("3 seconds")),
    )
    const retained = await Effect.runPromise(readRecovery)
    expect(retained.copies).toBe(3)
    expect(retained.held.has("notes:refused")).toBe(true)
    const restarted = await Effect.runPromise(
      connect("phone").pipe(
        Stream.take(1),
        Stream.runCollect,
        Effect.timeout("3 seconds"),
      ),
    )
    expect(restarted[0]?.recoveryCopies).toBe(3)
    await Effect.runPromise(
      enqueue([
        {
          kind: "notes",
          action: "capture",
          payload: {
            id: "refused",
            title: "Capture",
            body: "Refused capture",
            project: null,
          },
        },
      ]),
    )
    expect(executions).toBe(2)
    expect(
      await run((store) => store.intentJournal.load(address, 100)),
    ).toEqual([])
    const archive = JSON.parse(
      await readFile(join(folder, "journal-notes"), "utf8"),
    )
    expect(archive.recovered[1].value.command.payload.body).toBe(
      "Rejected through real runtime",
    )
    const recovery: Store = {
      items: [],
      notes: [
        {
          id: "note",
          title: "Phone",
          body: "Unjournaled phone text",
          revision: 1,
          updatedAt: 2,
          lastVoiceCaptureId: "voice",
        },
      ],
    }
    const projection = {
      json: JSON.stringify({ items: [], notes: [] }),
      expectedJson: JSON.stringify(recovery),
      saveId: 1,
      recovery,
    }
    await Effect.runPromise(saveStore(projection))
    expect(projected).toBe(true)
    expect(
      JSON.parse(await readFile(join(folder, "recovery-local"), "utf8")).copies,
    ).toEqual([recovery])
    // Fresh calls reload disk, deduplicate replays, and never trim old copies.
    await Effect.runPromise(saveStore(projection))
    expect(
      JSON.parse(await readFile(join(folder, "recovery-local"), "utf8")).copies,
    ).toEqual([recovery])
    // A separate process has no module state, leases, or in-memory maps.
    const child = Bun.spawn(
      [
        process.execPath,
        "-e",
        `
      import { readFile } from "node:fs/promises";
      import { Effect } from "effect";
      import { recovery } from "./src/sync.ts";
      globalThis.__suServiceStop = () => {};
      globalThis.__suServiceStart = (_name, input, receive) => {
        const { name } = JSON.parse(input);
        readFile(process.argv[1] + "/" + name, "utf8").then(
          json => receive("result", JSON.stringify({ json })),
          error => error.code === "ENOENT" ? receive("result", JSON.stringify({ json: null })) : receive("error", "read failed")
        );
        return 1;
      };
      const restored = await Effect.runPromise(recovery);
      process.stdout.write(JSON.stringify({ copies: restored.copies, held: [...restored.held] }));
    `,
        folder,
      ],
      { cwd: join(import.meta.dir, ".."), stdout: "pipe", stderr: "pipe" },
    )
    expect(await child.exited).toBe(0)
    expect(JSON.parse(await new Response(child.stdout).text())).toEqual({
      copies: 4,
      held: ["notes:refused"],
    })
    projected = false
    refuseWrites = true
    const failed = await Effect.runPromise(
      Effect.flip(
        saveStore({
          ...projection,
          recovery: {
            ...recovery,
            notes: recovery.notes.map((note) => ({
              ...note,
              body: "Another unique edit",
            })),
          },
        }),
      ),
    )
    expect(failed.message).toContain("saved")
    expect(projected).toBe(false)
    refuseWrites = false
    await writeFile(join(folder, "recovery-local"), "unreadable recovery")
    await expect(Effect.runPromise(saveStore(projection))).rejects.toThrow()
    expect(projected).toBe(false)
    expect(await readFile(join(folder, "recovery-local"), "utf8")).toBe(
      "unreadable recovery",
    )
  } finally {
    if (start) Object.defineProperty(globalThis, "__suServiceStart", start)
    else Reflect.deleteProperty(globalThis, "__suServiceStart")
    if (stop) Object.defineProperty(globalThis, "__suServiceStop", stop)
    else Reflect.deleteProperty(globalThis, "__suServiceStop")
    await rm(folder, { recursive: true, force: true })
  }
})
