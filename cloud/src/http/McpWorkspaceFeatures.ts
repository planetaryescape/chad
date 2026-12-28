import { Effect, Option, Schema } from "effect"
import { Tool, Toolkit } from "effect/ai"
import { AuthenticationError } from "../auth/Authentication.ts"
import type { ClientCapability } from "../auth/ClientAuthorization.ts"
import { PullRequests } from "../github/GitHub.ts"
import { GitHubUnavailable } from "../github/Model.ts"
import * as GitHub from "../github/Model.ts"
import { Activity } from "../projections/Activity.ts"
import * as ActivityModel from "../projections/ActivityModel.ts"
import {
  HostProjection,
  HostProjectionError,
  HostStatus,
} from "../projections/Host.ts"
import { MemoryProjection } from "../projections/Memory.ts"
import * as MemoryModel from "../projections/MemoryModel.ts"
import {
  SentryProjection,
  SentryProjectionError,
} from "../projections/Sentry.ts"
import * as SentryModel from "../projections/Sentry.ts"
import { McpAccess, McpToolPolicy } from "./McpAccess.ts"
import { strictParameters } from "./McpParameters.ts"

const workspaceCapability = {
  _tag: "Workspace",
} satisfies ClientCapability

const workspaceFeatureToolPolicy = {
  group: "workspace",
  humanOnly: true,
} satisfies McpToolPolicy

const Empty = Schema.Struct({})

const failure = <S extends Schema.Codec<unknown, unknown>>(schema: S) =>
  Schema.Union([schema, AuthenticationError])

const memoryFailure = failure(MemoryModel.MemoryProjectionError)
const activityFailure = failure(ActivityModel.ActivityUnavailable)
const hostFailure = failure(HostProjectionError)
const sentryFailure = failure(SentryProjectionError)
const githubFailure = failure(GitHubUnavailable)

export const tools = Toolkit.make(
  Tool.make("memorySnapshot", {
    description:
      "Read the projected Asphodel memory snapshot: freshness, health, counts, mental models, enriched memories, documents, synced notes, pending commands and recent command results. Memory changes execute asynchronously in the executor; commands shown here may still be pending. Read-only and never starts work.",
    parameters: strictParameters(Empty),
    success: MemoryModel.MemorySnapshot,
    failure: memoryFailure,
  })
    .annotate(Tool.Readonly, true)
    .annotate(McpToolPolicy, workspaceFeatureToolPolicy),
  Tool.make("memoryAdd", {
    description:
      "Queue an explicit memory addition for the configured executor. Returns a queued command ID, not a completed read model change; observe memorySnapshot pendingCommands or recentResults to reconcile. Project must be null or an existing workspace identifier. Does not start work.",
    parameters: strictParameters(MemoryModel.AddMemoryInput),
    success: MemoryModel.CommandAccepted,
    failure: memoryFailure,
  }).annotate(McpToolPolicy, workspaceFeatureToolPolicy),
  Tool.make("memoryAction", {
    description:
      "Queue keep, unkeep, retract, end, reopen or forget for an existing memory ID from memorySnapshot. Returns a queued command ID; completion is asynchronous and must be reconciled through memorySnapshot. Does not start work.",
    parameters: strictParameters(MemoryModel.MemoryActionInput),
    success: MemoryModel.CommandAccepted,
    failure: memoryFailure,
  }).annotate(McpToolPolicy, workspaceFeatureToolPolicy),
  Tool.make("memoryNoteSync", {
    description:
      "Queue synchronization of an active workspace note into Asphodel memory. Archived notes and missing notes are refused. Returns a queued command ID; completion is asynchronous and must be reconciled through memorySnapshot.",
    parameters: strictParameters(MemoryModel.NoteTargetInput),
    success: MemoryModel.CommandAccepted,
    failure: memoryFailure,
  }).annotate(McpToolPolicy, workspaceFeatureToolPolicy),
  Tool.make("memoryNoteUnsync", {
    description:
      "Queue removal of a note's memory synchronization while leaving the workspace note intact. Returns a queued command ID; completion is asynchronous and must be reconciled through memorySnapshot.",
    parameters: strictParameters(MemoryModel.NoteTargetInput),
    success: MemoryModel.CommandAccepted,
    failure: memoryFailure,
  }).annotate(McpToolPolicy, workspaceFeatureToolPolicy),
  Tool.make("activityRecent", {
    description:
      "List recent logical turns newest first with stable cursor pagination. Metadata only: no prompts, results, history or controls. Continue with next as before, preserving limit. Use before only as returned by the previous page.",
    parameters: strictParameters(ActivityModel.Recent),
    success: ActivityModel.Page,
    failure: activityFailure,
  })
    .annotate(Tool.Readonly, true)
    .annotate(McpToolPolicy, workspaceFeatureToolPolicy),
  Tool.make("hostStatus", {
    description:
      "Read the executor-persisted host status snapshot with freshness and sustained pressure dimensions. Missing snapshots are not_configured; never invents metrics or takes host actions.",
    parameters: strictParameters(Empty),
    success: HostStatus,
    failure: hostFailure,
  })
    .annotate(Tool.Readonly, true)
    .annotate(McpToolPolicy, workspaceFeatureToolPolicy),
  Tool.make("sentryAlertsList", {
    description:
      "List admitted Sentry alert metadata and pending or scheduled investigation receipts, newest observedAt first, delivery ID ascending for ties. Continue with next as after. Scheduled means handed to Chad's native timer, not completed. This read never starts investigations or fixes.",
    parameters: strictParameters(SentryModel.List),
    success: SentryModel.Page,
    failure: sentryFailure,
  })
    .annotate(Tool.Readonly, true)
    .annotate(McpToolPolicy, workspaceFeatureToolPolicy),
  Tool.make("pullRequestsList", {
    description:
      "List open pull requests visible to the configured GitHub account and organisations. Filters cover scope, repository, title search and cursor pagination. Returns private metadata and coverage limits; never modifies GitHub.",
    parameters: strictParameters(GitHub.ListInput),
    success: GitHub.PullRequestPage,
    failure: githubFailure,
  })
    .annotate(Tool.Readonly, true)
    .annotate(McpToolPolicy, workspaceFeatureToolPolicy),
  Tool.make("pullRequestsDetail", {
    description:
      "Read bounded changed-file metadata and patches for one pull request. Reuses the repository, number and page selection; optional head/base revisions reject changed comparisons. Never modifies GitHub or fabricates binary patches.",
    parameters: strictParameters(GitHub.Selection),
    success: GitHub.PullRequestDetail,
    failure: githubFailure,
  })
    .annotate(Tool.Readonly, true)
    .annotate(McpToolPolicy, workspaceFeatureToolPolicy),
)

const githubTimeout = <A, E>(
  effect: Effect.Effect<A, E>,
): Effect.Effect<A, E | GitHubUnavailable> =>
  Effect.timeoutOrElse(effect, {
    duration: "25 seconds",
    orElse: () => Effect.fail(new GitHubUnavailable({ reason: "unavailable" })),
  })

export const handlers = tools.toLayer(
  Effect.gen(function* () {
    const access = yield* McpAccess
    const memory = yield* Effect.serviceOption(MemoryProjection)
    const activity = yield* Effect.serviceOption(Activity)
    const host = yield* Effect.serviceOption(HostProjection)
    const sentry = yield* Effect.serviceOption(SentryProjection)
    const github = yield* Effect.serviceOption(PullRequests)

    const authorize = Effect.fn("McpWorkspaceFeatures.authorize")(function* () {
      yield* access.require(workspaceCapability)
      if (access.caller._tag === "Machine") {
        return yield* new AuthenticationError({ reason: "forbidden" })
      }
    })

    const requireMemory = () =>
      Option.match(memory, {
        onNone: () =>
          Effect.fail(
            new MemoryModel.MemoryProjectionError({
              reason: "not_configured",
            }),
          ),
        onSome: (service) => Effect.succeed(service),
      })

    return tools.of({
      memorySnapshot: Effect.fn("McpWorkspaceFeatures.memorySnapshot")(
        function* () {
          yield* authorize()
          const service = yield* requireMemory()
          return yield* service.snapshot
        },
      ),
      memoryAdd: Effect.fn("McpWorkspaceFeatures.memoryAdd")(function* (
        input: typeof MemoryModel.AddMemoryInput.Type,
      ) {
        yield* authorize()
        const service = yield* requireMemory()
        return yield* service.addMemory(input)
      }),
      memoryAction: Effect.fn("McpWorkspaceFeatures.memoryAction")(function* (
        input: typeof MemoryModel.MemoryActionInput.Type,
      ) {
        yield* authorize()
        const service = yield* requireMemory()
        return yield* service.memoryAction(input)
      }),
      memoryNoteSync: Effect.fn("McpWorkspaceFeatures.memoryNoteSync")(
        function* (input: typeof MemoryModel.NoteTargetInput.Type) {
          yield* authorize()
          const service = yield* requireMemory()
          return yield* service.syncNote(input)
        },
      ),
      memoryNoteUnsync: Effect.fn("McpWorkspaceFeatures.memoryNoteUnsync")(
        function* (input: typeof MemoryModel.NoteTargetInput.Type) {
          yield* authorize()
          const service = yield* requireMemory()
          return yield* service.unsyncNote(input)
        },
      ),
      activityRecent: Effect.fn("McpWorkspaceFeatures.activityRecent")(
        function* (input: typeof ActivityModel.Recent.Type) {
          yield* authorize()
          return yield* Option.match(activity, {
            onNone: () =>
              Effect.fail(
                new ActivityModel.ActivityUnavailable({
                  reason: "unavailable",
                }),
              ),
            onSome: (service) => service.recent(input),
          })
        },
      ),
      hostStatus: Effect.fn("McpWorkspaceFeatures.hostStatus")(function* () {
        yield* authorize()
        return yield* Option.match(host, {
          onNone: () =>
            Effect.fail(new HostProjectionError({ reason: "not_configured" })),
          onSome: (service) => service.latest,
        })
      }),
      sentryAlertsList: Effect.fn("McpWorkspaceFeatures.sentryAlertsList")(
        function* (input: typeof SentryModel.List.Type) {
          yield* authorize()
          return yield* Option.match(sentry, {
            onNone: () =>
              Effect.fail(
                new SentryProjectionError({ reason: "not_configured" }),
              ),
            onSome: (service) => service.list(input),
          })
        },
      ),
      pullRequestsList: Effect.fn("McpWorkspaceFeatures.pullRequestsList")(
        function* (input: typeof GitHub.ListInput.Type) {
          yield* authorize()
          return yield* Option.match(github, {
            onNone: () =>
              Effect.fail(new GitHubUnavailable({ reason: "not_configured" })),
            onSome: (service) => githubTimeout(service.list(input)),
          })
        },
      ),
      pullRequestsDetail: Effect.fn("McpWorkspaceFeatures.pullRequestsDetail")(
        function* (input: typeof GitHub.Selection.Type) {
          yield* authorize()
          return yield* Option.match(github, {
            onNone: () =>
              Effect.fail(new GitHubUnavailable({ reason: "not_configured" })),
            onSome: (service) => githubTimeout(service.detail(input)),
          })
        },
      ),
    })
  }),
)
