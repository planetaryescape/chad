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

export const descriptions: Record<Section, string> = {
  Tasks: "Saved tasks, without a separate execution queue.",
  Notes:
    "Persistent Markdown reference material, separate from actionable tasks.",
  Catalog: "Projects, tags and explicit relationships across saved work.",
  Activity: "Persisted turn metadata, without prompt content.",
  Host: "Mounted host metrics and configured data-volume observations.",
  Sentry: "Admitted alert deliveries and native timer acceptance.",
}
