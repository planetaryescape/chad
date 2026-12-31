import { env } from "cloudflare:workers"
import { eq } from "drizzle-orm"
import { drizzle } from "drizzle-orm/d1"
import { Effect, Layer } from "effect"
import { expect, it } from "vitest"
import { connectionPolicies } from "../src/connections/schema.ts"
import { machines } from "../src/execution/Tables.ts"
import { ConnectionStore } from "../src/persistence/ConnectionStore.ts"
import * as Persistence from "../src/persistence/Live.ts"
import { Notices, type Notice } from "../src/persistence/Notices.ts"
import { connectionOwners, noticeRecords } from "../src/persistence/schema.ts"
import { D1Binding } from "../src/storage/D1.ts"

const layer = Persistence.layer.pipe(
  Layer.provide(Layer.succeed(D1Binding, env.DB)),
)
const run = <A, E>(effect: Effect.Effect<A, E, Notices | ConnectionStore>) =>
  Effect.runPromise(effect.pipe(Effect.provide(layer)))
const owner = { workspaceId: "workspace", connectorId: "desktop" }
const scope = {
  _tag: "Workspace",
  workspaceId: "workspace",
} satisfies Notice["scope"]
const target = { connectionId: "discord", threadId: "thread", direct: null }
const intent = {
  scope,
  key: "usage-limit",
  text: "Usage limit reached",
  target,
  mode: "Raise",
} satisfies Parameters<Notices["Service"]["recordIntent"]>[1]
const address = { scope, key: intent.key, connectionId: target.connectionId }

it("keeps plugin announcement events immutable and deduplicated through delivery without granting producer delivery authority", async () => {
  const db = drizzle(env.DB)
  const producer = {
    _tag: "Producer",
    workspaceId: "workspace",
    machineId: "laptop",
  } as const
  await db.insert(machines).values({
    machineId: producer.machineId,
    name: "Laptop",
    capabilities: JSON.stringify(["cron"]),
    credentialHash: "0".repeat(64),
    presence: "{}",
    lastSeenAt: 0,
  })
  await db.insert(connectionPolicies).values({
    workspaceId: "workspace",
    connectionId: "discord",
    actorIds: JSON.stringify(["discord:owner", "discord:second"]),
    producerMachineIds: JSON.stringify([producer.machineId]),
    revision: 1,
  })
  await run(
    Effect.gen(function* () {
      const notices = yield* Notices
      yield* (yield* ConnectionStore).designate(owner, {
        connectionId: "discord",
      })
      const event = {
        plugin: "cron",
        eventId: "job-a/turn-1",
        target: {
          connectionId: "discord",
          threadId: "thread",
          actorId: "discord:owner",
        },
        text: "Paused after repeated failures",
      }
      const [first, duplicate] = yield* Effect.all(
        [notices.announce(producer, event), notices.announce(producer, event)],
        { concurrency: 2 },
      )
      expect(duplicate).toEqual(first)
      expect(first.delivery).toEqual({ _tag: "Pending" })
      expect(first.target.threadId).toBe("discord:thread")
      const eventAddress = {
        scope: first.scope,
        key: first.key,
        connectionId: "discord",
      }
      for (const changed of [
        { ...event, text: "Changed text" },
        { ...event, target: { ...event.target, threadId: "other" } },
        { ...event, target: { ...event.target, actorId: "discord:second" } },
      ])
        expect(
          (yield* notices.announce(producer, changed).pipe(Effect.flip)).reason,
        ).toBe("conflict")
      expect(
        (yield* notices.clear(producer, eventAddress).pipe(Effect.flip)).reason,
      ).toBe("conflict")
      expect(
        (yield* notices
          .recordIntent(producer, {
            ...intent,
            scope: first.scope,
            key: first.key,
          })
          .pipe(Effect.flip)).reason,
      ).toBe("conflict")
      yield* notices.reserve(owner, {
        ...eventAddress,
        generation: first.generation,
        expectedRevision: first.revision,
        reservationId: "event-send",
      })
      const sent = yield* notices.acknowledge(owner, {
        ...eventAddress,
        generation: first.generation,
        reservationId: "event-send",
        result: "Delivered",
      })
      expect(yield* notices.announce(producer, event)).toEqual(sent)
      expect(
        (yield* notices.announce(producer, {
          ...event,
          eventId: "job-a/turn-2",
        })).delivery,
      ).toEqual({ _tag: "Pending" })
      for (const changed of [
        { ...event, plugin: "unapproved" },
        { ...event, target: { ...event.target, actorId: "discord:stranger" } },
      ])
        expect(
          (yield* notices.announce(producer, changed).pipe(Effect.flip)).reason,
        ).toBe("forbidden")
    }),
  )
  await db.update(machines).set({ revoked: true })
  const pending = await run(
    Effect.flatMap(Notices, (notices) =>
      notices.deliveries(owner, {
        connectionId: "discord",
        phase: "Pending",
        limit: 50,
      }),
    ),
  )
  expect(pending.items.map((notice) => notice.text)).toEqual([
    "Paused after repeated failures",
  ])
})

it("fences notice and resume writes when approval or connector tenure changes after authorization", async () => {
  const db = drizzle(env.DB)
  const producer = {
    _tag: "Producer",
    workspaceId: "workspace",
    machineId: "laptop",
  } as const
  const machineScope = {
    _tag: "Machine",
    workspaceId: "workspace",
    machineId: "laptop",
  } as const
  await db.insert(machines).values({
    machineId: producer.machineId,
    name: "Laptop",
    capabilities: "[]",
    credentialHash: "0".repeat(64),
    presence: "{}",
    lastSeenAt: 0,
  })
  await run(
    Effect.flatMap(ConnectionStore, (connections) =>
      connections.designate(owner, { connectionId: "discord" }),
    ),
  )
  await db.insert(connectionPolicies).values({
    workspaceId: "workspace",
    connectionId: "discord",
    actorIds: "[]",
    producerMachineIds: JSON.stringify([producer.machineId]),
    revision: 1,
  })
  let interrupt: (() => Promise<void>) | undefined
  const binding: D1Database = {
    prepare: (text) =>
      new Proxy(env.DB.prepare(text), {
        get: (statement, key) => {
          if (key !== "bind") return Reflect.get(statement, key, statement)
          return (...values: unknown[]) => {
            const bound = statement.bind(...values)
            return new Proxy(bound, {
              get: (statement, key) => {
                if (key === "raw")
                  return async (...args: Parameters<typeof statement.raw>) => {
                    if (
                      /^(insert into|update) "persistence_(notices|connection_records)"/i.test(
                        text,
                      )
                    ) {
                      const beforeWrite = interrupt
                      interrupt = undefined
                      await beforeWrite?.()
                    }
                    return statement.raw(...args)
                  }
                return Reflect.get(statement, key, statement)
              },
            })
          }
        },
      }),
    batch: <T>(queries: D1PreparedStatement[]) => env.DB.batch<T>(queries),
    exec: (text) => env.DB.exec(text),
    withSession: (constraint) => env.DB.withSession(constraint),
    dump: () => env.DB.dump(),
  }
  const raced = Persistence.layer.pipe(
    Layer.provide(Layer.succeed(D1Binding, binding)),
  )
  const input = { ...intent, scope: machineScope }
  const revoke = async () => {
    await db.update(connectionPolicies).set({ producerMachineIds: "[]" })
  }
  for (const existing of [false, true]) {
    await db
      .update(connectionPolicies)
      .set({ producerMachineIds: JSON.stringify([producer.machineId]) })
    if (existing)
      await run(
        Effect.flatMap(Notices, (notices) =>
          notices.recordIntent(producer, input),
        ),
      )
    interrupt = revoke
    const result = await Effect.runPromise(
      Effect.flatMap(Notices, (notices) =>
        notices.recordIntent(producer, { ...input, text: "Revoked edit" }),
      ).pipe(Effect.flip, Effect.provide(raced)),
    )
    expect(result.reason).toBe("forbidden")
    expect(interrupt).toBeUndefined()
    const stored = await run(
      Effect.flatMap(Notices, (notices) =>
        notices.get(owner, { ...address, scope: machineScope }),
      ),
    )
    if (existing) expect(stored?.text).toBe(intent.text)
    else expect(stored).toBeNull()
  }
  const event = {
    plugin: "cron",
    eventId: "raced-event",
    target: { connectionId: "discord", threadId: "thread", actorId: "owner" },
    text: "Must not be accepted after approval removal",
  }
  for (const removeApproval of [
    async () => {
      await db.update(machines).set({ capabilities: "[]" })
    },
    async () => {
      await db.update(connectionPolicies).set({ actorIds: "[]" })
    },
    revoke,
  ]) {
    await db.update(machines).set({ capabilities: JSON.stringify(["cron"]) })
    await db.update(connectionPolicies).set({
      actorIds: JSON.stringify(["owner"]),
      producerMachineIds: JSON.stringify([producer.machineId]),
    })
    interrupt = removeApproval
    expect(
      (
        await Effect.runPromise(
          Effect.flatMap(Notices, (notices) =>
            notices.announce(producer, event),
          ).pipe(Effect.flip, Effect.provide(raced)),
        )
      ).reason,
    ).toBe("forbidden")
    expect(interrupt).toBeUndefined()
    const events = await run(
      Effect.flatMap(Notices, (notices) =>
        notices.deliveries(owner, {
          connectionId: "discord",
          phase: "Pending",
          limit: 50,
        }),
      ),
    )
    expect(events.items.some((notice) => notice.event !== undefined)).toBe(
      false,
    )
  }
  const changeTenure = async () => {
    await db.update(connectionOwners).set({ ownershipGeneration: 2 })
  }
  const current = { ...owner, ownershipGeneration: 2 }
  const resume = { _tag: "Json", content: { sequence: 17 } } as const
  for (const existing of [false, true]) {
    await db.update(connectionOwners).set({ ownershipGeneration: 1 })
    const address = { connectionId: "discord", shardId: "resume" }
    if (existing)
      await run(
        Effect.flatMap(ConnectionStore, (connections) =>
          connections.update(owner, {
            ...address,
            expectedRevision: 0,
            resume,
          }),
        ),
      )
    interrupt = changeTenure
    const result = await Effect.runPromise(
      Effect.flatMap(ConnectionStore, (connections) =>
        connections.update(owner, {
          ...address,
          expectedRevision: existing ? 1 : 0,
          resume: null,
        }),
      ).pipe(Effect.flip, Effect.provide(raced)),
    )
    expect(result.reason).toBe("forbidden")
    expect(interrupt).toBeUndefined()
    const stored = await run(
      Effect.flatMap(ConnectionStore, (connections) =>
        connections.get(current, address),
      ),
    )
    expect(stored?.resume ?? null).toEqual(existing ? resume : null)
  }
  for (const existing of [false, true]) {
    await db.update(connectionOwners).set({ ownershipGeneration: 1 })
    if (existing)
      await run(
        Effect.flatMap(Notices, (notices) =>
          notices.recordIntent(owner, intent),
        ),
      )
    interrupt = changeTenure
    const result = await Effect.runPromise(
      Effect.flatMap(Notices, (notices) =>
        notices.recordIntent(owner, { ...intent, text: "Stale tenure" }),
      ).pipe(Effect.flip, Effect.provide(raced)),
    )
    expect(result.reason).toBe("forbidden")
    expect(interrupt).toBeUndefined()
    expect(
      (
        await run(
          Effect.flatMap(Notices, (notices) => notices.get(current, address)),
        )
      )?.text ?? null,
    ).toBe(existing ? intent.text : null)
  }
  await db.update(connectionOwners).set({ ownershipGeneration: 1 })
  const reservation = {
    ...address,
    generation: 1,
    expectedRevision: 1,
    reservationId: "send",
  }
  interrupt = changeTenure
  expect(
    (
      await Effect.runPromise(
        Effect.flatMap(Notices, (notices) =>
          notices.reserve(owner, reservation),
        ).pipe(Effect.flip, Effect.provide(raced)),
      )
    ).reason,
  ).toBe("forbidden")
  await db.update(connectionOwners).set({ ownershipGeneration: 1 })
  await run(
    Effect.flatMap(Notices, (notices) => notices.reserve(owner, reservation)),
  )
  interrupt = changeTenure
  expect(
    (
      await Effect.runPromise(
        Effect.flatMap(Notices, (notices) =>
          notices.acknowledge(owner, {
            ...address,
            generation: 1,
            reservationId: "send",
            result: "Delivered",
          }),
        ).pipe(Effect.flip, Effect.provide(raced)),
      )
    ).reason,
  ).toBe("forbidden")
  expect(
    (
      await run(
        Effect.flatMap(Notices, (notices) => notices.get(current, address)),
      )
    )?.delivery,
  ).toEqual({
    _tag: "Reserved",
    reservationId: "send",
    target,
    text: intent.text,
  })
})

it("discovers deliveries across executor scopes with collision-safe pagination and connection ownership", async () => {
  let statements = 0
  const binding: D1Database = {
    prepare: (text) => {
      statements += 1
      return env.DB.prepare(text)
    },
    batch: <T>(queries: D1PreparedStatement[]) => env.DB.batch<T>(queries),
    exec: (text) => env.DB.exec(text),
    withSession: (constraint) => env.DB.withSession(constraint),
    dump: () => env.DB.dump(),
  }
  const counted = Persistence.layer.pipe(
    Layer.provide(Layer.succeed(D1Binding, binding)),
  )
  await Effect.runPromise(
    Effect.gen(function* () {
      const notices = yield* Notices
      const connections = yield* ConnectionStore
      yield* connections.designate(owner, { connectionId: "discord" })
      yield* connections.designate(owner, { connectionId: "other" })
      const scopes = [
        { _tag: "Machine", workspaceId: "workspace", machineId: "desktop" },
        { _tag: "Machine", workspaceId: "workspace", machineId: "laptop" },
        scope,
      ] as const satisfies ReadonlyArray<Notice["scope"]>
      for (const source of scopes)
        yield* notices.recordIntent(owner, { ...intent, scope: source })
      yield* notices.recordIntent(owner, {
        ...intent,
        scope: scopes[0],
        key: "zzz-last",
      })
      yield* notices.recordIntent(owner, {
        ...intent,
        key: "other-connection",
        target: { ...target, connectionId: "other" },
      })
      const input = {
        connectionId: "discord",
        phase: "Pending",
        limit: 1,
      } as const
      statements = 0
      const first = yield* notices.deliveries(owner, input)
      expect(statements).toBe(2)
      expect(first.items.map((notice) => notice.scope)).toEqual([scopes[0]])
      if (first.next === null) return yield* Effect.die("Missing first cursor")
      const sameScope = yield* notices.deliveries(owner, {
        ...input,
        after: first.next,
      })
      expect(
        sameScope.items.map((notice) => [notice.scope, notice.key]),
      ).toEqual([[scopes[0], "zzz-last"]])
      if (sameScope.next === null)
        return yield* Effect.die("Missing same-scope cursor")
      const second = yield* notices.deliveries(owner, {
        ...input,
        after: sameScope.next,
      })
      expect(second.items.map((notice) => notice.scope)).toEqual([scopes[1]])
      if (second.next === null)
        return yield* Effect.die("Missing second cursor")
      const last = yield* notices.deliveries(owner, {
        ...input,
        after: second.next,
      })
      expect(last.items.map((notice) => notice.scope)).toEqual([scope])
      expect(last.next).toBeNull()
      statements = 0
      const wide = yield* notices.deliveries(owner, { ...input, limit: 4 })
      expect(wide.items.map((notice) => notice.scope)).toEqual([
        scopes[0],
        ...scopes,
      ])
      expect(wide.next).toBeNull()
      expect(statements).toBe(2)
      statements = 0
      expect(
        (yield* notices.deliveries(owner, { ...input, phase: "Reserved" }))
          .items,
      ).toEqual([])
      expect(statements).toBe(2)
      expect(
        (yield* notices
          .deliveries({ ...owner, connectorId: "unassigned" }, input)
          .pipe(Effect.flip)).reason,
      ).toBe("forbidden")
      expect(
        (yield* notices
          .deliveries({ ...owner, workspaceId: "other" }, input)
          .pipe(Effect.flip)).reason,
      ).toBe("not_found")
    }).pipe(Effect.provide(counted)),
  )
})

it("persists notice conditions and permits only one reserved dispatch, preserving unknown outcomes until explicit reconciliation", async () => {
  await run(
    Effect.gen(function* () {
      const notices = yield* Notices
      const connections = yield* ConnectionStore
      yield* connections.designate(owner, { connectionId: target.connectionId })
      const [first, duplicate] = yield* Effect.all(
        [
          notices.recordIntent(owner, intent),
          notices.recordIntent(owner, intent),
        ],
        { concurrency: 2 },
      )
      expect(duplicate).toEqual(first)
      expect(first.holds).toBe(true)
      expect(first.delivery).toEqual({ _tag: "Pending" })
      expect(yield* notices.recordIntent(owner, intent)).toEqual(first)
      const reservations = yield* Effect.all(
        [
          notices
            .reserve(owner, {
              ...address,
              generation: first.generation,
              expectedRevision: first.revision,
              reservationId: "send-a",
            })
            .pipe(Effect.result),
          notices
            .reserve(owner, {
              ...address,
              generation: first.generation,
              expectedRevision: first.revision,
              reservationId: "send-b",
            })
            .pipe(Effect.result),
        ],
        { concurrency: 2 },
      )
      expect(
        reservations.filter((result) => result._tag === "Success"),
      ).toHaveLength(1)
      expect(
        reservations.filter((result) => result._tag === "Failure"),
      ).toHaveLength(1)
      const reserved = yield* notices.get(owner, address)
      if (reserved === null || reserved.delivery._tag !== "Reserved")
        throw new Error("Expected reserved notice")
      const reservationId = reserved.delivery.reservationId
      expect(
        (yield* notices.reserve(owner, {
          ...address,
          generation: first.generation,
          expectedRevision: first.revision,
          reservationId,
        }))._tag,
      ).toBe("AlreadyReserved")
      const edited = yield* notices.recordIntent(owner, {
        ...intent,
        text: "Updated condition",
      })
      expect(edited.text).toBe("Updated condition")
      expect(edited.delivery).toEqual({
        _tag: "Reserved",
        reservationId,
        text: intent.text,
        target,
      })
      const uncertain = yield* notices.acknowledge(owner, {
        ...address,
        generation: first.generation,
        reservationId,
        result: "Unknown",
      })
      expect(uncertain.lastSentAt).toBeNull()
      expect(uncertain.delivery._tag).toBe("Observed")
      expect(
        (yield* notices
          .reserve(owner, {
            ...address,
            generation: first.generation,
            expectedRevision: uncertain.revision,
            reservationId: "automatic-retry",
          })
          .pipe(Effect.flip)).reason,
      ).toBe("conflict")
      expect(
        (yield* notices
          .acknowledge(owner, {
            ...address,
            generation: first.generation,
            reservationId,
            result: "Delivered",
          })
          .pipe(Effect.flip)).reason,
      ).toBe("conflict")
      const cleared = yield* notices.clear(owner, address)
      expect(cleared.holds).toBe(false)
      expect(
        (yield* notices.recordIntent(owner, intent).pipe(Effect.flip)).reason,
      ).toBe("conflict")
      const resolved = yield* notices.resolve(owner, {
        ...address,
        generation: first.generation,
        reservationId,
        result: "NotDelivered",
        evidence: "owner-confirmed-no-message",
      })
      expect(resolved.attempts).toBe(1)
      const secondCondition = yield* notices.recordIntent(owner, intent)
      expect(secondCondition.generation).toBe(2)
      expect(
        (yield* notices
          .acknowledge(owner, {
            ...address,
            generation: first.generation,
            reservationId,
            result: "Unknown",
          })
          .pipe(Effect.flip)).reason,
      ).toBe("conflict")
      const second = yield* notices.reserve(owner, {
        ...address,
        generation: secondCondition.generation,
        expectedRevision: secondCondition.revision,
        reservationId: "confirmed-post",
      })
      expect(second._tag).toBe("Granted")
      const delivered = yield* notices.acknowledge(owner, {
        ...address,
        generation: secondCondition.generation,
        reservationId: "confirmed-post",
        result: "Delivered",
      })
      expect(delivered.lastSentAt).not.toBeNull()
      expect(
        yield* notices.acknowledge(owner, {
          ...address,
          generation: secondCondition.generation,
          reservationId: "confirmed-post",
          result: "Delivered",
        }),
      ).toEqual(delivered)
      yield* notices.clear(owner, address)
      const quiet = yield* notices.recordIntent(owner, intent)
      expect(quiet.delivery).toEqual({ _tag: "Suppressed", reason: "quiet" })
      expect(
        (yield* notices
          .reserve(owner, {
            ...address,
            generation: quiet.generation,
            expectedRevision: quiet.revision,
            reservationId: "quiet-replay",
          })
          .pipe(Effect.flip)).reason,
      ).toBe("conflict")
      expect(
        (yield* notices
          .get({ ...owner, connectorId: "laptop" }, address)
          .pipe(Effect.flip)).reason,
      ).toBe("forbidden")
    }),
  )
})

it("bounds failed dispatch to two confirmed non-posts, keeps record-only intent suppressed, and rejects corrupt persisted delivery evidence", async () => {
  await run(
    Effect.gen(function* () {
      const notices = yield* Notices
      yield* (yield* ConnectionStore).designate(owner, {
        connectionId: target.connectionId,
      })
      let notice = yield* notices.recordIntent(owner, intent)
      for (const reservationId of ["attempt-1", "attempt-2"]) {
        yield* notices.reserve(owner, {
          ...address,
          generation: notice.generation,
          expectedRevision: notice.revision,
          reservationId,
        })
        notice = yield* notices.acknowledge(owner, {
          ...address,
          generation: notice.generation,
          reservationId,
          result: "NotDelivered",
        })
      }
      expect(notice.attempts).toBe(2)
      expect(
        (yield* notices
          .reserve(owner, {
            ...address,
            generation: notice.generation,
            expectedRevision: notice.revision,
            reservationId: "attempt-3",
          })
          .pipe(Effect.flip)).reason,
      ).toBe("conflict")
      const recorded = yield* notices.recordIntent(owner, {
        ...intent,
        key: "record-only",
        mode: "Record",
      })
      expect(recorded.delivery).toEqual({
        _tag: "Suppressed",
        reason: "recorded",
      })
      for (const key of ["b", "c"])
        yield* notices.recordIntent(owner, { ...intent, key })
      const page = yield* notices.list(owner, {
        scope,
        connectionId: "discord",
        phase: "Pending",
        limit: 1,
      })
      expect(page.items.map((row) => row.key)).toEqual(["b"])
      expect(page.next).toBe("b")
      expect(
        (yield* notices.list(owner, {
          scope,
          connectionId: "discord",
          phase: "Pending",
          limit: 1,
          after: "b",
        })).items.map((row) => row.key),
      ).toEqual(["c"])
    }),
  )
  await drizzle(env.DB)
    .update(noticeRecords)
    .set({ phase: "Delivered" })
    .where(eq(noticeRecords.key, intent.key))
  await run(
    Effect.gen(function* () {
      expect(
        (yield* (yield* Notices).get(owner, address).pipe(Effect.flip)).reason,
      ).toBe("corrupt_store")
    }),
  )
})
