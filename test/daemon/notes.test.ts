import { Schema } from "effect"
import { ChatThread } from "effect/chat"
import { expect, test } from "vitest"
import todos from "../../dist/plugins/todos/index.js"
import { Note, Page } from "../../dist/plugins/todos/Note.js"
import { scenario } from "../support/driver.ts"
import { printed, runs } from "../support/model.ts"
import { rows, says } from "../support/owner.ts"

const plugins = [{ name: "todos", plugin: todos }]
const pageOf = (text: string | undefined) =>
  Schema.decodeUnknownSync(Schema.fromJsonString(Page))(text)
const noteOf = (text: string | undefined) =>
  Schema.decodeUnknownSync(Schema.fromJsonString(Note))(text)

test("notes persist independently of todos and support search, pagination, editing and archive across restart", async () => {
  const running = await scenario({ plugins })
  const thread = await running.fakes.chat.makeThread("direct")
  await running.fakes.model.script([
    runs(`
      await todosCapture({ id: "A", title: "Task", description: "Unchanged", project: null, priority: 1 });
      for (const id of ["a", "A", "z"]) {
        await notesCapture({ id, title: id, body: "# Durable reference\\n" + "x".repeat(300), project: "chad" });
      }
      await notesEdit({ id: "A", expectedRevision: 1, title: "Architecture", body: "**SQLite** notes", project: "chad" });
      console.log(JSON.stringify(await notesList({ limit: 1 })));
      console.log(JSON.stringify(await notesList({ after: "A", limit: 1 })));
      console.log(JSON.stringify(await notesList({ after: "a", limit: 1 })));
      console.log(JSON.stringify(await notesList({ query: "sqlite", project: "chad", limit: 100 })));
      console.log(JSON.stringify(await notesList({ query: "ARCHITECTURE", limit: 100 })));
      await notesArchive({ id: "A", expectedRevision: 2 });
      console.log(JSON.stringify(await notesList({ limit: 100 })));
      console.log(JSON.stringify(await notesGet({ id: "A" })));
      console.log(JSON.stringify(await todosList({ limit: 100 })));
    `),
    { text: "Saved." },
  ])
  await says(running, thread, "save notes")
  await running.fakes.chat.answers(thread, 1)
  const output = printed((await running.fakes.model.calls())[1])[0]
    ?.trim()
    .split("\n")
  expect(pageOf(output?.[0])).toMatchObject({ notes: [{ id: "A" }], next: "A" })
  expect(pageOf(output?.[1])).toMatchObject({ notes: [{ id: "a" }], next: "a" })
  expect(pageOf(output?.[2])).toMatchObject({
    notes: [{ id: "z" }],
    next: null,
  })
  expect(pageOf(output?.[1]).notes[0]?.excerpt).toHaveLength(240)
  expect(pageOf(output?.[1]).notes[0]).not.toHaveProperty("body")
  expect(pageOf(output?.[3]).notes.map((note) => note.id)).toEqual(["A"])
  expect(pageOf(output?.[4]).notes.map((note) => note.id)).toEqual(["A"])
  expect(pageOf(output?.[5]).notes.map((note) => note.id)).toEqual(["a", "z"])
  const archived = noteOf(output?.[6])
  expect(archived).toMatchObject({
    id: "A",
    state: "archived",
    revision: 3,
    body: "**SQLite** notes",
  })
  expect(output?.[7]).toContain('"description":"Unchanged"')
  expect(rows(running, "SELECT origin FROM turns")).toEqual([
    { origin: "message" },
  ])
  expect(await running.stop()).toBe(0)

  const restarted = await scenario({ directory: running.directory, plugins })
  let other = await restarted.fakes.chat.makeThread("direct")
  while (ChatThread.toString(other) === ChatThread.toString(thread)) {
    other = await restarted.fakes.chat.makeThread("direct")
  }
  await restarted.fakes.model.script([
    runs(`
      console.log(JSON.stringify(await notesGet({ id: "A" })));
      console.log(JSON.stringify(await notesList({ state: "archived", limit: 100 })));
      await notesRestore({ id: "A", expectedRevision: 3 });
      console.log(JSON.stringify(await notesList({ state: "all", limit: 100 })));
    `),
    { text: "Restored." },
  ])
  await says(restarted, other, "restore the saved note")
  await restarted.fakes.chat.answers(other, 1)
  const after = printed((await restarted.fakes.model.calls())[1])[0]
    ?.trim()
    .split("\n")
  expect(noteOf(after?.[0])).toEqual(archived)
  expect(pageOf(after?.[1]).notes.map((note) => note.id)).toEqual(["A"])
  expect(pageOf(after?.[2]).notes).toHaveLength(3)
  expect(pageOf(after?.[2]).notes[0]).toMatchObject({
    id: "A",
    state: "active",
    revision: 4,
  })
})

test("duplicate captures and stale or concurrent note edits never overwrite newer content", async () => {
  const running = await scenario({ plugins })
  const thread = await running.fakes.chat.makeThread("direct")
  await running.fakes.model.script([
    runs(`
      const input = { id: "note", title: "Original", body: "Keep this", project: null };
      await notesCapture(input);
      const rejected = [];
      for (const action of [
        () => notesCapture({ ...input, body: "Overwrite" }),
        () => notesEdit({ ...input, body: "Stale", expectedRevision: 9 }),
        () => notesRestore({ id: "note", expectedRevision: 1 }),
        () => notesGet({ id: "missing" }),
        () => notesCapture({ ...input, id: "bad", body: "x".repeat(16001) })
      ]) {
        try { await action(); rejected.push(false); } catch { rejected.push(true); }
      }
      console.log(JSON.stringify(rejected));
      console.log(JSON.stringify(await notesGet({ id: "note" })));
      const outcomes = await Promise.allSettled([
        notesEdit({ ...input, body: "First", expectedRevision: 1 }),
        notesEdit({ ...input, body: "Second", expectedRevision: 1 })
      ]);
      console.log(JSON.stringify(outcomes.map((entry) => entry.status)));
      console.log(JSON.stringify(await notesGet({ id: "note" })));
      await notesArchive({ id: "note", expectedRevision: 2 });
      try { await notesArchive({ id: "note", expectedRevision: 3 }); } catch {}
      console.log(JSON.stringify(await notesGet({ id: "note" })));
    `),
    { text: "Checked." },
  ])
  await says(running, thread, "check note safety")
  await running.fakes.chat.answers(thread, 1)
  const output = printed((await running.fakes.model.calls())[1])[0]
    ?.trim()
    .split("\n")
  expect(output?.[0]).toBe("[true,true,true,true,true]")
  expect(noteOf(output?.[1])).toMatchObject({ body: "Keep this", revision: 1 })
  expect(JSON.parse(output?.[2] ?? "")).toEqual(
    expect.arrayContaining(["fulfilled", "rejected"]),
  )
  expect(noteOf(output?.[3])).toMatchObject({
    revision: 2,
    body: expect.stringMatching(/^(First|Second)$/),
  })
  expect(noteOf(output?.[4])).toMatchObject({
    revision: 3,
    state: "archived",
    body: noteOf(output?.[3]).body,
  })
})
