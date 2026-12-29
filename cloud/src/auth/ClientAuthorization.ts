import { Match } from "effect"
import { MachineId } from "../execution/Protocol.ts"
import type { ClientPrincipal } from "./ClientCredentials.ts"

export type ClientCapability =
  | { readonly _tag: "Workspace" }
  | { readonly _tag: "Executor"; readonly machineId: MachineId }
  | { readonly _tag: "Admin"; readonly machineId: MachineId }
  | {
      readonly _tag: "Connector"
      readonly workspaceId: string
      readonly connectorId: string
      readonly connectionId: string
      readonly ownershipGeneration?: number
    }

const includesMachine = (
  machineIds: ReadonlyArray<MachineId>,
  machineId: MachineId,
) => machineIds.some((candidate) => candidate === machineId)

export const allows = (
  principal: ClientPrincipal,
  capability: ClientCapability,
): boolean =>
  Match.value(capability).pipe(
    Match.when({ _tag: "Workspace" }, () =>
      principal.grants.some((grant) => grant._tag === "Workspace"),
    ),
    Match.when({ _tag: "Executor" }, ({ machineId }) =>
      principal.grants.some(
        (grant) =>
          grant._tag === "Executor" &&
          includesMachine(grant.machineIds, machineId),
      ),
    ),
    Match.when({ _tag: "Admin" }, ({ machineId }) =>
      principal.grants.some(
        (grant) =>
          grant._tag === "Admin" &&
          includesMachine(grant.machineIds, machineId),
      ),
    ),
    Match.when(
      { _tag: "Connector" },
      ({ workspaceId, connectorId, connectionId, ownershipGeneration }) =>
        principal.grants.some(
          (grant) =>
            grant._tag === "Connector" &&
            grant.workspaceId === workspaceId &&
            grant.connectorId === connectorId &&
            (grant.ownershipGeneration ?? 1) === (ownershipGeneration ?? 1) &&
            grant.connectionIds.includes(connectionId),
        ),
    ),
    Match.exhaustive,
  )
