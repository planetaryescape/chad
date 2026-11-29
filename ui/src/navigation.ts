import { Schema } from "effect"

export const Section = Schema.Literals(["Tasks", "Activity", "Host", "Sentry"])
export type Section = typeof Section.Type

export const sections: ReadonlyArray<Section> = [
  "Tasks",
  "Activity",
  "Host",
  "Sentry",
]

export const descriptions: Record<Section, string> = {
  Tasks: "Saved tasks, without a separate execution queue.",
  Activity: "Persisted turn metadata, without prompt content.",
  Host: "Mounted host metrics and configured data-volume observations.",
  Sentry: "Admitted alert deliveries and native timer acceptance.",
}
