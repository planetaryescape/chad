import { Schema } from "effect"

export const Section = Schema.Literals([
  "Tasks",
  "Notes",
  "Catalog",
  "Activity",
  "Host",
  "Sentry",
])
export type Section = typeof Section.Type

export const sections: ReadonlyArray<Section> = [
  "Tasks",
  "Notes",
  "Catalog",
  "Activity",
  "Host",
  "Sentry",
]
