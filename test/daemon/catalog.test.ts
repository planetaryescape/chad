import { Schema } from "effect"
import { ChatThread } from "effect/chat"
import { expect, test } from "vitest"
import todos from "../../dist/plugins/todos/index.js"
import { Snapshot } from "../../dist/plugins/todos/CatalogModel.js"
import { scenario } from "../support/driver.ts"
import { printed, runs } from "../support/model.ts"
import { rows, says } from "../support/owner.ts"

const plugins = [{ name: "todos", plugin: todos }]
test("native catalog tools persist associations across daemon restart without executing or revising captured work", async () => {
  const running = await scenario({ plugins })
  const thread = await running.fakes.chat.makeThread("direct")
  await running.fakes.model.script([
    runs(`
      await todosCapture({ id: "task", title: "Task", description: "Keep exact content", project: null, priority: 1 });
      await notesCapture({ id: "note", title: "Design", body: "Reference only", project: "legacy" });
      const privateValue = "sample-private-excess-value";
      const rejected = [];
      for (const call of [
        () => catalog_project_create({ id: "must-not-save", name: "Rejected", description: "", expectedRevision: 1, execute: privateValue }),
        () => catalog_relationship_attach({ kind: "relates_to", from: { kind: "task", id: "task", execute: privateValue }, to: { kind: "note", id: "note" }, expectedRevision: 1 }),
        () => catalog_relationship_attach({ kind: "relates_to", from: { kind: "task", id: "task" }, to: { kind: "note", id: "note", execute: privateValue }, expectedRevision: 1 })
      ]) {
        try { await call(); rejected.push({ rejected: false }); }
        catch (error) { rejected.push({ rejected: true, sanitized: !String(error).includes(privateValue) }); }
      }
      console.log(JSON.stringify(rejected));
      console.log(JSON.stringify(await catalog_get({})));
      await catalog_project_create({ id: "effort", name: "Named effort", description: "Not a repo", expectedRevision: 1 });
      await catalog_project_attach({ projectId: "effort", entity: { kind: "task", id: "task" }, expectedRevision: 2 });
      await catalog_relationship_attach({ kind: "relates_to", from: { kind: "task", id: "task" }, to: { kind: "note", id: "note" }, expectedRevision: 3 });
      console.log(JSON.stringify(await catalog_get({})));
    `),
    { text: "Organized, not started." },
  ])
  await says(running, thread, "organize captured work")
  await running.fakes.chat.answers(thread, 1)
  const captured = printed((await running.fakes.model.calls())[1])[0]
    ?.trim()
    .split("\n")
  expect(JSON.parse(captured?.[0] ?? "")).toEqual([
    { rejected: true, sanitized: true },
    { rejected: true, sanitized: true },
    { rejected: true, sanitized: true },
  ])
  expect(
    Schema.decodeUnknownSync(Schema.fromJsonString(Snapshot))(captured?.[1]),
  ).toMatchObject({
    revision: 1,
    projects: [],
    relationships: [],
  })
  const saved = Schema.decodeUnknownSync(Schema.fromJsonString(Snapshot))(
    captured?.[2],
  )
  expect(saved).toMatchObject({
    revision: 4,
    relationships: [
      {
        kind: "relates_to",
        from: { kind: "note", id: "note" },
        to: { kind: "task", id: "task" },
      },
    ],
  })
  expect(rows(running, "SELECT origin FROM turns")).toEqual([
    { origin: "message" },
  ])
  expect(await running.stop()).toBe(0)
  const restarted = await scenario({ directory: running.directory, plugins })
  let next = await restarted.fakes.chat.makeThread("direct")
  while (ChatThread.toString(next) === ChatThread.toString(thread)) {
    next = await restarted.fakes.chat.makeThread("direct")
  }
  await restarted.fakes.model.script([
    runs(`
      console.log(JSON.stringify(await catalog_get({})));
      console.log(JSON.stringify(await catalog_query({ projectId: "effort", limit: 100 })));
      console.log(JSON.stringify(await todosList({ limit: 100 })));
      console.log(JSON.stringify(await notesGet({ id: "note" })));
    `),
    { text: "Recovered." },
  ])
  await says(restarted, next, "show saved organization")
  await restarted.fakes.chat.answers(next, 1)
  const output = printed((await restarted.fakes.model.calls())[1])[0]
    ?.trim()
    .split("\n")
  expect(
    Schema.decodeUnknownSync(Schema.fromJsonString(Snapshot))(output?.[0]),
  ).toEqual(saved)
  expect(output?.[1]).toContain('"projectIds":["effort"]')
  expect(output?.[2]).toContain('"project":null')
  expect(output?.[2]).toContain('"revision":1')
  expect(output?.[2]).toContain('"status":"todo"')
  expect(output?.[3]).toContain('"project":"legacy"')
  expect(output?.[3]).toContain('"revision":1')
})
