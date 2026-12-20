import { createServer } from "node:http"
import { expect, test } from "vitest"
import { execute } from "../support/database.ts"
import { scenario } from "../support/driver.ts"
import { says, lines } from "../support/owner.ts"

test("a terminal internal turn failure queues one coarse incident, not model failures, and the next turn still runs", async () => {
  const envelopes: string[] = []
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(Buffer.from(chunk))
    envelopes.push(Buffer.concat(chunks).toString())
    response.writeHead(200).end("{}")
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const address = server.address()
  if (address === null || typeof address === "string")
    throw new Error("no listener")
  const running = await scenario({
    env: { CHAD_SENTRY_DSN: "http://public@127.0.0.1:" + address.port + "/1" },
  })
  try {
    await running.fakes.model.script([
      { status: 400 },
      { text: "private generated answer" },
    ])
    const thread = await running.fakes.chat.makeThread("direct")
    await says(running, thread, "private first prompt")
    await lines(running, "turn.failed", 1)
    expect(envelopes).toEqual([])
    // Failing the native history save is a daemon defect, not a provider or tool error.
    execute(
      running.data,
      "CREATE TRIGGER synthetic_bug BEFORE INSERT ON session_messages BEGIN SELECT RAISE(ABORT, 'synthetic private SQL error'); END",
    )
    await says(running, thread, "private second prompt")
    const incident = await running.logged("incident.captured")
    await lines(running, "turn.failed", 2)
    execute(running.data, "DROP TRIGGER synthetic_bug")
    await running.fakes.model.script([{ text: "recovered" }])
    await says(running, thread, "private third prompt")
    await running.logged("turn.ended")
    expect(await running.stop()).toBe(0)
    expect(envelopes).toHaveLength(1)
    const wire = envelopes[0]!
    expect(wire).not.toContain("private")
    const event = JSON.parse(wire.trim().split("\n")[2]!)
    expect(event.event_id).toBe(incident.annotations["incident"])
    expect(event.tags).toEqual({
      component: "native-daemon",
      boundary: "turn",
      code: "internal",
    })
  } finally {
    await running.stop()
    server.closeAllConnections()
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    )
  }
})
