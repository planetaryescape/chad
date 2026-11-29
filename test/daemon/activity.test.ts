import { Effect, Layer, Option, Schema } from "effect"
import { Tool, Toolkit } from "effect/ai"
import { ChatThread } from "effect/chat"
import { SqlClient } from "effect/sql"
import { expect, test } from "vitest"
import * as Activity from "../../dist/Activity.js"
import * as Plugin from "../../dist/Plugin.js"
import { scenario } from "../support/driver.ts"
import { printed, runs } from "../support/model.ts"
import { says } from "../support/owner.ts"

const tools = Toolkit.make(
  Tool.make("activityRecent", {
    description: "Read persisted turn metadata without message content.",
    parameters: Activity.Recent,
    success: Activity.Page,
    failure: Activity.Unavailable,
  }),
)

const reader = () => {
  let sqlVisible = false
  let limitRejected = false
  const handlers = tools.toLayer(
    Effect.gen(function* () {
      const activity = yield* Activity.Activity
      sqlVisible = Option.isSome(
        yield* Effect.serviceOption(SqlClient.SqlClient),
      )
      const invalid = yield* activity.recent({ limit: 101 }).pipe(Effect.result)
      limitRejected =
        invalid._tag === "Failure" && invalid.failure.reason === "invalid_input"
      return tools.of({
        activityRecent: Effect.fnUntraced(function* (input) {
          if (Option.isSome(yield* Effect.serviceOption(SqlClient.SqlClient))) {
            sqlVisible = true
          }
          return yield* activity.recent(input)
        }),
      })
    }),
  )
  return {
    plugin: Plugin.make(Plugin.toolkit(tools).pipe(Layer.provide(handlers))),
    sqlVisible: () => sqlVisible,
    limitRejected: () => limitRejected,
  }
}

test("plugins can page real persisted turn metadata without SQL or message content, and finished activity survives restart", async () => {
  const firstReader = reader()
  const running = await scenario({
    plugins: [{ name: "activity-reader", plugin: firstReader.plugin }],
  })
  const thread = await running.fakes.chat.makeThread("direct")
  await running.fakes.model.script([{ text: "private-response-marker" }])
  await says(running, thread, "private-prompt-marker")
  await running.fakes.chat.answers(thread, 1)

  await running.fakes.model.script([
    runs(`
      const first = await activityRecent({ limit: 1 });
      const second = await activityRecent({ limit: 1, before: first.next });
      console.log(JSON.stringify({ first, second }));
    `),
    { text: "Metadata only." },
  ])
  await says(running, thread, "inspect saved activity")
  await running.fakes.chat.answers(thread, 2)
  const output = printed((await running.fakes.model.calls())[1])[0]
  expect(output).toBeDefined()
  const pages = Schema.decodeUnknownSync(
    Schema.fromJsonString(
      Schema.Struct({
        first: Activity.Page,
        second: Activity.Page,
      }),
    ),
  )(output?.trim())
  expect(pages.first.turns).toHaveLength(1)
  expect(pages.first.next).not.toBeNull()
  expect(pages.second.turns).toHaveLength(1)
  expect(pages.second.next).toBeNull()
  expect(pages.first.turns[0]).toMatchObject({
    origin: "message",
    outcome: null,
    endedAt: null,
  })
  expect(pages.second.turns[0]).toMatchObject({
    origin: "message",
    outcome: "answered",
  })
  expect(pages.first.turns[0]?.id).not.toBe(pages.second.turns[0]?.id)
  for (const turn of [...pages.first.turns, ...pages.second.turns]) {
    expect(Object.keys(turn).sort()).toEqual([
      "endedAt",
      "id",
      "model",
      "origin",
      "outcome",
      "sessionId",
      "startedAt",
    ])
  }
  expect(output).not.toContain("private-prompt-marker")
  expect(output).not.toContain("private-response-marker")
  expect(firstReader.sqlVisible()).toBe(false)
  expect(firstReader.limitRejected()).toBe(true)
  expect(await running.stop()).toBe(0)

  const secondReader = reader()
  const restarted = await scenario({
    directory: running.directory,
    plugins: [{ name: "activity-reader", plugin: secondReader.plugin }],
  })
  let nextThread = await restarted.fakes.chat.makeThread("direct")
  while (ChatThread.toString(nextThread) === ChatThread.toString(thread)) {
    nextThread = await restarted.fakes.chat.makeThread("direct")
  }
  await restarted.fakes.model.script([
    runs("console.log(JSON.stringify(await activityRecent({ limit: 100 })));"),
    { text: "Read saved activity." },
  ])
  await says(restarted, nextThread, "read activity after restart")
  await restarted.fakes.chat.answers(nextThread, 1)
  const savedOutput = printed((await restarted.fakes.model.calls())[1])[0]
  expect(savedOutput).toBeDefined()
  const saved = Schema.decodeUnknownSync(Schema.fromJsonString(Activity.Page))(
    savedOutput?.trim(),
  )
  expect(saved.turns).toHaveLength(3)
  expect(
    saved.turns.find((turn) => turn.id === pages.second.turns[0]?.id),
  ).toEqual(pages.second.turns[0])
  expect(
    saved.turns.find((turn) => turn.id === pages.first.turns[0]?.id),
  ).toMatchObject({
    outcome: "answered",
    sessionId: pages.first.turns[0]?.sessionId,
    startedAt: pages.first.turns[0]?.startedAt,
  })
  expect(savedOutput).not.toContain("private-prompt-marker")
  expect(savedOutput).not.toContain("private-response-marker")
  expect(secondReader.sqlVisible()).toBe(false)
})
