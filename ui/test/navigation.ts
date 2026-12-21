import { Router } from "@effect/ui"
import { TestHost } from "@effect/ui/testing"
import { Effect, Layer } from "effect"
import { AppRoute, sectionRoute } from "../src/routes.ts"
import type { Section } from "../src/navigation.ts"

export const dashboardHost = (url = "/") =>
  Layer.mergeAll(TestHost.layer(), Router.memory({ routes: AppRoute, url }))
export const navigate = (section: Section) =>
  Router.Router.use((router) =>
    router.navigate(AppRoute.print(sectionRoute(section))),
  ).pipe(Effect.andThen(TestHost.settle))
