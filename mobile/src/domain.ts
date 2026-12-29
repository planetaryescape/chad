import * as Schema from "effect/Schema"

export const Repeat = Schema.Literals(["daily", "weekly", "monthly"])
export type Repeat = typeof Repeat.Type

export const Item = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  due: Schema.NullOr(Schema.Number),
  repeat: Schema.NullOr(Repeat),
  doneAt: Schema.NullOr(Schema.Number),
  createdAt: Schema.Number,
  noteId: Schema.NullOr(Schema.String),
  /** The synced task revision this copy came from; absent until it syncs. */
  revision: Schema.optionalKey(Schema.Number),
})
export type Item = typeof Item.Type

export const Note = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  body: Schema.String,
  updatedAt: Schema.Number,
  lastVoiceCaptureId: Schema.optionalKey(Schema.String),
  /** The synced note revision this copy came from; absent until it syncs. */
  revision: Schema.optionalKey(Schema.Number),
})
export type Note = typeof Note.Type

export const VoiceReference = Schema.Struct({
  id: Schema.String,
  kind: Schema.Literals(["reminder", "note", "append"]),
})
export type VoiceReference = typeof VoiceReference.Type
export const VoiceReceipt = Schema.Struct({
  ...VoiceReference.fields,
  outcome: Schema.Literals(["saved", "conflict"]),
})

export const Store = Schema.Struct({
  items: Schema.Array(Item),
  notes: Schema.Array(Note),
  voiceReceipt: Schema.optionalKey(VoiceReceipt),
})
export type Store = typeof Store.Type

export const slots = [
  "next",
  "tonight",
  "tomorrow",
  "weekend",
  "whenever",
] as const
export const Slot = Schema.Literals(slots)
export type Slot = typeof Slot.Type

export const slotTitles: Record<Slot, string> = {
  next: "Soon",
  tonight: "Tonight",
  tomorrow: "Tomorrow",
  weekend: "Weekend",
  whenever: "Whenever",
}

const HOUR = 3_600_000

const atHour = (from: Date, daysAhead: number, hour: number, minute = 0) =>
  new Date(
    from.getFullYear(),
    from.getMonth(),
    from.getDate() + daysAhead,
    hour,
    minute,
  ).getTime()

export const slotTime = (slot: Slot, now: number): number | null => {
  const date = new Date(now)
  switch (slot) {
    case "next": {
      const hour = [9, 12, 15, 18, 21].find(
        (candidate) => atHour(date, 0, candidate) - now >= HOUR / 2,
      )
      return hour === undefined ? atHour(date, 1, 9) : atHour(date, 0, hour)
    }
    case "tonight":
      return atHour(date, 0, 18) > now ? atHour(date, 0, 18) : now + HOUR
    case "tomorrow":
      return atHour(date, 1, 9)
    case "weekend":
      return atHour(date, (6 - date.getDay() + 7) % 7 || 7, 9)
    case "whenever":
      return null
  }
}

const weekdays = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"]

const relative =
  /\bin (\d{1,3}) ?(m|min|mins|minutes?|h|hr|hrs|hours?|d|days?)\b/i
const day =
  /\b(today|tonight|tomorrow|tmr|(?:next )?(?:sun|mon|tue|wed|thu|fri|sat)(?:day|sday|nesday|rsday|urday)?)\b/i
const clock =
  /\b(?:at )?(?:(\d{1,2})(?::(\d{2}))? ?(am|pm)|([01]?\d|2[0-3]):([0-5]\d))\b/i
const every = /\b(?:every (day|week|month)|(daily|weekly|monthly))\b/i

const tidy = (text: string) => text.replace(/\s{2,}/g, " ").trim()

export interface Parsed {
  readonly title: string
  readonly due: number | null | undefined
  readonly repeat: Repeat | null
}

export const parseCapture = (input: string, now: number): Parsed => {
  const date = new Date(now)
  const repeatMatch = every.exec(input)
  const repeatWord = repeatMatch?.[1] ?? repeatMatch?.[2]
  const repeat: Repeat | null =
    repeatWord === undefined
      ? null
      : repeatWord.toLowerCase().startsWith("d")
        ? "daily"
        : repeatWord.toLowerCase().startsWith("w")
          ? "weekly"
          : "monthly"
  let rest = repeatMatch ? input.replace(repeatMatch[0], "") : input

  const after = relative.exec(rest)
  if (after) {
    const unit = after[2]!.toLowerCase()[0]
    const size = unit === "m" ? 60_000 : unit === "h" ? HOUR : 24 * HOUR
    return {
      title: tidy(rest.replace(after[0], "")),
      due: now + Number(after[1]) * size,
      repeat,
    }
  }

  const dayMatch = day.exec(rest)
  if (dayMatch) rest = rest.replace(dayMatch[0], "")
  const clockMatch = clock.exec(rest)
  let hour: number | undefined
  let minute = 0
  if (clockMatch) {
    const meridiem = clockMatch[3]?.toLowerCase()
    const raw = Number(clockMatch[1] ?? clockMatch[4])
    minute = Number(clockMatch[2] ?? clockMatch[5] ?? 0)
    hour =
      meridiem === undefined ? raw : (raw % 12) + (meridiem === "pm" ? 12 : 0)
    if (hour > 23 || minute > 59) hour = undefined
    else rest = rest.replace(clockMatch[0], "")
  }

  const word = dayMatch?.[1]!.toLowerCase()
  if (word === undefined && hour === undefined)
    return { title: tidy(rest), due: undefined, repeat }

  let daysAhead = 0
  if (word === "tomorrow" || word === "tmr") daysAhead = 1
  else if (word !== undefined && word !== "today" && word !== "tonight") {
    const target = weekdays.indexOf(word.replace("next ", "").slice(0, 3))
    daysAhead = (target - date.getDay() + 7) % 7 || 7
  }
  let due = atHour(
    date,
    daysAhead,
    hour ?? (word === "tonight" ? 18 : 9),
    minute,
  )
  if (due <= now) {
    due = word === undefined ? atHour(date, 1, hour ?? 9, minute) : now + HOUR
  }
  return { title: tidy(rest), due, repeat }
}

export const newId = (now: number) =>
  `${now.toString(36)}-${Math.random().toString(36).slice(2, 8)}`

export const advance = (due: number, repeat: Repeat, now: number): number => {
  const next = new Date(due)
  do {
    if (repeat === "monthly") next.setMonth(next.getMonth() + 1)
    else next.setDate(next.getDate() + (repeat === "daily" ? 1 : 7))
  } while (next.getTime() <= now)
  return next.getTime()
}

const updateItem = (
  store: Store,
  id: string,
  change: (item: Item) => Item,
): Store => ({
  ...store,
  items: store.items.map((item) => (item.id === id ? change(item) : item)),
})

export const toggleDone = (store: Store, id: string, now: number): Store => {
  const item = store.items.find((candidate) => candidate.id === id)
  if (!item) return store
  if (item.doneAt !== null)
    return updateItem(store, id, (current) => ({ ...current, doneAt: null }))
  if (item.repeat === null || item.due === null) {
    return updateItem(store, id, (current) => ({ ...current, doneAt: now }))
  }
  const rolled = updateItem(store, id, (current) => ({
    ...current,
    due: advance(item.due!, item.repeat!, now),
  }))
  const { revision: _, ...copy } = item
  return {
    ...rolled,
    items: [
      ...rolled.items,
      { ...copy, id: newId(now), repeat: null, doneAt: now },
    ],
  }
}

export const reschedule = (
  store: Store,
  id: string,
  due: number | null,
): Store => updateItem(store, id, (item) => ({ ...item, due }))

export const rename = (store: Store, id: string, title: string): Store =>
  updateItem(store, id, (item) => ({ ...item, title }))

export const update = (
  store: Store,
  id: string,
  patch: Pick<Item, "title" | "due" | "repeat">,
): Store => updateItem(store, id, (item) => ({ ...item, ...patch }))

export const add = (
  store: Store,
  id: string,
  text: string,
  slot: Slot,
  now: number,
): Store => {
  if (store.items.some((item) => item.id === id)) return store
  const parsed = parseCapture(text, now)
  if (!parsed.title) return store
  const item: Item = {
    id,
    title: parsed.title,
    due: parsed.due === undefined ? slotTime(slot, now) : parsed.due,
    repeat: parsed.repeat,
    doneAt: null,
    createdAt: now,
    noteId: null,
  }
  return { ...store, items: [...store.items, item] }
}

export const remove = (store: Store, id: string): Store => ({
  ...store,
  items: store.items.filter((item) => item.id !== id),
})

export const link = (
  store: Store,
  itemId: string,
  noteId: string | null,
): Store => updateItem(store, itemId, (item) => ({ ...item, noteId }))

export const addNote = (store: Store, id: string, now: number): Store => ({
  ...store,
  notes: [{ id, title: "", body: "", updatedAt: now }, ...store.notes],
})

export const captureNote = (
  store: Store,
  id: string,
  title: string,
  body: string,
  now: number,
): Store => {
  if (store.voiceReceipt?.id === id) return store
  if (store.notes.some((note) => note.id === id)) return store
  return {
    ...store,
    notes: [{ id, title, body, updatedAt: now }, ...store.notes],
    voiceReceipt: { id, kind: "note", outcome: "saved" },
  }
}

export const captureReminder = (
  store: Store,
  id: string,
  text: string,
  slot: Slot,
  now: number,
): Store => {
  if (store.voiceReceipt?.id === id) return store
  const next = add(store, id, text, slot, now)
  if (next === store)
    return {
      ...store,
      voiceReceipt: { id, kind: "reminder", outcome: "conflict" },
    }
  return { ...next, voiceReceipt: { id, kind: "reminder", outcome: "saved" } }
}

export const editNote = (
  store: Store,
  id: string,
  title: string,
  body: string,
  now: number,
): Store => ({
  ...store,
  notes: store.notes.map((note) =>
    note.id === id ? { ...note, title, body, updatedAt: now } : note,
  ),
})

export const appendVoiceNote = (
  store: Store,
  input: {
    readonly id: string
    readonly noteId: string
    readonly expectedTitle: string
    readonly expectedBody: string
    readonly text: string
  },
  now: number,
): { readonly store: Store; readonly conflict: boolean } => {
  if (store.voiceReceipt?.id === input.id)
    return { store, conflict: store.voiceReceipt.outcome === "conflict" }
  const note = store.notes.find((entry) => entry.id === input.noteId)
  if (
    note === undefined ||
    note.title !== input.expectedTitle ||
    note.body !== input.expectedBody
  )
    return {
      store: {
        ...store,
        voiceReceipt: { id: input.id, kind: "append", outcome: "conflict" },
      },
      conflict: true,
    }
  const separator =
    note.body.length === 0 || note.body.endsWith("\n") ? "" : "\n"
  return {
    store: {
      ...store,
      voiceReceipt: { id: input.id, kind: "append", outcome: "saved" },
      notes: store.notes.map((entry) =>
        entry.id === note.id
          ? {
              ...entry,
              body: `${entry.body}${separator}${input.text}`,
              lastVoiceCaptureId: input.id,
              updatedAt: now,
            }
          : entry,
      ),
    },
    conflict: false,
  }
}

export const removeNote = (store: Store, id: string): Store => ({
  ...store,
  items: store.items.map((item) =>
    item.noteId === id ? { ...item, noteId: null } : item,
  ),
  notes: store.notes.filter((note) => note.id !== id),
})

export const noteFromItem = (
  store: Store,
  itemId: string,
  noteId: string,
  now: number,
): Store => {
  const item = store.items.find((candidate) => candidate.id === itemId)
  if (!item || item.noteId !== null) return store
  const notes = [
    { id: noteId, title: item.title, body: "", updatedAt: now },
    ...store.notes,
  ]
  return link({ ...store, notes }, itemId, noteId)
}

export const itemFromNote = (
  store: Store,
  noteId: string,
  id: string,
  slot: Slot,
  now: number,
): Store => {
  const note = store.notes.find((candidate) => candidate.id === noteId)
  if (!note) return store
  const item: Item = {
    id,
    title: note.title || note.body.split("\n")[0] || "Untitled",
    due: slotTime(slot, now),
    repeat: null,
    doneAt: null,
    createdAt: now,
    noteId,
  }
  return { ...store, items: [...store.items, item] }
}

export const describeDue = (due: number, now: number): string => {
  const date = new Date(due)
  const today = new Date(now)
  const days = Math.round(
    (atHour(date, 0, 0) - atHour(today, 0, 0)) / (24 * HOUR),
  )
  const time = `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`
  if (days === 0) return time
  if (days === 1) return `Tomorrow ${time}`
  if (days === -1) return `Yesterday ${time}`
  const name = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][date.getDay()]
  if (days > 1 && days < 7) return `${name} ${time}`
  return `${date.getDate()}/${date.getMonth() + 1} ${time}`
}
