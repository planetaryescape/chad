import { plainExcerpt } from "../components/plain-excerpt.ts"
import type { Todo } from "#domain/todo"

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

export const visibleTasks = (tasks: ReadonlyArray<Todo>, search: string) => {
  const query = search.trim().toLocaleLowerCase()
  return tasks.filter((task) =>
    [
      task.id,
      task.title,
      task.description,
      task.project ?? "",
      ...task.sources.map((source) => source.excerpt),
    ].some((value) => value.toLocaleLowerCase().includes(query)),
  )
}

export const isActive = (task: Todo) =>
  task.status !== "done" && task.status !== "cancelled"

export const excerpt = (description: string) => {
  const paragraph = plainExcerpt(description.trim().split(/\n\s*\n/)[0] ?? "")
  return paragraph.length > 180 ? `${paragraph.slice(0, 177)}…` : paragraph
}
