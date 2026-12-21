import { Schema } from "effect"

export const Section = Schema.Literals([
  "Tasks",
  "Notes",
  "Activity",
  "Host",
  "Sentry",
  "Pull requests",
])
export type Section = typeof Section.Type

export const sections: ReadonlyArray<Section> = [
  "Tasks",
  "Notes",
  "Activity",
  "Host",
  "Sentry",
  "Pull requests",
]
