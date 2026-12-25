import { plainExcerpt } from "../components/plain-excerpt.ts"
import type { Status, Todo } from "#domain/todo"

export const columns = [
  { status: "todo", label: "Backlog" },
  { status: "in_progress", label: "In progress" },
  { status: "waiting", label: "Waiting" },
  { status: "done", label: "Done" },
  { status: "cancelled", label: "Cancelled" },
] satisfies ReadonlyArray<{
  readonly status: Todo["status"]
  readonly label: string
}>

export const statusLabel: Record<Status, string> = {
  todo: "Backlog",
  in_progress: "In progress",
  waiting: "Waiting",
  done: "Done",
  cancelled: "Cancelled",
}

export const priorityLabel: Record<Todo["priority"], string> = {
  0: "None",
  1: "Low",
  2: "Medium",
  3: "High",
}

export const isActive = (task: Todo) =>
  task.status !== "done" && task.status !== "cancelled"

export const sortColumnTasks = (
  tasks: ReadonlyArray<Todo>,
  status: Status,
  sort: "priority" | "updated" | "oldest" = "priority",
): ReadonlyArray<Todo> => {
  const closed = status === "done" || status === "cancelled"
  return [...tasks].sort((a, b) => {
    if (sort === "oldest") {
      if (a.updatedAt !== b.updatedAt) return a.updatedAt - b.updatedAt
      return a.id < b.id ? -1 : Number(a.id > b.id)
    }
    if (sort === "updated") {
      if (a.updatedAt !== b.updatedAt) return b.updatedAt - a.updatedAt
      return a.id < b.id ? -1 : Number(a.id > b.id)
    }
    if (!closed && a.priority !== b.priority) return b.priority - a.priority
    if (a.updatedAt !== b.updatedAt) return b.updatedAt - a.updatedAt
    return a.id < b.id ? -1 : Number(a.id > b.id)
  })
}

export const excerpt = (description: string) => {
  const paragraph = plainExcerpt(description.trim().split(/\n\s*\n/)[0] ?? "")
  return paragraph.length > 180 ? `${paragraph.slice(0, 177)}…` : paragraph
}

export const hasExpandableDetails = (task: Todo, summary: string) => {
  if (task.sources.length > 0) return true
  const trimmed = task.description.trim()
  if (trimmed === "") return false
  if (task.status === "done" || task.status === "cancelled") return true
  return (
    trimmed.includes("\n") ||
    summary.endsWith("…") ||
    trimmed.length > summary.length + 4
  )
}
