import { Schema } from "effect"
import { MachineId, ModelSettings } from "../execution/Protocol.ts"
import * as M from "../persistence/Model.ts"

export const Address = Schema.Struct({
  workspaceId: M.Identifier,
  connectionId: M.Identifier,
})
export const Policy = Schema.Struct({
  ...Address.fields,
  actorIds: Schema.Array(M.Identifier).check(Schema.isMaxLength(100)),
  targetMachineId: Schema.NullOr(MachineId),
  producerMachineIds: Schema.Array(MachineId).check(Schema.isMaxLength(64)),
  revision: M.StoredRevision,
})
export const Configure = Schema.Struct({
  ...Address.fields,
  connectorId: M.Identifier,
  ownershipGeneration: Schema.optionalKey(M.StoredRevision),
  actorIds: Policy.fields.actorIds,
  targetMachineId: Schema.optionalKey(Policy.fields.targetMachineId),
  producerMachineIds: Schema.optionalKey(Policy.fields.producerMachineIds),
  expectedRevision: M.Revision,
})
export const Transfer = Schema.Struct({
  ...Address.fields,
  operationId: M.Identifier,
  expectedConnectorId: MachineId,
  expectedOwnershipGeneration: M.StoredRevision.check(
    Schema.isLessThan(Number.MAX_SAFE_INTEGER),
  ),
  expectedPolicyRevision: M.StoredRevision,
  connectorId: MachineId,
  previousConnectorStopped: Schema.Literal(true),
}).check(
  Schema.makeFilter((input) => input.connectorId !== input.expectedConnectorId),
)
export const TransferReceipt = Schema.Struct({
  ...Address.fields,
  operationId: M.Identifier,
  connectorId: MachineId,
  ownershipGeneration: M.StoredRevision,
  policyRevision: M.StoredRevision,
})
export const ChatSource = Schema.TaggedStruct("ChatSource", {
  version: Schema.Literal(1),
  connection: M.Identifier,
  platform: Schema.Literal("discord"),
  threadId: M.Identifier,
  messageId: M.Identifier,
  actorId: M.Identifier,
  attachments: Schema.Array(M.Identifier).check(Schema.isMaxLength(100)),
})
export const Incoming = Schema.Struct({
  ...Address.fields,
  actorId: M.Identifier,
  threadId: M.Identifier,
  messageId: M.Identifier,
  text: Schema.String.check(Schema.isMaxLength(16_384)),
  platform: Schema.optionalKey(Schema.Literal("discord")),
  command: Schema.optionalKey(
    Schema.Literals(["stop", "reset", "status", "safe", "model", "mention"]),
  ),
  model: Schema.optionalKey(ModelSettings),
  threadKind: Schema.optionalKey(
    Schema.Literals(["channel", "thread", "direct"]),
  ),
  attachments: Schema.optionalKey(
    Schema.Array(M.Identifier).check(Schema.isMaxLength(100)),
  ),
}).check(
  Schema.makeFilter(
    (input) =>
      (input.text.length > 0 ||
        (input.attachments?.length ?? 0) > 0 ||
        input.command !== undefined) &&
      (input.command !== "status" ||
        (input.text === "" && (input.attachments?.length ?? 0) === 0)) &&
      (input.command !== "safe" ||
        (["", "on", "off"].includes(input.text) &&
          (input.attachments?.length ?? 0) === 0)) &&
      (input.command === "model" || input.model === undefined) &&
      (input.command !== "model" ||
        (input.text === "" && (input.attachments?.length ?? 0) === 0)) &&
      (input.command === "mention" || input.threadKind === undefined) &&
      (input.command !== "mention" ||
        (["", "on", "off"].includes(input.text) &&
          (input.attachments?.length ?? 0) === 0)),
  ),
)
