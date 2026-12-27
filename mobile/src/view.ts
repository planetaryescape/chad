import { describeDue, type Item, type Store } from "./domain"

export interface Reminder {
  readonly id: string
  readonly title: string
  readonly detail: string
  readonly late: boolean
  readonly done: boolean
  readonly due?: number
  readonly repeat?: string
  readonly noteId?: string
  readonly today?: string
  readonly day?: string
  readonly month?: string
}

export interface NoteRow {
  readonly id: string
  readonly title: string
  readonly body: string
  readonly section: string
  readonly date: string
}

const DAY = 86_400_000
const weekdays = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
]
const months = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
]

const startOfDay = (time: number) => new Date(time).setHours(0, 0, 0, 0)
const daysAgo = (time: number, now: number) =>
  Math.round((startOfDay(now) - startOfDay(time)) / DAY)

const dayName = (time: number, now: number) => {
  const ago = daysAgo(time, now)
  if (ago === 0) return "Today"
  if (ago === -1) return "Tomorrow"
  const date = new Date(time)
  return `${weekdays[date.getDay()]}, ${date.getDate()} ${months[date.getMonth()]}`
}

const todaySection = (due: number, now: number) => {
  if (due < now) return "Overdue"
  if (daysAgo(due, now) !== 0) return undefined
  const hour = new Date(due).getHours()
  if (hour < 12) return "Morning"
  return hour < 18 ? "Afternoon" : "Tonight"
}

const toReminder = (item: Item, now: number): Reminder => {
  const open = item.doneAt === null
  const today =
    open && item.due !== null ? todaySection(item.due, now) : undefined
  return {
    id: item.id,
    title: item.title,
    detail: item.due === null ? "" : describeDue(item.due, now),
    late: open && item.due !== null && item.due < now,
    done: !open,
    ...(item.due !== null && {
      due: item.due,
      day: item.due < now ? "Overdue" : dayName(item.due, now),
    }),
    ...(item.repeat !== null && { repeat: item.repeat }),
    ...(item.noteId !== null && { noteId: item.noteId }),
    ...(today !== undefined && { today }),
    ...(item.doneAt !== null && {
      month: `${months[new Date(item.doneAt).getMonth()]} ${new Date(item.doneAt).getFullYear()}`,
    }),
  }
}

export const openReminders = (
  store: Store,
  now: number,
): ReadonlyArray<Reminder> =>
  store.items
    .filter((item) => item.doneAt === null)
    .sort(
      (a, b) =>
        (a.due ?? Number.MAX_SAFE_INTEGER) -
          (b.due ?? Number.MAX_SAFE_INTEGER) || a.createdAt - b.createdAt,
    )
    .map((item) => toReminder(item, now))

export const completedReminders = (
  store: Store,
  now: number,
): ReadonlyArray<Reminder> =>
  store.items
    .filter((item) => item.doneAt !== null)
    .sort((a, b) => b.doneAt! - a.doneAt!)
    .map((item) => toReminder(item, now))

const noteSection = (time: number, now: number) => {
  const ago = daysAgo(time, now)
  if (ago <= 0) return "Today"
  if (ago === 1) return "Yesterday"
  if (ago <= 7) return "Previous 7 Days"
  if (ago <= 30) return "Previous 30 Days"
  const date = new Date(time)
  return date.getFullYear() === new Date(now).getFullYear()
    ? months[date.getMonth()]!
    : String(date.getFullYear())
}

const noteDate = (time: number, now: number) => {
  const date = new Date(time)
  const ago = daysAgo(time, now)
  if (ago <= 0)
    return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`
  if (ago === 1) return "Yesterday"
  if (ago < 7) return weekdays[date.getDay()]!
  return `${date.getDate()}/${date.getMonth() + 1}/${date.getFullYear()}`
}

export const noteRows = (store: Store, now: number): ReadonlyArray<NoteRow> =>
  [...store.notes]
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .map((note) => ({
      id: note.id,
      title: note.title,
      body: note.body,
      section: noteSection(note.updatedAt, now),
      date: noteDate(note.updatedAt, now),
    }))
