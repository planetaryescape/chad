import { env } from "cloudflare:workers"
import { SELF } from "cloudflare:test"
import { Effect, Schema } from "effect"
import { expect, it } from "vitest"
import { Outcome } from "../src/connections/PluginTurns.ts"
import * as P from "../src/execution/Protocol.ts"
import worker from "../src/worker.ts"

const owner = "plugin-turn-owner-fixture-".repeat(3)
const bindings = {
  DB: env.DB,
  OWNER_API_TOKEN: owner,
  DASHBOARD_ORIGIN: "https://chad.example",
  CLUSTER_POOL: SELF,
  CLUSTER_GATEWAY_TOKEN: "entities-proof",
}
interface Machine {
  readonly machineId: string
  readonly token: string
}
const send = (
  path: string,
  body: unknown,
  machine?: Machine,
  pool: Pick<Fetcher, "fetch"> = SELF,
) =>
  worker.fetch(
    new Request(`https://chad.example/api/${path}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${machine?.token ?? owner}`,
        "content-type": "application/json",
        ...(machine === undefined
          ? {}
          : { "x-chad-machine-id": machine.machineId }),
      },
      body: JSON.stringify(body),
    }),
    { ...bindings, CLUSTER_POOL: pool },
  )
const decode = async <A>(
  response: Response,
  schema: Schema.ConstraintDecoder<A>,
) => {
  expect(response.status, await response.clone().text()).toBe(200)
  const input: unknown = await response.json()
  return Effect.runPromise(Schema.decodeUnknownEffect(schema)(input))
}
const status = async (response: Response, expected: number) => {
  expect.soft(response.status, await response.text()).toBe(expected)
}
const register = async (machineId: string) => {
  const registered = await decode(
    await send("machines/register", {
      machineId,
      name: machineId,
      capabilities: ["plugin", "background"],
    }),
    Schema.Struct({ machine: P.Machine, token: Schema.String }),
  )
  const machine = { machineId, token: registered.token }
  await decode(
    await send(
      "machines/connect",
      { machineId, incarnationId: "process", protocolVersion: 1 },
      machine,
    ),
    P.ConnectResult,
  )
  await decode(
    await send(
      "machines/capabilities",
      { machineId, incarnationId: "process", capabilities: ["plugin"] },
      machine,
    ),
    P.Machine,
  )
  return machine
}
const target = {
  workspaceId: "plugin-workspace",
  connectionId: "discord",
  threadId: "thread",
  actorId: "owner",
}
const operation = {
  ...target,
  plugin: "plugin",
  operationId: "first",
}
const admission = { ...operation, prompt: "Run plugin", label: "Fixture" }
const configure = (connectorId: string) =>
  send("connections/configure", {
    workspaceId: target.workspaceId,
    connectionId: target.connectionId,
    connectorId,
    actorIds: [target.actorId],
    expectedRevision: 0,
  })
const claim = async (work: P.WorkRequest, machine: Machine) => {
  const result = await decode(
    await send(
      "execution/claim",
      {
        requestKey: work.requestKey,
        incarnationId: "process",
        operationId: `claim-${work.requestKey}`,
      },
      machine,
    ),
    P.ClaimResult,
  )
  if (result._tag !== "Granted") throw new Error("Expected granted plugin turn")
  return result.execution
}
const complete = (execution: P.ExecutionRef, machine: Machine) =>
  send(
    "execution/complete",
    {
      execution,
      operationId: `complete-${execution.requestKey}`,
      outcome: { _tag: "Succeeded", result: { reply: "Completed plugin" } },
      checkpoint: { firstSequence: 0, events: [] },
    },
    machine,
  )

it("resolves canonical plugin sessions, queues behind active turns, and preserves operation identity across reset", async () => {
  const machine = await register("plugin-connector")
  await status(await configure(machine.machineId), 200)
  const session = await decode(
    await send("connections/resolve", target, machine),
    P.Session,
  )
  expect(
    await decode(await send("connections/resolve", target, machine), P.Session),
  ).toEqual(session)
  const work = await decode(
    await send("connections/turns/admit", admission, machine),
    P.WorkRequest,
  )
  expect(work.sessionId).toBe(session.sessionId)
  let unavailableCalls = 0
  await status(
    await send(
      "connections/turns/admit",
      { ...admission, operationId: "pool-unavailable" },
      machine,
      {
        fetch: () => {
          unavailableCalls++
          return Promise.reject(new Error("Fixture pool is unavailable"))
        },
      },
    ),
    503,
  )
  expect(unavailableCalls).toBeGreaterThan(0)
  await status(
    await send(
      "connections/turns/outcome",
      { ...operation, operationId: "pool-unavailable" },
      machine,
    ),
    404,
  )
  expect(work.payload).toMatchObject({
    _tag: "Plugin",
    plugin: "plugin",
    input: {
      label: "Fixture",
      source: { threadId: "thread", actorId: "owner" },
    },
  })
  expect(
    await decode(
      await send("connections/turns/outcome", operation, machine),
      Outcome,
    ),
  ).toEqual({ state: "Pending", outcome: null })
  const execution = await claim(work, machine)
  expect(
    await decode(
      await send("connections/turns/outcome", operation, machine),
      Outcome,
    ),
  ).toEqual({ state: "Running", outcome: null })
  const queued = await decode(
    await send(
      "connections/turns/admit",
      { ...admission, operationId: "queued" },
      machine,
    ),
    P.WorkRequest,
  )
  expect(queued.requestKey).not.toBe(work.requestKey)
  const controls = await decode(
    await send(
      "execution/controls",
      { execution, after: null, limit: 100 },
      machine,
    ),
    P.ListControlsResult,
  )
  expect(controls.controls).toEqual([])
  expect(
    await decode(
      await send(
        "connections/turns/outcome",
        { ...operation, operationId: "queued" },
        machine,
      ),
      Outcome,
    ),
  ).toEqual({ state: "Pending", outcome: null })
  await decode(await complete(execution, machine), P.CompleteResult)
  expect(
    await decode(
      await send("connections/turns/outcome", operation, machine),
      Outcome,
    ),
  ).toEqual({
    state: "Finished",
    outcome: { _tag: "Succeeded", result: { reply: "Completed plugin" } },
  })
  await decode(
    await complete(await claim(queued, machine), machine),
    P.CompleteResult,
  )
  const current = await decode(
    await send("sessions/get", { sessionId: session.sessionId }),
    P.Session,
  )
  const successor = await decode(
    await send("sessions/reset", {
      sessionId: current.sessionId,
      successorId: "plugin-successor",
      expectedRevision: current.revision,
      operationId: "reset",
    }),
    P.Session,
  )
  expect(
    await decode(await send("connections/resolve", target, machine), P.Session),
  ).toEqual(successor)
  expect(
    await decode(
      await send("connections/turns/admit", admission, machine),
      P.WorkRequest,
    ),
  ).toEqual(work)
  for (const changed of [
    { ...admission, prompt: "Changed prompt" },
    { ...admission, label: "Changed label" },
    { ...admission, mention: target.actorId },
    { ...admission, threadId: "different-thread" },
  ]) {
    await status(await send("connections/turns/admit", changed, machine), 409)
  }
  const next = await decode(
    await send(
      "connections/turns/admit",
      { ...admission, operationId: "after-reset" },
      machine,
    ),
    P.WorkRequest,
  )
  expect(next.sessionId).toBe(successor.sessionId)
})

it("fences plugin resolution, admission and outcome polling by connector, actor, capability and session owner", async () => {
  const machine = await register("plugin-connector")
  const other = await register("other-connector")
  await status(await configure(machine.machineId), 200)
  await status(await send("connections/resolve", target), 401)
  const routes = [
    { route: "connections/resolve", input: target },
    { route: "connections/turns/admit", input: admission },
    { route: "connections/turns/outcome", input: operation },
  ]
  for (const { route, input } of routes) {
    await status(await send(route, input, other), 403)
    await status(
      await send(route, { ...input, actorId: "stranger" }, machine),
      403,
    )
  }
  await status(
    await send(
      "connections/turns/admit",
      { ...admission, plugin: "background" },
      machine,
    ),
    409,
  )
  await status(
    await send(
      "connections/turns/admit",
      { ...admission, plugin: "undeclared" },
      machine,
    ),
    409,
  )
  await status(
    await send(
      "connections/turns/admit",
      { ...admission, mention: "stranger" },
      machine,
    ),
    403,
  )
  expect(
    await decode(
      await send(
        "connections/current",
        { ...target, threadId: "other-thread" },
        machine,
      ),
      Schema.Struct({ session: Schema.NullOr(P.Session) }),
    ),
  ).toEqual({ session: null })
  const work = await decode(
    await send("connections/turns/admit", admission, machine),
    P.WorkRequest,
  )
  await status(
    await send(
      "connections/turns/outcome",
      { ...operation, threadId: "other-thread" },
      machine,
    ),
    403,
  )
  await status(
    await send(
      "connections/turns/outcome",
      { ...operation, plugin: "background" },
      machine,
    ),
    404,
  )
  await decode(
    await complete(await claim(work, machine), machine),
    P.CompleteResult,
  )
  const session = await decode(
    await send("sessions/get", { sessionId: work.sessionId }),
    P.Session,
  )
  await decode(
    await send("sessions/reassign", {
      sessionId: session.sessionId,
      machineId: other.machineId,
      expectedRevision: session.revision,
    }),
    P.Session,
  )
  await status(await send("connections/turns/outcome", operation, machine), 403)
  await status(
    await send("machines/revoke", { machineId: machine.machineId }),
    200,
  )
  for (const { route, input } of routes) {
    await status(await send(route, input, machine), 401)
  }
})
