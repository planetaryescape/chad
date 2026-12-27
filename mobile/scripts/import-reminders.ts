import { $ } from "bun"
import { simulator } from "./simulator"
import * as Schema from "effect/Schema"

const Flag = Schema.Number
const Exported = Schema.Struct({
  id: Schema.Number,
  title: Schema.NullOr(Schema.String),
  notes: Schema.NullOr(Schema.String),
  due: Schema.NullOr(Schema.String),
  allDay: Schema.NullOr(Flag),
  created: Schema.String,
  completed: Flag,
  completedAt: Schema.NullOr(Schema.String),
  deleted: Flag,
  recurrence: Schema.NullOr(Schema.String),
})

const [source] = process.argv.slice(2)
if (!source)
  throw new Error(
    "Usage: bun scripts/import-reminders.ts <reminders-export.json>",
  )

const millis = (value: string | null) =>
  value === null ? null : Date.parse(`${value.replace(" ", "T")}Z`)
const repeats: Record<string, string> = {
  "0/1": "daily",
  "1/1": "weekly",
  "2/1": "monthly",
}

const exported = Schema.decodeUnknownSync(Schema.Array(Exported))(
  await Bun.file(source).json(),
)
const live = exported.flatMap((r) =>
  !r.deleted && r.title?.trim() ? [{ ...r, title: r.title.trim() }] : [],
)
const items = live.map((r) => ({
  id: `apple-${r.id}`,
  title: r.title,
  due:
    r.due !== null && r.allDay
      ? new Date(`${r.due.slice(0, 10)}T09:00:00`).getTime()
      : millis(r.due),
  repeat: repeats[r.recurrence ?? ""] ?? null,
  doneAt: r.completed ? (millis(r.completedAt) ?? millis(r.created)) : null,
  createdAt: millis(r.created),
  noteId: r.notes?.trim() ? `apple-note-${r.id}` : null,
}))
const notes = live.flatMap((r) =>
  r.notes?.trim()
    ? [
        {
          id: `apple-note-${r.id}`,
          title: r.title,
          body: r.notes,
          updatedAt: millis(r.created),
        },
      ]
    : [],
)

const container = (
  await $`xcrun simctl get_app_container ${await simulator()} dev.planetaryescape.chad data`.text()
).trim()
const target = `${container}/Library/Application Support/store.json`
if (await Bun.file(target).exists())
  throw new Error(
    `${target} already exists. Delete the app first to re-import.`,
  )
await Bun.write(target, JSON.stringify({ items, notes }))
console.log(`Imported ${items.length} reminders and ${notes.length} notes`)
