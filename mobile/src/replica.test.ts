import { expect, test } from "bun:test"
import type { Note, Task } from "./contract"
import { remove, type Store, toggleDone } from "./domain"
import { plan, project } from "./replica"

const now = new Date(2026, 11, 28, 10, 0).getTime()
const task = (id: string, patch: Partial<Task> = {}): Task => ({
  id,
  title: id,
  description: "kept from the web",
  project: "home",
  priority: 2,
  due: null,
  repeat: null,
  status: "todo",
  revision: 3,
  createdAt: 1,
  updatedAt: 2,
  sources: [],
  ...patch,
})
const note = (id: string, patch: Partial<Note> = {}): Note => ({
  id,
  title: id,
  project: null,
  state: "active",
  revision: 4,
  createdAt: 1,
  updatedAt: 2,
  body: "",
  ...patch,
})
const tags = (
  store: Store,
  tasks: Task[],
  notes: Note[] = [],
  before?: Store,
) =>
  plan(tasks, notes, store, before).commands.map((command) =>
    command.action === "capture"
      ? `${command.kind} capture ${command.payload.id}`
      : `${command.payload._tag} ${command.payload.id}@${command.payload.expectedRevision}`,
  )

test("a stale phone copy never overwrites a newer web edit", () => {
  const tasks = [task("t", { title: "Renamed on web", revision: 4 })]
  const notes = [note("n", { body: "Edited on web", revision: 5 })]
  const stale: Store = {
    items: [
      {
        id: "t",
        title: "t",
        due: null,
        repeat: null,
        doneAt: now,
        createdAt: 1,
        noteId: "n",
        revision: 3,
      },
    ],
    notes: [
      {
        id: "n",
        title: "n",
        body: "",
        updatedAt: 2,
        revision: 4,
        lastVoiceCaptureId: "v",
      },
    ],
  }
  expect(tags(stale, tasks, notes)).toEqual([])
  // Writing it back takes the web's values and keeps the phone-only fields.
  const written = project(tasks, notes, stale)
  expect(written.items).toEqual([
    {
      id: "t",
      title: "Renamed on web",
      due: null,
      repeat: null,
      doneAt: null,
      createdAt: 1,
      noteId: "n",
      revision: 4,
    },
  ])
  expect(written.notes[0]).toMatchObject({
    body: "Edited on web",
    lastVoiceCaptureId: "v",
    revision: 5,
  })
})

test("missing cloud records are not resurrected and colliding unrevisioned copies do not overwrite them", () => {
  const local = project([task("t")], [note("n")], { items: [], notes: [] })
  expect(plan([], [], local).commands).toEqual([])
  const collision: Store = {
    items: local.items.map(({ revision: _revision, ...item }) => ({
      ...item,
      title: "Unique phone task",
    })),
    notes: local.notes.map(({ revision: _revision, ...entry }) => ({
      ...entry,
      body: "Unique phone note",
    })),
  }
  expect(plan([task("t")], [note("n")], collision).commands).toEqual([])
  expect(
    plan(
      [task("t", { revision: 5 })],
      [note("n", { revision: 6 })],
      { items: [], notes: [] },
      local,
    ).commands,
  ).toEqual([])
})

test("phone edits become the server's own changes, in an order it accepts", () => {
  const due = new Date(2026, 11, 28, 9, 0).getTime()
  const tasks = [
    task("repeat", { due, repeat: "daily" }),
    task("done", { status: "done", revision: 6 }),
  ]
  const store = project(tasks, [], { items: [], notes: [] })
  // Completing a repeat rolls it forward and keeps a done copy.
  const rolled = toggleDone(store, "repeat", now)
  const copy = rolled.items.find(
    (item) => item.id !== "repeat" && item.id !== "done",
  )
  expect(copy?.revision).toBeUndefined()
  expect(tags(rolled, tasks, [], store)).toEqual([
    "Edit repeat@3",
    `tasks capture ${copy?.id}`,
    `Complete ${copy?.id}@1`,
  ])
  // Deleting a done reminder reopens it, then cancels it on the web.
  expect(tags(remove(store, "done"), tasks, [], store)).toEqual([
    "Reopen done@6",
    "Cancel done@7",
  ])
  const edit = plan(tasks, [], rolled, store).commands[0]
  expect(edit?.payload).toMatchObject({
    description: "kept from the web",
    project: "home",
    priority: 2,
  })
})

test("unsent phone entries stay on the phone until they sync", () => {
  const before: Store = {
    items: [
      {
        id: "old-phone",
        title: "From before sync",
        due: null,
        repeat: null,
        doneAt: null,
        createdAt: 1,
        noteId: null,
      },
    ],
    notes: [{ id: "draft", title: "", body: "", updatedAt: 1 }],
  }
  expect(tags(before, [])).toEqual(["tasks capture old-phone"])
  // A title past the cloud's 300 characters keeps its whole text.
  const long = `${"a".repeat(299)} tail`
  const [capture] = plan([], [], {
    ...before,
    items: [{ ...before.items[0]!, title: long }],
  }).commands
  expect(capture?.payload).toMatchObject({
    title: long.slice(0, 300).trim(),
    description: long,
  })
  const written = project([], [], before)
  expect(written.items.map(({ id }) => id)).toEqual(["old-phone"])
  expect(written.notes.map(({ id }) => id)).toEqual(["draft"])
  // Tasks and notes are separate sources, so their IDs may overlap.
  const overlapping = project([task("draft")], [note("old-phone")], before)
  expect(overlapping.items.map(({ id }) => id)).toEqual(["draft", "old-phone"])
  expect(overlapping.notes.map(({ id }) => id)).toEqual(["old-phone", "draft"])
  // An entry that did sync and is gone from the web is gone from the phone.
  const synced = { ...before, items: [{ ...before.items[0]!, revision: 1 }] }
  expect(project([], [], synced).items).toEqual([])
})
