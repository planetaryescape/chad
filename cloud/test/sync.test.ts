import { env } from "cloudflare:workers"
import { SELF } from "cloudflare:test"
import { Client } from "@yielded/sync/client"
import { CurrentActor } from "@yielded/sync/client/CurrentActor"
import { Transport } from "@yielded/sync/client/Transport"
import { ProtocolError } from "@yielded/sync/Model"
import { Effect, Layer, Stream } from "effect"
import { expect, it } from "vitest"
import { Tasks } from "../src/sync/Contract.ts"
import worker from "../src/worker.ts"

const ownerToken = "sync-owner-fixture-".repeat(3)
const bindings = {
  DB: env.DB,
  OWNER_API_TOKEN: ownerToken,
  DASHBOARD_ORIGIN: "https://dashboard.example.com",
  CLUSTER_POOL: SELF,
  CLUSTER_GATEWAY_TOKEN: "entities-proof",
}
const post = (
  path: string,
  body: unknown,
  headers: Record<string, string> = { authorization: `Bearer ${ownerToken}` },
) =>
  worker.fetch(
    new Request(`https://cloud.example.com${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    }),
    bindings,
  )
// Wire responses are checked field by field below.
// oxlint-disable-next-line no-explicit-any
type Wire = any
const json = async (response: Response): Promise<Wire> => {
  expect(response.status, await response.clone().text()).toBe(200)
  return response.json()
}
const issue = async (clientId: string, grants: ReadonlyArray<unknown>) => {
  const issued = await json(
    await post("/api/clients/issue", {
      clientId,
      name: clientId,
      grants,
      expiresAt: Date.now() + 3_600_000,
    }),
  )
  return {
    authorization: `Bearer ${issued.credential}`,
    "x-chad-client-id": clientId,
  }
}
const task = (id: string, title: string) => ({
  id,
  title,
  description: "",
  project: null,
  priority: 1,
})

it("syncs phone tasks with the web board in both directions and never applies a retried command twice", async () => {
  const phone = await issue("phone", [{ _tag: "Workspace" }])
  const executor = await issue("executor-only", [
    { _tag: "Executor", machineIds: ["desktop-a"] },
  ])
  await json(await post("/api/todos/capture", task("web-1", "Written on web")))

  const forbidden = await post(
    "/api/sync/tasks",
    { _tag: "Snapshot" },
    executor,
  )
  expect(forbidden.status).toBe(403)

  const sync = async (body: unknown) => {
    const response = await post("/api/sync/tasks", body, phone)
    const value: Wire = await response.json()
    if (value?.protocolError !== undefined)
      throw new ProtocolError(value.protocolError)
    return value
  }
  const commands: unknown[] = []
  const transport = Layer.succeed(Transport, {
    snapshot: () => Effect.promise(() => sync({ _tag: "Snapshot" })),
    subscribe: (request) =>
      Stream.fromEffect(
        Effect.promise(() =>
          sync({
            _tag: "Bootstrap",
            ...(request.after === undefined ? {} : { after: request.after }),
          }),
        ),
      ).pipe(Stream.concat(Stream.never)),
    execute: (command) => {
      commands.push(command)
      return Effect.promise(() => sync({ _tag: "Execute", command }))
    },
    result: (command) =>
      Effect.promise(() => sync({ _tag: "Result", command })),
    publishMessage: () => Effect.void,
  })
  const definition = Client.definition(Tasks, {
    applyEvent: (snapshot, event) =>
      event._tag === "Put"
        ? {
            tasks: [
              ...snapshot.tasks.filter(({ id }) => id !== event.task.id),
              event.task,
            ],
          }
        : { tasks: snapshot.tasks.filter(({ id }) => id !== event.id) },
  })

  const { seen, captured } = await Effect.runPromise(
    Effect.gen(function* () {
      const client = yield* Client.make(definition, {
        persistence: { mode: "volatile" },
      })
      const lease = yield* client.open(Tasks.address("personal"))
      const seen = yield* lease.ready
      const captured = yield* lease.execute(
        Tasks.actions.capture,
        task("phone-1", "Written on phone"),
      )
      return { seen, captured }
    }).pipe(
      Effect.provide(transport),
      Effect.provideService(CurrentActor, { actorId: "client:phone" }),
      Effect.scoped,
    ),
  )
  expect(seen.source.tasks.map(({ id }) => id)).toEqual(["web-1"])
  expect(captured).toMatchObject({ id: "phone-1", status: "todo", revision: 1 })

  const listed = await json(await post("/api/todos/list", { limit: 10 }))
  expect(listed.tasks.map(({ id }: { id: string }) => id)).toEqual([
    "phone-1",
    "web-1",
  ])
  const author = await json(
    await post("/api/metadata/get", { kind: "task", id: "phone-1" }),
  )
  expect(author.authoredBy).toBe("human")

  // A retry of the same command returns its first outcome and adds nothing.
  const [command] = commands
  const first = await sync({ _tag: "Execute", command })
  expect(first._tag).toBe("Succeeded")
  const position = first.position
  const again = await sync({ _tag: "Execute", command })
  expect(again).toEqual(first)

  // A web edit and a handoff reach the phone as events, not a resync.
  await json(
    await post("/api/todos/complete", { id: "web-1", expectedRevision: 1 }),
  )
  await json(
    await post("/api/metadata/set-handoff", {
      kind: "task",
      id: "phone-1",
      expectedRevision: 1,
      handoff: "ready_for_agent",
    }),
  )
  const caught = await sync({ _tag: "Bootstrap", after: position })
  expect(caught._tag).toBe("Events")
  expect(
    caught.events.map(({ event }: Wire) => [
      event.payload.task.id,
      event.payload.task.status,
      event.payload.task.revision,
    ]),
  ).toEqual([
    ["web-1", "done", 2],
    ["phone-1", "todo", 2],
  ])

  // A phone edit against a stale revision is rejected, not applied.
  const stale = await sync({
    _tag: "Execute",
    command: {
      ...(command as object),
      commandId: "stale-edit",
      action: "change",
      admittedGeneration: position.sourceAuthorityGeneration,
      payload: { _tag: "Complete", id: "phone-1", expectedRevision: 1 },
    },
  })
  expect(stale).toMatchObject({
    _tag: "Rejected",
    error: { _tag: "TodoError", reason: "conflict" },
  })
  const after = await json(await post("/api/todos/list", { limit: 10 }))
  expect(
    after.tasks.find(({ id }: { id: string }) => id === "phone-1").status,
  ).toBe("todo")
})
