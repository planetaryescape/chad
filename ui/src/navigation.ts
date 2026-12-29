import { Schema } from "effect"

export const Section = Schema.Literals([
  "Tasks",
  "Notes",
  "Memory",
  "Activity",
  "Workers",
  "Host",
  "Sentry",
  "Pull requests",
])
export type Section = typeof Section.Type

export const sections: ReadonlyArray<Section> = [
  "Tasks",
  "Notes",
  "Memory",
  "Activity",
  "Workers",
  "Host",
  "Sentry",
  "Pull requests",
]
