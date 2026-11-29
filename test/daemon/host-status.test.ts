import { join } from "node:path"
import { Schema } from "effect"
import { expect, test } from "vitest"
import hostStatus from "../../dist/plugins/host-status/index.js"
import { Status } from "../../dist/plugins/host-status/model.js"
import { applied } from "../support/applied.ts"
import { fresh, scenario } from "../support/driver.ts"
import { printed, runs } from "../support/model.ts"
import { posted, rows, says } from "../support/owner.ts"

test("the native host tool returns unavailable mounted-host metrics without sending automatic notifications or scheduling work", async () => {
  const directory = fresh()
  applied(join(directory, "data", "repo"), {
    "chad.json": JSON.stringify({
      plugins: {
        "host-status": {
          enabled: true,
          settings: {
            procRoot: join(directory, "absent-host-metrics"),
            dataPath: join(directory, "data"),
            sampling: false,
          },
        },
      },
    }),
  })
  const running = await scenario({
    directory,
    plugins: [{ name: "host-status", plugin: hostStatus }],
  })
  const thread = await running.fakes.chat.makeThread("direct")
  await running.fakes.model.script([
    runs("console.log(JSON.stringify(await hostStatus({})));"),
    { text: "Host metrics are unavailable." },
  ])
  await says(running, thread, "check the host without taking action")
  await running.fakes.chat.answers(thread, 1)
  const output = printed((await running.fakes.model.calls())[1])[0]
  const status = Schema.decodeUnknownSync(Schema.fromJsonString(Status))(
    output?.trim(),
  )
  expect(status).toMatchObject({
    freshness: "unavailable",
    overall: "unknown",
    historySamples: 1,
    latest: {
      cpu: { usageRatio: { _tag: "Unavailable", reason: "missing" } },
      memory: { totalBytes: { _tag: "Unavailable", reason: "missing" } },
      dataVolume: { totalBytes: { _tag: "Available" } },
    },
  })
  expect(await posted(running, thread)).toEqual([
    "Host metrics are unavailable.",
  ])
  expect(rows(running, "SELECT origin FROM turns")).toEqual([
    { origin: "message" },
  ])
  expect(rows(running, "SELECT name FROM timers")).toEqual([])
})
