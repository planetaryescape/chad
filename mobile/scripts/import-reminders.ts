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

const [source, phone] = process.argv.slice(2)
if (!source)
  throw new Error(
    "Usage: bun scripts/import-reminders.ts <reminders-export.json> [device-id]",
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

const bundle = "dev.planetaryescape.chad"
const destination = "Library/Application Support/store.json"
const json = JSON.stringify({ items, notes })

async function toSimulator() {
  const container = (
    await $`xcrun simctl get_app_container ${await simulator()} ${bundle} data`.text()
  ).trim()
  const target = `${container}/${destination}`
  if (await Bun.file(target).exists())
    throw new Error(
      `${target} already exists. Delete the app first to re-import.`,
    )
  await Bun.write(target, json)
}

// Refuses to touch a phone that already has data. A failed listing throws, so it never writes blind.
async function toPhone(device: string) {
  const scratch = (await $`mktemp -d`.text()).trim()
  try {
    const listing = `${scratch}/files.json`
    await $`xcrun devicectl device info files --device ${device} --domain-type appDataContainer --domain-identifier ${bundle} --json-output ${listing} --quiet`.quiet()
    if ((await Bun.file(listing).text()).includes("store.json"))
      throw new Error("The phone already has data. Nothing was written.")
    await Bun.write(`${scratch}/store.json`, json)
    await $`xcrun devicectl device copy to --device ${device} --domain-type appDataContainer --domain-identifier ${bundle} --source ${scratch}/store.json --destination ${destination}`.quiet()
  } finally {
    await $`rm -rf ${scratch}`
  }
}

await (phone ? toPhone(phone) : toSimulator())
console.log(`Imported ${items.length} reminders and ${notes.length} notes`)
