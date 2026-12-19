import { existsSync, readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { parse } from "yaml"
import { Json5 } from "effect/encoding"
import { Result } from "effect"

/** The root of the checkout. */
export const root = fileURLToPath(new URL("../..", import.meta.url))

export const path = (file: string) => root + file
export const exists = (file: string) => existsSync(path(file))
export const read = (file: string) => readFileSync(path(file), "utf8")
export const json = (file: string) => JSON.parse(read(file))
export const yaml = (file: string) => parse(read(file))

/** The Bun text lockfile, which permits comments and trailing commas. */
export const lockfile = () => Result.getOrThrow(Json5.parse(read("bun.lock")))

/** Every `run` line of the gate's workflow, by job. */
export const gateRuns = (): Record<string, ReadonlyArray<string>> => {
  const jobs: Record<string, { steps: ReadonlyArray<{ run?: string }> }> = yaml(
    ".github/workflows/gate.yml",
  ).jobs
  return Object.fromEntries(
    Object.entries(jobs).map(([name, job]) => [
      name,
      job.steps.flatMap((step) => (step.run ? [step.run] : [])),
    ]),
  )
}
