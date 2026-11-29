import { Schema } from "effect"
import { ChatThread } from "effect/chat"
import { expect, test } from "vitest"
import todos from "../../dist/plugins/todos/index.js"
import { Page } from "../../dist/plugins/todos/Todos.js"
import { scenario } from "../support/driver.ts"
import { printed, runs } from "../support/model.ts"
import { rows, says } from "../support/owner.ts"

const plugins = [{ name: "todos", plugin: todos }]
const pageOf = (output: string | undefined) => {
  expect(output).toBeDefined()
  return Schema.decodeUnknownSync(Schema.fromJsonString(Page))(output?.trim())
}

test("native todo tools persist captures and triage across restart without starting work or losing provenance", async () => {
  const running = await scenario({ plugins })
  const thread = await running.fakes.chat.makeThread("direct")
  await running.fakes.model.script([
    runs(`
      await todosCapture({
        id: "oracle.task-42",
        title: "Investigate alert",
        description: "Keep the original evidence",
        project: "chad",
        priority: 2,
        sources: [{
          kind: "oracle",
          externalId: "task-42",
          uri: "https://example.invalid/issue/42",
          excerpt: "Original report",
          attachmentIds: ["attachment-1"]
        }]
      });
      await todosCapture({
        id: "later",
        title: "Maybe later",
        description: "",
        project: null,
        priority: 0
      });
      await todosSetStatus({
        id: "oracle.task-42",
        expectedRevision: 1,
        status: "in_progress"
      });
      await todosTriage({ changes: [
        { _tag: "SetStatus", id: "later", expectedRevision: 1, status: "waiting" }
      ] });
      await todosEdit({
        id: "oracle.task-42",
        expectedRevision: 2,
        title: "Inspect alert",
        description: "Keep the original evidence",
        project: "chad",
        priority: 3
      });
      console.log(JSON.stringify(await todosList({ limit: 100 })));
    `),
    { text: "Captured, not started." },
  ])
  await says(running, thread, "capture these for later")
  await running.fakes.chat.answers(thread, 1)
  const before = pageOf(printed((await running.fakes.model.calls())[1])[0])
  expect(before.tasks).toHaveLength(2)
  expect(
    before.tasks.find((task) => task.id === "oracle.task-42"),
  ).toMatchObject({
    title: "Inspect alert",
    revision: 3,
    status: "in_progress",
    sources: [
      {
        kind: "oracle",
        externalId: "task-42",
        uri: "https://example.invalid/issue/42",
        excerpt: "Original report",
        attachmentIds: ["attachment-1"],
      },
    ],
  })
  expect(before.tasks.find((task) => task.id === "later")).toMatchObject({
    status: "waiting",
    revision: 2,
  })
  expect(rows(running, "SELECT origin FROM turns")).toEqual([
    { origin: "message" },
  ])
  expect(await running.stop()).toBe(0)

  const restarted = await scenario({
    directory: running.directory,
    plugins,
  })
  let other = await restarted.fakes.chat.makeThread("direct")
  while (ChatThread.toString(other) === ChatThread.toString(thread)) {
    other = await restarted.fakes.chat.makeThread("direct")
  }
  await restarted.fakes.model.script([
    runs(`
      console.log(JSON.stringify(await todosList({ limit: 100 })));
      await todosTriage({ changes: [
        { _tag: "Complete", id: "oracle.task-42", expectedRevision: 3 },
        { _tag: "Cancel", id: "later", expectedRevision: 2 }
      ] });
      console.log(JSON.stringify(await todosList({ limit: 100 })));
    `),
    { text: "Triaged." },
  ])
  await says(restarted, other, "triage the saved tasks")
  await restarted.fakes.chat.answers(other, 1)
  const output = printed((await restarted.fakes.model.calls())[1])[0]
    ?.trim()
    .split("\n")
  expect(pageOf(output?.[0])).toEqual(before)
  const after = pageOf(output?.[1])
  expect(
    after.tasks.map(({ id, status, revision }) => ({
      id,
      status,
      revision,
    })),
  ).toEqual([
    { id: "later", status: "cancelled", revision: 3 },
    { id: "oracle.task-42", status: "done", revision: 4 },
  ])
  expect(
    after.tasks.find((task) => task.id === "oracle.task-42")?.sources,
  ).toEqual(before.tasks.find((task) => task.id === "oracle.task-42")?.sources)
})

test("bad batches change nothing and concurrent updates using one revision cannot both succeed", async () => {
  const running = await scenario({ plugins })
  const thread = await running.fakes.chat.makeThread("direct")
  await running.fakes.model.script([
    runs(`
      for (const id of ["a", "b"]) {
        await todosCapture({ id, title: id, description: "", project: null, priority: 0 });
      }
      try {
        await todosTriage({ changes: [
          { _tag: "Complete", id: "a", expectedRevision: 1 },
          { _tag: "Cancel", id: "b", expectedRevision: 9 }
        ] });
      } catch {}
      console.log(JSON.stringify(await todosList({ limit: 100 })));
      try {
        await todosTriage({ changes: [
          { _tag: "Complete", id: "a", expectedRevision: 1 },
          { _tag: "Cancel", id: "a", expectedRevision: 1 }
        ] });
      } catch {}
      console.log(JSON.stringify(await todosList({ limit: 100 })));
      await Promise.allSettled([
        todosComplete({ id: "a", expectedRevision: 1 }),
        todosCancel({ id: "a", expectedRevision: 1 })
      ]);
      console.log(JSON.stringify(await todosList({ limit: 100 })));
      try {
        await todosCapture({ id: "b", title: "Overwrite", description: "", project: null, priority: 3 });
      } catch {}
      try {
        await todosEdit({ id: "a", expectedRevision: 2, title: "Reopen", description: "", project: null, priority: 3 });
      } catch {}
      try {
        await todosSetStatus({ id: "a", expectedRevision: 2, status: "todo" });
      } catch {}
      console.log(JSON.stringify(await todosList({ limit: 100 })));
    `),
    { text: "Checked." },
  ])
  await says(running, thread, "triage safely")
  await running.fakes.chat.answers(thread, 1)
  const output = printed((await running.fakes.model.calls())[1])[0]
    ?.trim()
    .split("\n")
  const before = pageOf(output?.[0])
  expect(
    before.tasks.map(({ id, status, revision }) => ({
      id,
      status,
      revision,
    })),
  ).toEqual([
    { id: "a", status: "todo", revision: 1 },
    { id: "b", status: "todo", revision: 1 },
  ])
  expect(pageOf(output?.[1])).toEqual(before)
  const after = pageOf(output?.[2])
  expect(after.tasks.find((task) => task.id === "a")).toMatchObject({
    title: "a",
    revision: 2,
    status: expect.stringMatching(/^(done|cancelled)$/),
  })
  expect(after.tasks.find((task) => task.id === "b")).toEqual(
    before.tasks.find((task) => task.id === "b"),
  )
  expect(pageOf(output?.[3])).toEqual(after)
})
