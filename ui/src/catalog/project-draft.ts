import type { Model } from "./panel-state.ts"

export const projectNeedsReview = (model: typeof Model.Type) => {
  if (model.projectDraft === null || !model.projectDraft.editing) return false
  const baseline = model.projectBaseline
  const current = model.snapshot?.projects.find(
    (project) => project.id === model.projectDraft?.id,
  )
  return (
    baseline === null ||
    current === undefined ||
    baseline.name !== current.name ||
    baseline.description !== current.description ||
    baseline.state !== current.state ||
    baseline.updatedAt !== current.updatedAt
  )
}
