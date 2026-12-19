import { env } from "cloudflare:workers"
import { SELF } from "cloudflare:test"
import { drizzle } from "drizzle-orm/d1"
import { expect, it } from "vitest"
import { requests } from "../src/execution/schema.ts"
import worker from "../src/worker.ts"

it("does not bypass Cluster when its private gateway is unavailable", async () => {
  const owner = "pool-boundary-owner-fixture-".repeat(2)
  const bindings = {
    DB: env.DB,
    OWNER_API_TOKEN: owner,
    DASHBOARD_ORIGIN: "https://chad.example",
    CLUSTER_POOL: SELF,
    CLUSTER_GATEWAY_TOKEN: "entities-proof",
  }
  const unavailablePool: Pick<Fetcher, "fetch"> = {
    fetch: () => Promise.reject(new Error("Fixture pool is unavailable")),
  }
  const send = (
    path: string,
    body: unknown,
    pool: Pick<Fetcher, "fetch"> = SELF,
  ) =>
    worker.fetch(
      new Request(`https://chad.example${path}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${owner}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
      }),
      { ...bindings, CLUSTER_POOL: pool },
    )
  const registered = await send("/api/machines/register", {
    machineId: "pool-boundary-machine",
    name: "Fixture",
    capabilities: [],
  })
  expect(registered.status).toBe(200)
  await registered.arrayBuffer()
  const created = await send("/api/sessions/create", {
    sessionId: "pool-boundary-session",
    threadId: "pool-boundary-thread",
    machineId: "pool-boundary-machine",
  })
  expect(created.status).toBe(200)
  await created.arrayBuffer()
  const refused = await send(
    "/api/sessions/admit",
    {
      sessionId: "pool-boundary-session",
      requestKey: "pool-boundary-request",
      turnId: "pool-boundary-turn",
      payload: { _tag: "Message", text: "Fixture", source: "owner" },
    },
    unavailablePool,
  )
  expect(refused.status).toBe(503)
  await refused.arrayBuffer()
  expect(
    await drizzle(env.DB)
      .select({ requestKey: requests.requestKey })
      .from(requests),
  ).toEqual([])
})
