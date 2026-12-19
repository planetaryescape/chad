import * as AgentTools from "clanka/AgentTools"
import { Context, Deferred, Effect, Layer, Option } from "effect"
import type { Tool, Toolkit } from "effect/ai"
import type { CloudError } from "./Protocol.ts"
import type { TurnError } from "./TurnExecutor.ts"

export const make = Effect.gen(function* () {
  const failed = yield* Deferred.make<never, CloudError | TurnError>()
  let barrier: Effect.Effect<void, CloudError | TurnError> = Effect.void
  return {
    fail: (error: CloudError | TurnError) =>
      Effect.andThen(Deferred.fail(failed, error), Effect.interrupt),
    check: Effect.suspend(() => barrier).pipe(
      Effect.catch((error) =>
        Effect.andThen(Deferred.fail(failed, error), Effect.interrupt),
      ),
    ),
    failed: Deferred.await(failed),
    setBarrier: (next: Effect.Effect<void, CloudError | TurnError>) => {
      barrier = next
    },
  }
})

export const handlers = (check: Effect.Effect<void>) => {
  const wrap = <const Name extends string>(tool: {
    readonly id: string
    readonly name: Name
  }) => {
    const key = Context.Service<Tool.Handler<Name>>(tool.id)
    return Layer.effect(
      key,
      Effect.gen(function* () {
        const original = yield* key
        return {
          ...original,
          handler: (params: unknown, options: unknown) =>
            Effect.andThen(check, original.handler(params, options)),
        }
      }),
    )
  }
  const tools = AgentTools.AgentTools.tools
  return Layer.mergeAll(
    wrap(tools.changeDirectory),
    wrap(tools.readFile),
    wrap(tools.run),
    wrap(tools.rg),
    wrap(tools.subagent),
    wrap(tools.gh),
    wrap(tools.bash),
    wrap(tools.applyPatch),
    wrap(tools.writeFile),
    wrap(tools.removeFile),
    wrap(tools.renameFile),
    wrap(tools.ls),
    wrap(tools.webSearch),
    wrap(tools.fetchMarkdown),
    wrap(tools.sleep),
    wrap(tools.taskOutput),
    wrap(tools.waitTasks),
    wrap(tools.stopTask),
    wrap(tools.listTasks),
    wrap(tools.messageAgent),
    wrap(tools.taskComplete),
  ).pipe(Layer.provide(AgentTools.AgentToolHandlers))
}

export const toolContext = (
  toolkit: Toolkit.Any,
  context: Context.Context<never>,
  check: Effect.Effect<void>,
) => {
  let guarded = context
  for (const tool of Object.values(toolkit.tools)) {
    const key = Context.Service<Tool.Handler<string>>(tool.id)
    const original = Option.getOrThrow(Context.getOption(context, key))
    guarded = Context.add(guarded, key, {
      ...original,
      handler: (params, options) =>
        Effect.andThen(check, original.handler(params, options)),
    })
  }
  return guarded
}
