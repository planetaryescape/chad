import { and, eq, inArray } from "drizzle-orm"
import { drizzle } from "drizzle-orm/d1"
import { Context, Effect, Layer, Schema } from "effect"
import * as P from "../execution/Protocol.ts"
import { machines } from "../execution/Tables.ts"
import type { Failure } from "../execution/Errors.ts"
import {
  ConnectionOwner,
  ConnectionStore,
} from "../persistence/ConnectionStore.ts"
import * as M from "../persistence/Model.ts"
import { D1Binding } from "../storage/D1.ts"
import * as C from "./Model.ts"
import { connectionPolicies, connectionReceipts } from "./schema.ts"
import * as PluginTurns from "./PluginTurns.ts"
import { Admission, Receive, type Receipt } from "./Admission.ts"
import * as ImportedReceipts from "./ImportedReceipts.ts"
import { commandClaims } from "./commands-schema.ts"

export const PolicyReadInput = Schema.Struct({
  workspaceId: M.Identifier,
  connectorId: P.MachineId,
  connectionId: M.Identifier,
})
export interface PolicyReadInput extends Schema.Schema.Type<
  typeof PolicyReadInput
> {}

export class Connections extends Context.Service<
  Connections,
  {
    readonly configure: (
      input: typeof C.Configure.Type,
    ) => Effect.Effect<typeof C.Policy.Type, M.PersistenceError>
    readonly policy: (
      input: typeof PolicyReadInput.Type,
    ) => Effect.Effect<typeof C.Policy.Type | null, M.PersistenceError>
    readonly ingest: (
      owner: ConnectionOwner,
      input: typeof C.Incoming.Type,
    ) => Effect.Effect<Receipt, M.PersistenceError | Failure>
  }
>()("chad/cloud/connections/Connections") {}

const identity = (parts: ReadonlyArray<string>) =>
  Effect.tryPromise({
    try: async () => {
      const bytes = await crypto.subtle.digest(
        "SHA-256",
        new TextEncoder().encode(JSON.stringify(parts)),
      )
      return Array.from(new Uint8Array(bytes), (byte) =>
        byte.toString(16).padStart(2, "0"),
      ).join("")
    },
    catch: () => new M.PersistenceError({ reason: "storage" }),
  })

export const layer = Layer.effect(
  Connections,
  Effect.gen(function* () {
    const binding = yield* D1Binding
    const db = drizzle(binding)
    const store = yield* ConnectionStore
    const turns = yield* PluginTurns.PluginTurns
    const admission = yield* Admission
    const configure = Effect.fn("Connections.configure")(function* (
      raw: typeof C.Configure.Type,
    ) {
      const input = yield* M.decode(C.Configure, raw)
      const targetMachineId = input.targetMachineId
      const machineIds = new Set(input.producerMachineIds ?? [])
      if (targetMachineId != null) machineIds.add(targetMachineId)
      if (machineIds.size > 0) {
        const targets = yield* M.query(() =>
          db
            .select({ machineId: machines.machineId })
            .from(machines)
            .where(
              and(
                inArray(machines.machineId, [...machineIds]),
                eq(machines.revoked, false),
              ),
            )
            .all(),
        )
        if (targets.length !== machineIds.size)
          return yield* new M.PersistenceError({ reason: "invalid_input" })
      }
      yield* store.designate(
        { workspaceId: input.workspaceId, connectorId: input.connectorId },
        { connectionId: input.connectionId },
      )
      const values = {
        workspaceId: input.workspaceId,
        connectionId: input.connectionId,
        actorIds: JSON.stringify(input.actorIds),
        ...(input.targetMachineId === undefined
          ? {}
          : { targetMachineId: input.targetMachineId }),
        ...(input.producerMachineIds === undefined
          ? {}
          : { producerMachineIds: JSON.stringify(input.producerMachineIds) }),
        revision: input.expectedRevision + 1,
      }
      const rows = yield* M.query(() =>
        input.expectedRevision === 0
          ? db
              .insert(connectionPolicies)
              .values(values)
              .onConflictDoNothing()
              .returning()
          : db
              .update(connectionPolicies)
              .set(values)
              .where(
                and(
                  eq(connectionPolicies.workspaceId, input.workspaceId),
                  eq(connectionPolicies.connectionId, input.connectionId),
                  eq(connectionPolicies.revision, input.expectedRevision),
                ),
              )
              .returning(),
      )
      if (rows[0] === undefined)
        return yield* new M.PersistenceError({ reason: "conflict" })
      return yield* M.decode(C.Policy, {
        ...rows[0],
        actorIds: input.actorIds,
        producerMachineIds: yield* M.readJson(
          C.Policy.fields.producerMachineIds,
          rows[0].producerMachineIds,
        ),
      })
    })
    const policy = Effect.fn("Connections.policy")(function* (
      raw: typeof PolicyReadInput.Type,
    ) {
      const input = yield* M.decode(PolicyReadInput, raw)
      yield* store.authorize(
        { workspaceId: input.workspaceId, connectorId: input.connectorId },
        input.connectionId,
      )
      const rows = yield* M.query(() =>
        db
          .select()
          .from(connectionPolicies)
          .where(
            and(
              eq(connectionPolicies.workspaceId, input.workspaceId),
              eq(connectionPolicies.connectionId, input.connectionId),
            ),
          )
          .limit(1),
      )
      const row = rows[0]
      if (row === undefined) return null
      return yield* M.decode(
        C.Policy,
        {
          ...row,
          actorIds: yield* M.readJson(C.Policy.fields.actorIds, row.actorIds),
          producerMachineIds: yield* M.readJson(
            C.Policy.fields.producerMachineIds,
            row.producerMachineIds,
          ),
        },
        "corrupt_store",
      )
    })
    const ingest = Effect.fn("Connections.ingest")(function* (
      rawOwner: ConnectionOwner,
      raw: typeof C.Incoming.Type,
    ) {
      const owner = yield* M.decode(ConnectionOwner, rawOwner)
      const input = yield* M.decode(C.Incoming, raw)
      if (owner.workspaceId !== input.workspaceId)
        return yield* new M.PersistenceError({ reason: "forbidden" })
      yield* store.authorize(owner, input.connectionId)
      const rows = yield* M.query(() =>
        db
          .select()
          .from(connectionPolicies)
          .where(
            and(
              eq(connectionPolicies.workspaceId, input.workspaceId),
              eq(connectionPolicies.connectionId, input.connectionId),
            ),
          )
          .limit(1),
      )
      if (rows[0] === undefined)
        return yield* new M.PersistenceError({ reason: "forbidden" })
      const policy = yield* M.decode(
        C.Policy,
        {
          ...rows[0],
          actorIds: yield* M.readJson(
            C.Policy.fields.actorIds,
            rows[0].actorIds,
          ),
          producerMachineIds: yield* M.readJson(
            C.Policy.fields.producerMachineIds,
            rows[0].producerMachineIds,
          ),
        },
        "corrupt_store",
      )
      if (!policy.actorIds.includes(input.actorId))
        return yield* new M.PersistenceError({ reason: "forbidden" })
      const reserved =
        input.command === "status" ||
        input.command === "safe" ||
        input.command === "model" ||
        input.command === "mention"
      if (!reserved) {
        const claimed = yield* M.query(() =>
          db
            .select()
            .from(commandClaims)
            .where(
              and(
                eq(commandClaims.workspaceId, input.workspaceId),
                eq(commandClaims.connectionId, input.connectionId),
                eq(commandClaims.eventId, input.messageId),
              ),
            )
            .limit(1),
        )
        if (claimed[0] !== undefined)
          return yield* new M.PersistenceError({ reason: "conflict" })
      }
      const message = yield* identity([
        input.workspaceId,
        input.connectionId,
        input.messageId,
      ])
      const known =
        input.command === "mention" &&
        (yield* turns.gatewayCurrent(owner, input)) !== null
      const session = yield* turns.ingress(owner, input)
      const imported = reserved
        ? null
        : yield* ImportedReceipts.lookup(
            session.machineId,
            session,
            input,
          ).pipe(Effect.provideService(D1Binding, binding))
      if (imported !== null) {
        const accepted = yield* M.query(() =>
          db
            .select({ requestKey: connectionReceipts.requestKey })
            .from(connectionReceipts)
            .where(eq(connectionReceipts.requestKey, `chat-message:${message}`))
            .limit(1),
        )
        if (accepted[0] === undefined) return imported
      }
      return yield* admission.receive(
        yield* M.decode(Receive, {
          connector: {
            ...owner,
            connectionId: input.connectionId,
            actorId: input.actorId,
            ...(reserved
              ? { threadId: input.threadId, eventId: input.messageId }
              : {}),
          },
          sessionId: session.sessionId,
          machineId: session.machineId,
          ...(input.command === undefined ? {} : { command: input.command }),
          requestKey: `chat-message:${message}`,
          turnId: `chat-turn:${message}`,
          payload: reserved
            ? {
                _tag: "Command",
                command: input.command,
                ...((input.command === "safe" || input.command === "mention") &&
                (input.text === "on" || input.text === "off")
                  ? { to: input.text }
                  : {}),
                ...(input.command === "model" && input.model !== undefined
                  ? { model: input.model }
                  : {}),
                ...(input.command === "mention"
                  ? {
                      mention: {
                        known,
                        ...(input.threadKind === undefined
                          ? {}
                          : { kind: input.threadKind }),
                      },
                    }
                  : {}),
                target: {
                  workspaceId: input.workspaceId,
                  connectionId: input.connectionId,
                  threadId: input.threadId,
                  actorId: input.actorId,
                  eventId: input.messageId,
                },
              }
            : {
                _tag: "Message",
                source: `chat:${input.connectionId}`,
                text: input.text,
                metadata: C.ChatSource.make({
                  version: 1,
                  connection: input.connectionId,
                  platform: input.platform ?? "discord",
                  threadId: input.threadId,
                  messageId: input.messageId,
                  actorId: input.actorId,
                  attachments: input.attachments ?? [],
                }),
              },
        }),
      )
    })
    return Connections.of({ configure, policy, ingest })
  }),
).pipe(Layer.provide(PluginTurns.layer))
