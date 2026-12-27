import { expect, test } from "bun:test"
import {
  add,
  appendVoiceNote,
  captureNote,
  captureReminder,
  editNote,
  itemFromNote,
  noteFromItem,
  parseCapture,
  remove,
  removeNote,
  type Store,
  toggleDone,
} from "./domain"

const now = new Date(2026, 11, 28, 10, 0).getTime()

test("capture reads the time out of the title", () => {
  expect(parseCapture("call mom fri 6pm", now)).toEqual({
    title: "call mom",
    due: new Date(2027, 0, 1, 18, 0).getTime(),
    repeat: null,
  })
  expect(parseCapture("stretch in 2h", now).due).toBe(now + 7_200_000)
  expect(parseCapture("team note every week thu 18:00", now)).toEqual({
    title: "team note",
    due: new Date(2026, 11, 31, 18, 0).getTime(),
    repeat: "weekly",
  })
  expect(parseCapture("buy 2 bins", now).due).toBeUndefined()
})

test("replaying a note capture never overwrites edits", () => {
  const initial = captureNote(
    { items: [], notes: [] },
    "voice-note",
    "",
    "first",
    now,
  )
  const edited: Store = {
    ...initial,
    notes: [
      {
        id: "voice-note",
        title: "Edited",
        body: "New content",
        updatedAt: now + 1,
      },
    ],
  }
  const replay = captureNote(edited, "voice-note", "", "first", now + 2)
  expect(replay).toBe(edited)
  expect(replay.notes[0]?.body).toBe("New content")
  const deleted = removeNote(replay, "voice-note")
  expect(captureNote(deleted, "voice-note", "", "first", now)).toBe(deleted)
})

test("voice append is revision-safe and replays without losing later edits", () => {
  const initial = captureNote(
    { items: [], notes: [] },
    "note",
    "Title",
    "Before",
    now,
  )
  const input = {
    id: "voice-op",
    noteId: "note",
    expectedTitle: "Title",
    expectedBody: "Before",
    text: "Added",
  }
  const appended = appendVoiceNote(initial, input, now + 1)
  expect(appended.conflict).toBe(false)
  expect(appended.store.notes[0]?.body).toBe("Before\nAdded")
  const edited = editNote(
    appended.store,
    "note",
    "Title",
    "Changed later",
    now + 2,
  )
  const replay = appendVoiceNote(edited, input, now + 3)
  expect(replay.conflict).toBe(false)
  expect(replay.store).toBe(edited)
  expect(replay.store.notes[0]?.body).toBe("Changed later")
  const deleted = removeNote(edited, "note")
  expect(appendVoiceNote(deleted, input, now).store).toBe(deleted)
  expect(
    appendVoiceNote(
      editNote(initial, "note", "Title", "Someone else", now),
      input,
      now,
    ).conflict,
  ).toBe(true)
  expect(appendVoiceNote({ ...initial, notes: [] }, input, now).conflict).toBe(
    true,
  )
  const conflict = appendVoiceNote({ ...initial, notes: [] }, input, now)
  expect(conflict.store.voiceReceipt).toEqual({
    id: "voice-op",
    kind: "append",
    outcome: "conflict",
  })
  expect(appendVoiceNote(conflict.store, input, now).store).toBe(conflict.store)
})

test("deleted voice reminder remains deleted on lost-ack replay", () => {
  const saved = captureReminder(
    { items: [], notes: [] },
    "voice",
    "Call",
    "next",
    now,
  )
  const deleted = remove(saved, "voice")
  expect(captureReminder(deleted, "voice", "Call", "next", now)).toBe(deleted)
  const conflict = captureReminder(
    { items: [], notes: [] },
    "empty",
    "tomorrow",
    "next",
    now,
  )
  expect(conflict.voiceReceipt).toEqual({
    id: "empty",
    kind: "reminder",
    outcome: "conflict",
  })
  expect(captureReminder(conflict, "empty", "tomorrow", "next", now)).toBe(
    conflict,
  )
})

test("replaying a capture with the same id keeps the first reminder", () => {
  const first = add(
    { items: [], notes: [] },
    "capture-1",
    "call mom",
    "next",
    now,
  )
  const replay = add(
    first,
    "capture-1",
    "call mom tomorrow",
    "next",
    now + 1000,
  )
  expect(replay).toBe(first)
  expect(replay.items).toHaveLength(1)
  expect(replay.items[0]?.title).toBe("call mom")
})

test("repeats roll forward, and notes and reminders link both ways", () => {
  const store: Store = {
    items: [
      {
        id: "a",
        title: "rent",
        due: now,
        repeat: "monthly",
        doneAt: null,
        createdAt: now,
        noteId: null,
      },
    ],
    notes: [],
  }
  const rolled = toggleDone(store, "a", now)
  expect(rolled.items.map((item) => item.doneAt === null)).toEqual([
    true,
    false,
  ])
  const again = itemFromNote(
    noteFromItem(rolled, "a", "n", now),
    "n",
    "b",
    "whenever",
    now,
  )
  expect(
    again.items.filter((item) => item.noteId === "n").map((item) => item.title),
  ).toEqual(["rent", "rent"])
})
