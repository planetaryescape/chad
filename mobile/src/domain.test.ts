import { expect, test } from "bun:test"
import {
  add,
  itemFromNote,
  noteFromItem,
  parseCapture,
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
