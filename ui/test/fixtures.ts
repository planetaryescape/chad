import { Todo, TodoPage } from "#domain/todo"

export const firstTask = Todo.make({
  id: "task-one",
  title: "Inspect host metrics",
  description: "Read the saved evidence.",
  project: "chad",
  priority: 2,
  due: null,
  repeat: null,
  status: "todo",
  revision: 7,
  createdAt: 100,
  updatedAt: 200,
  sources: [],
})

export const secondTask = Todo.make({
  ...firstTask,
  id: "task-two",
  title: "Review Sentry issue",
  status: "waiting",
})

export const firstPage = TodoPage.make({
  tasks: [firstTask, secondTask],
  next: "opaque:next/page+2",
})

export const lastPage = TodoPage.make({
  tasks: [
    Todo.make({ ...firstTask, id: "task-three", title: "Later saved task" }),
  ],
  next: null,
})
