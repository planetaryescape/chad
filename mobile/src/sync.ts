import type * as Source from "@yielded/sync/Source"
import { Client } from "@yielded/sync/client"
import { CurrentActor } from "@yielded/sync/client/CurrentActor"
import {
  JournalRow,
  PersistenceError,
  ReplicaPersistence,
} from "@yielded/sync/client/ReplicaPersistence"
import { Transport } from "@yielded/sync/client/Transport"
import { ProtocolError } from "@yielded/sync/Model"
import { defineNativeService } from "effect-swiftui/service"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Queue from "effect/Queue"
import * as Schema from "effect/Schema"
import * as Semaphore from "effect/Semaphore"
import * as Stream from "effect/Stream"
import { type Kind, type Note, Notes, type Task, Tasks } from "./contract"
import { type Command, NotesClient, TasksClient } from "./replica"

/** How often an open app checks for web and MCP changes. */
export const pollMillis = 15_000

// Swift adds the Workspace key from the Keychain; this side never sees it.
// Swift's JSON encoder leaves out nil fields, so absent values arrive as
// missing keys, never as null.
const nativeRequest = defineNativeService<
  { readonly kind: Kind; readonly body: string },
  { readonly status: number; readonly body: string }
>("SyncRequest")
const nativeFile = defineNativeService<
  { readonly name: string; readonly write?: string },
  { readonly json?: string | null }
>("SyncFile")

const Failure = Schema.Struct({
  protocolError: Schema.Struct({
    reason: ProtocolError.fields.reason,
    message: Schema.String,
  }),
})
const decodeFailure = Schema.decodeUnknownOption(Failure)
const parse = (json: string): Schema.Json | undefined => {
  try {
    return JSON.parse(json) as Schema.Json
  } catch {
    return undefined
  }
}

/** Sends one sync request; network and HTTP failures become protocol errors. */
export const request = (kind: Kind, body: unknown) =>
  nativeRequest({ kind, body: JSON.stringify(body) }).pipe(
    Effect.mapError(
      () =>
        new ProtocolError({
          reason: "Unavailable",
          message: "Chad is offline.",
        }),
    ),
    Effect.flatMap(({ status, body }) =>
      Effect.suspend(() => {
        const value = parse(body)
        if (status === 200 && value !== undefined) return Effect.succeed(value)
        const failure = decodeFailure(value)
        return Effect.fail(
          Option.isSome(failure)
            ? new ProtocolError(failure.value.protocolError)
            : new ProtocolError({
                reason:
                  status === 401
                    ? "Unauthenticated"
                    : status === 403
                      ? "Forbidden"
                      : "Unavailable",
                message: `Chad returned HTTP ${status}.`,
              }),
        )
      }),
    ),
  )

const position = (frame: unknown) => {
  if (typeof frame !== "object" || frame === null) return undefined
  const value = (frame as { readonly position?: unknown }).position
  return typeof value === "object" && value !== null
    ? (value as { sourceAuthorityGeneration: string; cursor: number })
    : undefined
}

/**
 * Request/response transport: the subscription polls for catch-up frames,
 * and wakes early after each of the phone's own commands.
 */
export const transport = (kind: Kind) =>
  Layer.effect(
    Transport,
    Effect.gen(function* () {
      const wake = yield* Queue.sliding<void>(1)
      const nudge = Queue.offer(wake, undefined)
      return Transport.of({
        snapshot: () => request(kind, { _tag: "Snapshot" }),
        subscribe: ({ after }) =>
          Stream.unfold({ after, first: true }, (state) =>
            Effect.gen(function* () {
              if (!state.first)
                yield* Effect.raceFirst(
                  Effect.sleep(pollMillis),
                  Queue.take(wake),
                )
              const frame = yield* request(kind, {
                _tag: "Bootstrap",
                ...(state.after === undefined ? {} : { after: state.after }),
              })
              return [
                frame,
                { after: position(frame) ?? state.after, first: false },
              ] as const
            }),
          ),
        execute: (command) =>
          request(kind, { _tag: "Execute", command }).pipe(
            Effect.ensuring(nudge),
          ),
        result: (command) => request(kind, { _tag: "Result", command }),
        publishMessage: () => Effect.void,
      })
    }),
  )

const Journal = Schema.fromJsonString(
  Schema.Struct({ rows: Schema.Array(JournalRow) }),
)
const decodeJournal = Schema.decodeUnknownEffect(Journal)
const encodeJournal = Schema.encodeUnknownEffect(Journal)

const unavailable = (message: string) => () =>
  new PersistenceError({ reason: "Unavailable", message })
const conflict = (message: string) =>
  new PersistenceError({ reason: "Conflict", message })

const readFile = (name: string) =>
  nativeFile({ name }).pipe(
    Effect.map(({ json }) => json ?? null),
    Effect.mapError(unavailable("Sync data could not be read.")),
  )
const writeFile = (name: string, json: string) =>
  nativeFile({ name, write: json }).pipe(
    Effect.asVoid,
    Effect.mapError(unavailable("Sync data could not be saved.")),
  )

/**
 * The pending-command journal and snapshot cache for one source, each one
 * file that Swift replaces atomically. The app runs one sync runtime, and
 * commits are serialized so a read-modify-write never interleaves.
 */
export const persistence = (kind: Kind, actorId: string) =>
  Layer.effect(
    ReplicaPersistence,
    Effect.gen(function* () {
      const lock = yield* Semaphore.make(1)
      const journalName = `journal-${kind}`
      const snapshotName = `snapshot-${kind}`
      const rows = readFile(journalName).pipe(
        Effect.flatMap((json) =>
          json === null
            ? Effect.succeed([])
            : decodeJournal(json).pipe(
                Effect.map(({ rows }) => rows),
                Effect.mapError(unavailable("Pending changes are unreadable.")),
              ),
        ),
      )
      return ReplicaPersistence.of({
        actorId,
        intentJournal: {
          load: (address, limit) =>
            rows.pipe(
              Effect.map((all) =>
                all
                  .filter(
                    (row) =>
                      row.address.kind === address.kind &&
                      row.address.id === address.id,
                  )
                  .slice(0, limit),
              ),
            ),
          commit: (address, changes) =>
            Effect.gen(function* () {
              const current = yield* rows
              const ids = new Set(current.map((row) => row.commandId))
              const touched = [...changes.insert, ...changes.replace]
              if (
                touched.some(
                  (row) =>
                    row.address.kind !== address.kind ||
                    row.address.id !== address.id,
                )
              )
                return yield* conflict("A change belongs to another source.")
              if (changes.insert.some((row) => ids.has(row.commandId)))
                return yield* conflict("A pending change already exists.")
              if (changes.replace.some((row) => !ids.has(row.commandId)))
                return yield* conflict("A pending change is missing.")
              const replaced = new Map(
                changes.replace.map((row) => [row.commandId, row]),
              )
              const removed = new Set(changes.remove)
              const next = [
                ...current
                  .filter((row) => !removed.has(row.commandId))
                  .map((row) => replaced.get(row.commandId) ?? row),
                ...changes.insert,
              ]
              const json = yield* encodeJournal({ rows: next }).pipe(
                Effect.mapError(unavailable("Pending changes are invalid.")),
              )
              yield* writeFile(journalName, json)
            }).pipe(lock.withPermits(1)),
        },
        snapshotCache: {
          get: () =>
            readFile(snapshotName).pipe(
              // The cache is disposable: an unreadable copy refetches.
              Effect.map((json) => (json === null ? undefined : parse(json))),
            ),
          put: (_, snapshot) =>
            writeFile(snapshotName, JSON.stringify(snapshot)),
          remove: () => writeFile(snapshotName, ""),
        },
      })
    }),
  )

export interface View {
  readonly tasks: ReadonlyArray<Task>
  readonly notes: ReadonlyArray<Note>
  /** Commands the server rejected since the last view, such as a stale edit. */
  readonly rejected: number
  readonly offline: boolean
}

let leases:
  | {
      readonly tasks: Client.Lease<typeof Tasks.spec>
      readonly notes: Client.Lease<typeof Notes.spec>
    }
  | undefined

// A capture the server refused, such as one over the workspace's 500-item cap,
// stays in store.json unsent and would be planned again on every view. Its
// item is held until the app restarts, so the phone keeps it without resending
// it in a loop.
const captures = new Map<string, string>()
const held = new Set<string>()

const send = (
  command: Command,
): Effect.Effect<string, Client.ClientError | Error> => {
  if (leases === undefined)
    return Effect.fail(new Error("Sync is not connected."))
  switch (command.kind) {
    case "tasks":
      return command.action === "capture"
        ? leases.tasks.enqueue(Tasks.actions.capture, command.payload)
        : leases.tasks.enqueue(Tasks.actions.change, command.payload)
    case "notes":
      return command.action === "capture"
        ? leases.notes.enqueue(Notes.actions.capture, command.payload)
        : leases.notes.enqueue(Notes.actions.change, command.payload)
  }
}

/**
 * Journals the commands in order; delivery continues in the background. One
 * command that cannot be journaled does not stop the others.
 */
export const enqueue = (commands: ReadonlyArray<Command>) =>
  Effect.forEach(commands, (command) =>
    held.has(command.payload.id)
      ? Effect.succeed(true)
      : send(command).pipe(
          Effect.tap((commandId) =>
            Effect.sync(() => {
              if (command.action === "capture")
                captures.set(commandId, command.payload.id)
            }),
          ),
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        ),
  ).pipe(
    Effect.flatMap((queued) =>
      queued.every(Boolean)
        ? Effect.void
        : Effect.fail(new Error("Some changes could not be queued.")),
    ),
  )

/**
 * Opens both sources for this actor and emits their combined view, with
 * optimistic changes, for as long as the stream runs.
 */
export const connect = (
  actorId: string,
): Stream.Stream<View, Client.ClientError> =>
  Stream.unwrap(
    Effect.gen(function* () {
      const open = <S extends Source.Spec>(
        kind: Kind,
        definition: Client.Definition<S>,
        contract: Source.Definition<S>,
      ) =>
        Effect.gen(function* () {
          const client = yield* Client.make(definition, {
            persistence: { mode: "persistent" },
          })
          return yield* client.open(contract.address("personal"))
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              transport(kind),
              persistence(kind, actorId),
              Layer.succeed(CurrentActor, { actorId }),
            ),
          ),
        )
      const tasks = yield* open("tasks", TasksClient, Tasks)
      const notes = yield* open("notes", NotesClient, Notes)
      leases = { tasks, notes }
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          leases = undefined
        }),
      )
      // A rejection is reported once, then dismissed; its row stays as the server has it.
      const settle = <S extends Source.Spec>(
        lease: Client.Lease<S>,
        replica: Client.State<S>,
      ) =>
        Effect.as(
          Effect.forEach(
            replica.failures,
            ({ commandId }) => {
              const id = captures.get(commandId)
              if (id !== undefined) held.add(id)
              return lease.dismissFailure(commandId)
            },
            { discard: true },
          ),
          replica.failures.length,
        )
      return Stream.zipLatest(tasks.changes, notes.changes).pipe(
        Stream.mapEffect(([taskView, noteView]) =>
          Effect.gen(function* () {
            const rejected =
              (yield* settle(tasks, taskView)) +
              (yield* settle(notes, noteView))
            const taskValue = taskView.value?.source
            const noteValue = noteView.value?.source
            if (taskValue === undefined || noteValue === undefined)
              return undefined
            return {
              tasks: taskValue.tasks,
              notes: noteValue.notes,
              rejected,
              offline:
                taskView.error !== undefined || noteView.error !== undefined,
            } satisfies View
          }),
        ),
        Stream.filter((view) => view !== undefined),
      )
    }),
  )

const nativeAccount = defineNativeService<
  Record<string, never>,
  { readonly clientId?: string | null }
>("SyncAccount")

/** The signed-in Workspace client, whose ID is this phone's sync actor. */
export const account = nativeAccount({}).pipe(
  Effect.map(({ clientId }) => clientId ?? null),
  Effect.orElseSucceed(() => null),
)
