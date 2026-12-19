import { eq, sql } from "drizzle-orm"
import { drizzle } from "drizzle-orm/d1"
import { Context, Effect, Layer, Schema } from "effect"
import { type GateIdentity, GateState } from "../import/Gate.ts"
import { importGate } from "../import/schema.ts"
import * as M from "../persistence/Model.ts"
import { D1Binding } from "../storage/D1.ts"
import { type Admitted, type Seed, TimerError } from "./TimerProtocol.ts"
import { canonical } from "../execution/D1Store.ts"
import * as P from "../execution/Protocol.ts"
import * as T from "../execution/Tables.ts"
import { timerRequestPayload } from "./TimerPayload.ts"

export class TimerImport extends Context.Service<
  TimerImport,
  {
    readonly check: (
      identity: GateIdentity,
      phase: "Seed" | "Activate",
    ) => Effect.Effect<void, TimerError>
    readonly executionAllowed: Effect.Effect<boolean, TimerError>
    readonly validateSeed: (
      name: string,
      command: Seed,
    ) => Effect.Effect<Admitted | null, TimerError>
  }
>()("chad/cloud/entities/TimerImport") {}

export const layer = Layer.effect(
  TimerImport,
  Effect.gen(function* () {
    const db = drizzle(yield* D1Binding)
    const status = Effect.gen(function* () {
      const rows = yield* M.query(() =>
        db.select().from(importGate).where(eq(importGate.id, 1)).limit(1),
      )
      if (rows[0] === undefined) return null
      return yield* M.decode(GateState, rows[0])
    }).pipe(
      Effect.mapError(() => new TimerError({ reason: "DispatchUnavailable" })),
    )
    return TimerImport.of({
      validateSeed: Effect.fn("TimerImport.validateSeed")(
        function* (name, command) {
          const entries = new Map<string, Admitted>(
            (command.queued ?? []).map((entry) => [entry.run.key, entry]),
          )
          if (
            command.definition !== null &&
            !entries.has(command.definition.run.key)
          ) {
            entries.set(command.definition.run.key, {
              run: command.definition.run,
              occurrence: { revision: 1, scheduledAt: command.definition.at },
            })
          }
          if (entries.size === 0) return null
          const rows = yield* M.query(() =>
            db
              .select({
                request: T.requests,
                session: T.sessions,
              })
              .from(T.requests)
              .innerJoin(
                T.sessions,
                eq(T.sessions.sessionId, T.requests.sessionId),
              )
              .where(
                sql`${T.requests.requestKey} IN (SELECT value FROM json_each(${JSON.stringify([...entries.keys()])}))`,
              ),
          )
          let active: Admitted | null = null
          for (const row of rows) {
            const entry = entries.get(row.request.requestKey)
            if (entry === undefined)
              return yield* new TimerError({ reason: "CorruptState" })
            const payload = yield* M.readJson(
              P.RequestPayload,
              row.request.payload,
            ).pipe(
              Effect.mapError(() => new TimerError({ reason: "CorruptState" })),
            )
            if (
              row.session.threadId !== entry.run.thread ||
              row.session.machineId !== entry.run.machineId ||
              canonical(payload) !== canonical(timerRequestPayload(name, entry))
            )
              return yield* new TimerError({ reason: "OperationConflict" })
            yield* M.decode(
              Schema.Literals(["Pending", "Claimed", "Finished", "Cancelled"]),
              row.request.state,
            ).pipe(
              Effect.mapError(() => new TimerError({ reason: "CorruptState" })),
            )
            if (active !== null)
              return yield* new TimerError({ reason: "OperationConflict" })
            active = entry
          }
          return active
        },
        Effect.mapError((error) =>
          error instanceof TimerError
            ? error
            : new TimerError({ reason: "DispatchUnavailable" }),
        ),
      ),
      executionAllowed: status.pipe(
        Effect.map((state) => state === null || state.phase === "Open"),
      ),
      check: Effect.fnUntraced(function* (identity, phase) {
        const state = yield* status
        if (
          state === null ||
          state.workspaceId !== identity.workspaceId ||
          state.importId !== identity.importId ||
          state.sourceDigest !== identity.sourceDigest ||
          state.planDigest !== identity.planDigest ||
          (phase === "Seed" &&
            state.phase !== "Staging" &&
            state.phase !== "Activating") ||
          (phase === "Activate" && state.phase !== "Open")
        )
          return yield* new TimerError({ reason: "Forbidden" })
      }),
    })
  }),
)
