import { Context, Effect, Match } from "effect"
import type { Tool } from "effect/ai"
import { AuthenticationError } from "../auth/Authentication.ts"
import { allows, type ClientCapability } from "../auth/ClientAuthorization.ts"
import type {
  ClientGrant,
  ClientId,
  ClientPrincipal,
} from "../auth/ClientCredentials.ts"
import type { MachineId } from "../execution/Protocol.ts"

export type McpGroup = "workspace" | "executor" | "admin"

export type McpCaller =
  | { readonly _tag: "Owner" }
  | {
      readonly _tag: "Client"
      readonly clientId: ClientId
      readonly grants: ReadonlyArray<ClientGrant>
    }
  | { readonly _tag: "Machine"; readonly machineId: MachineId }

const allGroups: ReadonlyArray<McpGroup> = ["workspace", "executor", "admin"]

export const groupsOf = (caller: McpCaller): ReadonlyArray<McpGroup> =>
  Match.value(caller).pipe(
    Match.withReturnType<ReadonlyArray<McpGroup>>(),
    Match.when({ _tag: "Owner" }, () => allGroups),
    Match.when({ _tag: "Machine" }, () => ["workspace"]),
    Match.when({ _tag: "Client" }, ({ grants }) => [
      ...new Set(
        grants.flatMap((grant) =>
          Match.value(grant).pipe(
            Match.withReturnType<ReadonlyArray<McpGroup>>(),
            Match.when({ _tag: "Workspace" }, () => ["workspace"]),
            Match.when({ _tag: "Executor" }, () => ["executor"]),
            Match.when({ _tag: "Admin" }, () => ["admin"]),
            Match.when({ _tag: "Connector" }, () => []),
            Match.exhaustive,
          ),
        ),
      ),
    ]),
    Match.exhaustive,
  )

export interface McpToolPolicy {
  readonly group: McpGroup
  readonly humanOnly: boolean
}

export const McpToolPolicy = Context.Reference<McpToolPolicy | undefined>(
  "chad/cloud/http/McpAccess/ToolPolicy",
  {
    defaultValue: () => undefined,
  },
)

export const canDiscover = (
  caller: McpCaller,
  group: McpGroup,
  humanOnly: boolean,
): boolean =>
  (!humanOnly || caller._tag !== "Machine") && groupsOf(caller).includes(group)

export const toolPolicyOf = (tool: Tool.Any): McpToolPolicy | undefined =>
  Context.getOrUndefined(tool.annotations, McpToolPolicy)

export const canDiscoverTool = (caller: McpCaller, tool: Tool.Any): boolean => {
  const policy = toolPolicyOf(tool)
  return (
    policy !== undefined && canDiscover(caller, policy.group, policy.humanOnly)
  )
}

export const callerOf = (client: ClientPrincipal): McpCaller => ({
  _tag: "Client",
  clientId: client.clientId,
  grants: [...client.grants],
})

export interface McpAccessService {
  readonly caller: McpCaller
  readonly groups: ReadonlyArray<McpGroup>
  readonly require: (
    capability: ClientCapability,
  ) => Effect.Effect<void, AuthenticationError>
}

export const makeMcpAccess = (
  caller: McpCaller,
  principal: ClientPrincipal | undefined,
): McpAccessService => {
  const require = Effect.fn("McpAccess.require")(function* (
    capability: ClientCapability,
  ) {
    if (principal !== undefined) {
      if (!allows(principal, capability)) {
        return yield* new AuthenticationError({ reason: "forbidden" })
      }
      return
    }
    if (caller._tag === "Owner") return
    if (caller._tag === "Machine" && capability._tag === "Workspace") {
      return
    }
    return yield* new AuthenticationError({ reason: "forbidden" })
  })
  return {
    caller,
    groups: groupsOf(caller),
    require,
  }
}

export class McpAccess extends Context.Service<McpAccess, McpAccessService>()(
  "chad/cloud/http/McpAccess",
) {}
