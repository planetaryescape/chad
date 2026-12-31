import { Config, Context, Effect, Layer, Option, Schedule } from "effect"
import { Tool, Toolkit } from "effect/ai"
import { ChatThread } from "effect/chat"
import * as Plugin from "../../Plugin.ts"
import {
  Admission,
  AdmissionUnavailable,
  List,
  makeAdmission,
  Page,
} from "./Admission.ts"
import { announcement, AnnouncementRecovery, announcing } from "./Announce.ts"
import { DispatchUnavailable, makeDispatch } from "./Dispatch.ts"
import { server } from "./Http.ts"

export const tools = Toolkit.make(
  Tool.make("sentryAlertsList", {
    description:
      "List admitted Sentry alert metadata and pending or scheduled investigation receipts, newest observedAt first, with delivery ID ascending for ties. Continue with next as after. Scheduled means handed to Chad's native timer, not completed. This read never starts investigations or fixes.",
    parameters: List,
    success: Page,
    failure: AdmissionUnavailable,
  }),
)

export const handlers = tools.toLayer(
  Effect.gen(function* () {
    const admission = yield* Admission
    return tools.of({ sentryAlertsList: admission.list })
  }),
)

const admissionLayer = Layer.effectContext(
  Effect.gen(function* () {
    const context = yield* Plugin.PluginContext
    const postTo = yield* Config.schema(ChatThread.FromString, "postTo").pipe(
      Config.option,
    )
    const thread = Option.getOrUndefined(postTo)
    const admission = yield* makeAdmission(
      context.store,
      thread === undefined
        ? undefined
        : (alert) => ({ thread, text: announcement(alert) }),
    )
    const bound = yield* announcing(admission)
    return Context.make(Admission, bound).pipe(
      Context.add(AnnouncementRecovery, { run: bound.announcePending }),
    )
  }),
)

const announcementRecovery = Effect.gen(function* () {
  const recovery = yield* AnnouncementRecovery
  yield* recovery.run.pipe(
    Effect.ignore,
    Effect.repeat(Schedule.spaced("5 seconds")),
  )
})

const recovery = Effect.gen(function* () {
  const invalidSettings = () =>
    new DispatchUnavailable({ reason: "invalid_settings" })
  const enabled = yield* Config.Boolean("investigationsEnabled").pipe(
    Config.withDefault(false),
    Effect.mapError(invalidSettings),
  )
  if (!enabled) return
  const ownerThread = yield* Config.String("ownerThread").pipe(
    Effect.mapError(invalidSettings),
  )
  const verified = yield* Config.Boolean("executorInspectionVerified").pipe(
    Config.withDefault(false),
    Effect.mapError(invalidSettings),
  )
  if (!verified) return
  const dispatch = yield* makeDispatch({ ownerThread })
  yield* dispatch.schedulePending.pipe(
    Effect.ignore,
    Effect.repeat(Schedule.spaced("5 seconds")),
  )
})

export default Plugin.make(
  Layer.mergeAll(
    Plugin.toolkit(tools).pipe(Layer.provide(handlers)),
    Plugin.background(server),
    Plugin.background(announcementRecovery),
    Plugin.background(recovery),
  ).pipe(Layer.provide(admissionLayer)),
)
