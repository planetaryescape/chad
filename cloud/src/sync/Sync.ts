import { ProtocolError, SourcePosition } from "@yielded/sync/Model"
import { Server, ServerCrypto, StorageError } from "@yielded/sync/server"
import type * as Source from "@yielded/sync/Source"
import { Context, DateTime, Effect, Layer, Schema } from "effect"
import { D1Binding } from "../storage/D1.ts"
import { addNote, changeNote } from "../workspace/Notes.ts"
import { addTask, applyChanges } from "../workspace/Todos.ts"
import { WorkspaceStore } from "../workspace/WorkspaceStore.ts"
import { type Kind, Notes, Tasks } from "./Contract.ts"
import * as Storage from "./Storage.ts"

/** One sync operation, as the phone sends it over HTTP. */
export const SyncRequest = Schema.TaggedUnion({
  Snapshot: {},
  Bootstrap: { after: Schema.optionalKey(SourcePosition) },
  Execute: { command: Schema.Unknown },
  Result: { command: Schema.Unknown },
})
export type SyncRequest = typeof SyncRequest.Type

const Principal = Schema.Struct({ actorId: Schema.String })
const now = Effect.map(DateTime.now, DateTime.toEpochMillis)
const unavailable = () =>
  new ProtocolError({ reason: "Unavailable", message: "Workspace unavailable" })

// The route authorizes the Workspace grant before a source opens.
const authorize = () => Effect.void

const TasksServer = Server.make(Tasks, {
  principal: Principal,
  state: Tasks.spec.snapshot,
  initialize: Effect.gen(function* () {
    const store = yield* WorkspaceStore
    return { tasks: yield* Storage.scan(store.scanTasks) }
  }).pipe(Effect.mapError(unavailable)),
  snapshot: (state) => state,
  authorize,
  actions: {
    capture: Effect.fnUntraced(function* ({ state, payload }) {
      const task = yield* addTask(state.tasks, payload, yield* now)
      return {
        state: { tasks: [...state.tasks, task] },
        events: [{ _tag: "Put", task } as const],
        result: task,
      }
    }),
    change: Effect.fnUntraced(function* ({ state, payload }) {
      const { updated, tasks } = yield* applyChanges(
        state.tasks,
        [payload],
        yield* now,
      )
      const [task] = updated
      if (task === undefined) return yield* unavailable()
      return {
        state: { tasks },
        events: [{ _tag: "Put", task } as const],
        result: task,
      }
    }),
  },
})

const NotesServer = Server.make(Notes, {
  principal: Principal,
  state: Notes.spec.snapshot,
  initialize: Effect.gen(function* () {
    const store = yield* WorkspaceStore
    return { notes: yield* Storage.scan(store.scanNotes) }
  }).pipe(Effect.mapError(unavailable)),
  snapshot: (state) => state,
  authorize,
  actions: {
    capture: Effect.fnUntraced(function* ({ state, payload }) {
      const note = yield* addNote(state.notes, payload, yield* now)
      return {
        state: { notes: [...state.notes, note] },
        events: [{ _tag: "Put", note } as const],
        result: note,
      }
    }),
    change: Effect.fnUntraced(function* ({ state, payload }) {
      const { note, notes } = yield* changeNote(
        state.notes,
        payload,
        yield* now,
      )
      return {
        state: { notes },
        events: [{ _tag: "Put", note } as const],
        result: note,
      }
    }),
  },
})

// State is read from rows and never stored whole, so the commit bound only
// limits one request; 6 MB covers a few hundred long tasks.
const limits = {
  maxEvents: 512,
  maxOutbox: 100,
  maxBytes: 6_000_000,
  turnTimeoutMillis: 10_000,
}

const crypto = Layer.succeed(ServerCrypto, {
  generation: Effect.sync(() => globalThis.crypto.randomUUID()),
  sha256: (canonical) =>
    Effect.tryPromise({
      try: async () =>
        Array.from(
          new Uint8Array(
            await globalThis.crypto.subtle.digest(
              "SHA-256",
              new TextEncoder().encode(canonical),
            ),
          ),
          (byte) => byte.toString(16).padStart(2, "0"),
        ).join(""),
      catch: (cause) => new StorageError({ message: "Digest failed", cause }),
    }),
})

const serve = <S extends Source.Spec>(
  kind: Kind,
  contract: Source.Definition<S>,
  definition: Server.Definition<S, WorkspaceStore>,
) => {
  const snapshot = Schema.encodeUnknownEffect(
    Schema.toCodecJson(contract.envelope.snapshotFrame),
  )
  const frame = Schema.encodeUnknownEffect(
    Schema.toCodecJson(
      Schema.Union([
        contract.envelope.snapshotFrame,
        contract.envelope.eventsFrame,
        contract.envelope.gapFrame,
      ]),
    ),
  )
  const encoded = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(Effect.mapError(unavailable))
  return (session: Server.Session, request: SyncRequest) =>
    Effect.gen(function* () {
      const runtime = yield* Server.open(
        definition,
        contract.address("personal"),
        limits,
      )
      switch (request._tag) {
        case "Snapshot":
          return yield* encoded(
            Effect.flatMap(runtime.snapshot(session), snapshot),
          )
        case "Bootstrap":
          return yield* encoded(
            Effect.flatMap(runtime.bootstrap(session, request.after), frame),
          )
        case "Execute":
          return (yield* runtime.dispatch(session, request.command)).outcome
        case "Result":
          return yield* runtime.lookup(session, request.command)
      }
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.merge(Storage.layer(kind), crypto)),
    )
}

/** Serves the phone's tasks and notes sources over stateless HTTP requests. */
export class Sync extends Context.Service<
  Sync,
  {
    readonly handle: (
      kind: Kind,
      actorId: string,
      request: SyncRequest,
    ) => Effect.Effect<unknown, ProtocolError>
  }
>()("chad/cloud/sync/Sync") {
  static readonly layer = Layer.effect(
    Sync,
    Effect.gen(function* () {
      const context = yield* Effect.context<D1Binding | WorkspaceStore>()
      const sources = {
        tasks: serve("tasks", Tasks, TasksServer),
        notes: serve("notes", Notes, NotesServer),
      }
      return Sync.of({
        handle: (kind, actorId, request) =>
          Effect.gen(function* () {
            const session = {
              principal: { actorId },
              actorId,
              connectionId: globalThis.crypto.randomUUID(),
              expiresAtMillis: (yield* now) + 60_000,
            }
            return yield* sources[kind](session, request)
          }).pipe(Effect.provideContext(context)),
      })
    }),
  )
}
