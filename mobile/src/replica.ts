import { Client } from "@yielded/sync/client"
import * as Schema from "effect/Schema"
import {
  type Note,
  NoteChange,
  Notes,
  type Task,
  TaskChange,
  Tasks,
} from "./contract"
import type * as Domain from "./domain"

// The phone's lists are the synced tasks and notes. store.json is written from
// them after every change, keeping the fields only the phone has: reminder to
// note links, the last voice capture on a note, and the voice receipt. Each
// written item keeps the revision it came from, so a local change made against
// an older copy is sent with that revision and the server rejects it instead
// of the phone overwriting a newer web edit.

const closed = (task: Task) =>
  task.status === "done" || task.status === "cancelled"

/** One change, by the same rules as the server's applyChanges; it decides. */
export const changeTask = (
  task: Task,
  change: TaskChange,
  now: number,
): Task => {
  if (task.revision !== change.expectedRevision) return task
  if (closed(task) !== (change._tag === "Reopen")) return task
  const base = { ...task, revision: task.revision + 1, updatedAt: now }
  switch (change._tag) {
    case "Edit":
      return {
        ...base,
        title: change.title,
        description: change.description,
        project: change.project,
        priority: change.priority,
        due: change.due === undefined ? task.due : change.due,
        repeat: change.repeat === undefined ? task.repeat : change.repeat,
      }
    case "SetStatus":
      return { ...base, status: change.status }
    case "Complete":
      return { ...base, status: "done" as const }
    case "Cancel":
      return { ...base, status: "cancelled" as const }
    case "Reopen":
      return { ...base, status: "todo" as const }
  }
}

export const changeNote = (
  note: Note,
  change: NoteChange,
  now: number,
): Note => {
  if (note.revision !== change.expectedRevision) return note
  const state = change._tag === "Archive" ? "archived" : "active"
  if (change._tag !== "Edit" && note.state === state) return note
  return {
    ...note,
    ...(change._tag === "Edit"
      ? { title: change.title, body: change.body, project: change.project }
      : { state }),
    revision: note.revision + 1,
    updatedAt: now,
  }
}

const upsert = <A extends { readonly id: string }>(
  rows: ReadonlyArray<A>,
  row: A,
) =>
  rows.some((entry) => entry.id === row.id)
    ? rows.map((entry) => (entry.id === row.id ? row : entry))
    : [...rows, row]

export const TasksClient = Client.definition(Tasks, {
  applyEvent: (snapshot, event) => ({
    tasks:
      event._tag === "Put"
        ? upsert(snapshot.tasks, event.task)
        : snapshot.tasks.filter(({ id }) => id !== event.id),
  }),
  optimistic: {
    capture: (snapshot, payload) => {
      if (snapshot.tasks.some(({ id }) => id === payload.id)) return snapshot
      const now = Date.now()
      const { due, repeat, sources, ...content } = payload
      const task: Task = {
        ...content,
        due: due ?? null,
        repeat: repeat ?? null,
        sources: sources ?? [],
        status: "todo",
        revision: 1,
        createdAt: now,
        updatedAt: now,
      }
      return { tasks: [...snapshot.tasks, task] }
    },
    change: (snapshot, change) => ({
      tasks: snapshot.tasks.map((task) =>
        task.id === change.id ? changeTask(task, change, Date.now()) : task,
      ),
    }),
  },
})

export const NotesClient = Client.definition(Notes, {
  applyEvent: (snapshot, event) => ({
    notes:
      event._tag === "Put"
        ? upsert(snapshot.notes, event.note)
        : snapshot.notes.filter(({ id }) => id !== event.id),
  }),
  optimistic: {
    capture: (snapshot, payload) => {
      if (snapshot.notes.some(({ id }) => id === payload.id)) return snapshot
      const now = Date.now()
      const note: Note = {
        ...payload,
        state: "active",
        revision: 1,
        createdAt: now,
        updatedAt: now,
      }
      return { notes: [...snapshot.notes, note] }
    },
    change: (snapshot, change) => ({
      notes: snapshot.notes.map((note) =>
        note.id === change.id ? changeNote(note, change, Date.now()) : note,
      ),
    }),
  },
})

/** Writes the synced lists into the phone's store, keeping phone-only fields. */
export const project = (
  tasks: ReadonlyArray<Task>,
  notes: ReadonlyArray<Note>,
  previous: Domain.Store,
): Domain.Store => {
  const items = new Map(previous.items.map((item) => [item.id, item]))
  const kept = new Map(previous.notes.map((note) => [note.id, note]))
  // Entries without a revision have not reached the cloud yet; keep them.
  const unsent = <
    A extends { readonly id: string; readonly revision?: number },
  >(
    rows: ReadonlyArray<A>,
    source: ReadonlyArray<{ readonly id: string }>,
  ) => {
    const synced = new Set(source.map(({ id }) => id))
    return rows.filter(
      (row) => row.revision === undefined && !synced.has(row.id),
    )
  }
  return {
    ...previous,
    items: [
      ...tasks
        .filter((task) => task.status !== "cancelled")
        .map((task): Domain.Item => ({
          id: task.id,
          title: task.title,
          due: task.due,
          repeat: task.repeat,
          doneAt: task.status === "done" ? task.updatedAt : null,
          createdAt: task.createdAt,
          noteId: items.get(task.id)?.noteId ?? null,
          revision: task.revision,
        })),
      ...unsent(previous.items, tasks),
    ],
    notes: [
      ...notes
        .filter((note) => note.state === "active")
        .map((note): Domain.Note => {
          const voice = kept.get(note.id)?.lastVoiceCaptureId
          return {
            id: note.id,
            title: note.title,
            body: note.body,
            updatedAt: note.updatedAt,
            revision: note.revision,
            ...(voice === undefined ? {} : { lastVoiceCaptureId: voice }),
          }
        }),
      ...unsent(previous.notes, notes),
    ],
  }
}

export const Command = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("tasks"),
    action: Schema.Literal("capture"),
    payload: Tasks.actions.capture.payload,
  }),
  Schema.Struct({
    kind: Schema.Literal("tasks"),
    action: Schema.Literal("change"),
    payload: TaskChange,
  }),
  Schema.Struct({
    kind: Schema.Literal("notes"),
    action: Schema.Literal("capture"),
    payload: Notes.actions.capture.payload,
  }),
  Schema.Struct({
    kind: Schema.Literal("notes"),
    action: Schema.Literal("change"),
    payload: NoteChange,
  }),
])
export type Command = typeof Command.Type

const taskTitle = (title: string) =>
  title.trim().slice(0, 300).trim() || "Untitled"
const noteTitle = (note: Domain.Note) =>
  (note.title.trim() || note.body.trim().split("\n")[0]?.trim() || "")
    .slice(0, 300)
    .trim() || "Untitled note"
const noteBodyLimit = 16_000

export interface Plan {
  readonly commands: ReadonlyArray<Command>
  /** Notes too long to sync; the change is refused so nothing is lost. */
  readonly tooLong: ReadonlyArray<string>
}

/**
 * The commands that carry the phone's local changes to the cloud: `next` is
 * the store after a screen action, or store.json after Swift changed it.
 * Removals count only when `before` is given, since store.json never lists
 * what the phone has not written yet.
 */
export const plan = (
  tasks: ReadonlyArray<Task>,
  notes: ReadonlyArray<Note>,
  next: Domain.Store,
  before?: Domain.Store,
): Plan => {
  const commands: Command[] = []
  const tooLong: string[] = []
  const byTask = new Map(tasks.map((task) => [task.id, task]))
  const byNote = new Map(notes.map((note) => [note.id, note]))
  for (const item of next.items) {
    const task = byTask.get(item.id)
    if (task === undefined) {
      // A revision proves this existed in the cloud. Absence is not a new
      // capture: keep its displaced contents in recovery, never resurrect it.
      if (item.revision !== undefined) continue
      commands.push({
        kind: "tasks",
        action: "capture",
        payload: {
          id: item.id,
          title: taskTitle(item.title),
          // The cloud title stops at 300 characters; the description keeps
          // the whole text.
          description: item.title.trim().length > 300 ? item.title.trim() : "",
          project: null,
          priority: 0,
          due: item.due,
          repeat: item.repeat,
        },
      })
      if (item.doneAt !== null)
        commands.push({
          kind: "tasks",
          action: "change",
          payload: { _tag: "Complete", id: item.id, expectedRevision: 1 },
        })
      continue
    }
    // A copy older than the cloud's is stale, not a change.
    if (item.revision === undefined || item.revision !== task.revision) continue
    let revision = task.revision
    let isClosed = closed(task)
    const change = (payload: TaskChange) => {
      commands.push({ kind: "tasks", action: "change", payload })
      revision += 1
    }
    const title = taskTitle(item.title)
    if (
      title !== task.title ||
      item.due !== task.due ||
      item.repeat !== task.repeat
    ) {
      // The server edits only open tasks.
      if (isClosed) {
        change({ _tag: "Reopen", id: task.id, expectedRevision: revision })
        isClosed = false
      }
      change({
        _tag: "Edit",
        id: task.id,
        expectedRevision: revision,
        title,
        description: task.description,
        project: task.project,
        priority: task.priority,
        due: item.due,
        repeat: item.repeat,
      })
    }
    if ((item.doneAt !== null) !== isClosed)
      change({
        _tag: item.doneAt === null ? "Reopen" : "Complete",
        id: task.id,
        expectedRevision: revision,
      })
  }
  for (const note of next.notes) {
    const synced = byNote.get(note.id)
    if (note.body.length > noteBodyLimit) {
      if (synced === undefined || synced.body !== note.body)
        tooLong.push(note.id)
      continue
    }
    if (synced === undefined) {
      if (note.revision !== undefined) continue
      // An empty new note waits until it has something to sync.
      if (note.title.trim() === "" && note.body.trim() === "") continue
      commands.push({
        kind: "notes",
        action: "capture",
        payload: {
          id: note.id,
          title: noteTitle(note),
          body: note.body,
          project: null,
        },
      })
      continue
    }
    if (note.revision === undefined || note.revision !== synced.revision)
      continue
    const title = noteTitle(note)
    if (title !== synced.title || note.body !== synced.body)
      commands.push({
        kind: "notes",
        action: "change",
        payload: {
          _tag: "Edit",
          id: synced.id,
          expectedRevision: synced.revision,
          title,
          body: note.body,
          project: synced.project,
        },
      })
  }
  if (before !== undefined) {
    const items = new Set(next.items.map(({ id }) => id))
    for (const item of before.items) {
      const task = byTask.get(item.id)
      if (
        items.has(item.id) ||
        task === undefined ||
        item.revision !== task.revision ||
        task.status === "cancelled"
      )
        continue
      // Deleting on the phone cancels on the web; a done task reopens first.
      const done = task.status === "done"
      if (done)
        commands.push({
          kind: "tasks",
          action: "change",
          payload: {
            _tag: "Reopen",
            id: task.id,
            expectedRevision: task.revision,
          },
        })
      commands.push({
        kind: "tasks",
        action: "change",
        payload: {
          _tag: "Cancel",
          id: task.id,
          expectedRevision: task.revision + (done ? 1 : 0),
        },
      })
    }
    const kept = new Set(next.notes.map(({ id }) => id))
    for (const note of before.notes) {
      const synced = byNote.get(note.id)
      if (
        kept.has(note.id) ||
        synced === undefined ||
        note.revision !== synced.revision ||
        synced.state !== "active"
      )
        continue
      commands.push({
        kind: "notes",
        action: "change",
        payload: {
          _tag: "Archive",
          id: synced.id,
          expectedRevision: synced.revision,
        },
      })
    }
  }
  return { commands, tooLong }
}
