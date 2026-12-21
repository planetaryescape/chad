import { PullRequestScope } from "#domain/pull-requests"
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
    Tasks: Route.make("/"),
    Notes: Route.make("/notes"),
    Activity: Route.make("/activity"),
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
    Match.when("Activity", () => AppRoute.Activity()),
    Match.when("Host", () => AppRoute.Host()),
    Match.when("Sentry", () => AppRoute.Sentry()),
    Match.when("Pull requests", () => AppRoute.PullRequests()),
    Match.exhaustive,
  )
export const routeSection = (route: AppRoute): Section =>
  AppRoute.match(route, {
    Tasks: (): Section => "Tasks",
    Notes: (): Section => "Notes",
    Activity: (): Section => "Activity",
    Host: (): Section => "Host",
    Sentry: (): Section => "Sentry",
    PullRequests: (): Section => "Pull requests",
    PullRequest: (): Section => "Pull requests",
    NotFound: (): Section => "Tasks",
  })
