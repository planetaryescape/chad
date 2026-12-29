import { MemoryKindFilter, MemoryStatusFilter } from "#domain/memory"
import { FilterState as NoteFilterState } from "#domain/note"
import { PullRequestScope } from "#domain/pull-requests"
import { TaskLayout, TaskListState } from "#domain/todo"
import { Route } from "@effect/ui"
import { Effect, Match, Schema } from "effect"
import type { Section } from "./navigation.ts"

const text = (maximum: number) =>
  Schema.String.check(Schema.isMaxLength(maximum)).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed("")),
  )
const page = (maximum: number) =>
  Schema.Int.check(Schema.isBetween({ minimum: 1, maximum })).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(1)),
  )
export const TaskPriorityFilter = Schema.Literals(["all", "3", "2", "1", "0"])
export type TaskPriorityFilter = typeof TaskPriorityFilter.Type

export const TaskSort = Schema.Literals(["priority", "updated", "oldest"])
export type TaskSort = typeof TaskSort.Type

const tasksSearch = {
  q: text(200),
  project: text(128),
  state: TaskListState.pipe(
    Schema.withDecodingDefaultKey(Effect.succeed<TaskListState>("all")),
  ),
  priority: TaskPriorityFilter.pipe(
    Schema.withDecodingDefaultKey(Effect.succeed<TaskPriorityFilter>("all")),
  ),
  sort: TaskSort.pipe(
    Schema.withDecodingDefaultKey(Effect.succeed<TaskSort>("priority")),
  ),
  layout: TaskLayout.pipe(
    Schema.withDecodingDefaultKey(Effect.succeed<TaskLayout>("board")),
  ),
}
const notesSearch = {
  q: text(200),
  project: text(128),
  state: NoteFilterState.pipe(
    Schema.withDecodingDefaultKey(
      Effect.succeed<typeof NoteFilterState.Type>("active"),
    ),
  ),
  note: text(128),
}
const memorySearch = {
  q: text(200),
  kind: MemoryKindFilter.pipe(
    Schema.withDecodingDefaultKey(Effect.succeed<MemoryKindFilter>("all")),
  ),
  project: text(128),
  status: MemoryStatusFilter.pipe(
    Schema.withDecodingDefaultKey(Effect.succeed<MemoryStatusFilter>("live")),
  ),
  entity: text(128),
}
const search = {
  scope: PullRequestScope.pipe(
    Schema.withDecodingDefaultKey(Effect.succeed<PullRequestScope>("all")),
  ),
  q: text(120),
  repository: text(240),
  after: text(4096),
  page: page(34),
  file: text(4096),
  files: page(30),
  layout: Schema.Literals(["split", "unified"]).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed<"split" | "unified">("split")),
  ),
  head: text(64),
  base: text(64),
}
export const AppRoute = Route.union(
  {
    Tasks: Route.make("/", { search: tasksSearch }),
    Notes: Route.make("/notes", { search: notesSearch }),
    Memory: Route.make("/memory", { search: memorySearch }),
    Activity: Route.make("/activity"),
    Workers: Route.make("/workers", { search: { pair: text(8) } }),
    Host: Route.make("/host"),
    Sentry: Route.make("/sentry"),
    PullRequests: Route.make("/pull-requests", { search }),
    PullRequest: Route.make("/pull-requests/:owner/:repository/:number", {
      params: {
        owner: Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9_-]+$/)),
        repository: Schema.String.check(
          Schema.isPattern(/^(?!\.{1,2}$)[a-zA-Z0-9_.-]+$/),
        ),
        number: Schema.Int.check(
          Schema.isBetween({ minimum: 1, maximum: 2147483647 }),
        ),
      },
      search,
    }),
    NotFound: Route.make("/*"),
  },
  Route.redirect("/catalog", () => ({
    _tag: "Tasks",
    params: {},
    search: {},
  })),
)
export type AppRoute = typeof AppRoute.Type
export const TasksRoute = AppRoute.subset(["Tasks"])
export type TasksRoute = typeof TasksRoute.Type
export const NotesRoute = AppRoute.subset(["Notes"])
export type NotesRoute = typeof NotesRoute.Type
export const MemoryRoute = AppRoute.subset(["Memory"])
export type MemoryRoute = typeof MemoryRoute.Type
export const WorkersRoute = AppRoute.subset(["Workers"])
export type WorkersRoute = typeof WorkersRoute.Type
export const PullRequestsRoute = AppRoute.subset([
  "PullRequests",
  "PullRequest",
])
export type PullRequestsRoute = typeof PullRequestsRoute.Type
export const PullRequestRoute = AppRoute.subset(["PullRequest"])
export type PullRequestRoute = typeof PullRequestRoute.Type

export const sectionRoute = (section: Section) =>
  Match.value(section).pipe(
    Match.when("Tasks", () => AppRoute.Tasks()),
    Match.when("Notes", () => AppRoute.Notes()),
    Match.when("Memory", () => AppRoute.Memory()),
    Match.when("Activity", () => AppRoute.Activity()),
    Match.when("Workers", () => AppRoute.Workers()),
    Match.when("Host", () => AppRoute.Host()),
    Match.when("Sentry", () => AppRoute.Sentry()),
    Match.when("Pull requests", () => AppRoute.PullRequests()),
    Match.exhaustive,
  )
export const routeSection = (route: AppRoute): Section =>
  AppRoute.match(route, {
    Tasks: (): Section => "Tasks",
    Notes: (): Section => "Notes",
    Memory: (): Section => "Memory",
    Activity: (): Section => "Activity",
    Workers: (): Section => "Workers",
    Host: (): Section => "Host",
    Sentry: (): Section => "Sentry",
    PullRequests: (): Section => "Pull requests",
    PullRequest: (): Section => "Pull requests",
    NotFound: (): Section => "Tasks",
  })
