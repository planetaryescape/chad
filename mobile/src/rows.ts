import { describeDue, type Item, type Store } from "./domain"

export interface Row {
  readonly id: string
  readonly section: string
  readonly title: string
  readonly detail: string
  readonly done: boolean
  readonly late: boolean
  readonly linked: boolean
}

const DONE_LIMIT = 100

const toRow = (item: Item, section: string, now: number): Row => ({
  id: item.id,
  section,
  title: item.title,
  detail: [
    item.due === null ? "" : describeDue(item.due, now),
    item.repeat === null ? "" : item.repeat,
  ]
    .filter(Boolean)
    .join(" · "),
  done: item.doneAt !== null,
  late: item.doneAt === null && item.due !== null && item.due < now,
  linked: item.noteId !== null,
})

export const openRows = (store: Store, now: number): ReadonlyArray<Row> => {
  const endOfToday = new Date(now).setHours(23, 59, 59, 999)
  const section = (item: Item) => {
    if (item.due === null) return "Whenever"
    if (item.due < now) return "Late"
    return item.due <= endOfToday ? "Today" : "Coming up"
  }
  const order = ["Late", "Today", "Coming up", "Whenever"]
  return store.items
    .filter((item) => item.doneAt === null)
    .map((item) => ({ item, section: section(item) }))
    .sort(
      (a, b) =>
        order.indexOf(a.section) - order.indexOf(b.section) ||
        (a.item.due ?? 0) - (b.item.due ?? 0),
    )
    .map(({ item, section }) => toRow(item, section, now))
}

export const doneRows = (
  store: Store,
  query: string,
  now: number,
): ReadonlyArray<Row> => {
  const needle = query.trim().toLowerCase()
  return store.items
    .filter(
      (item) =>
        item.doneAt !== null && item.title.toLowerCase().includes(needle),
    )
    .sort((a, b) => b.doneAt! - a.doneAt!)
    .slice(0, DONE_LIMIT)
    .map((item) => {
      const date = new Date(item.doneAt!)
      return toRow(
        item,
        `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`,
        now,
      )
    })
}

export const noteRows = (store: Store): ReadonlyArray<Row> =>
  [...store.notes]
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .map((note) => {
      const linked = store.items.filter(
        (item) => item.noteId === note.id && item.doneAt === null,
      ).length
      return {
        id: note.id,
        section: "Notes",
        title: note.title || "Untitled",
        detail: note.body.split("\n")[0] ?? "",
        done: false,
        late: false,
        linked: linked > 0,
      }
    })
