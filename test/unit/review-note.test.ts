import {
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect, Result } from "effect"
import { expect, test } from "vitest"
import { exportReview, prepareEdit } from "../../scripts/review-note.ts"
import type { Note } from "../../src/plugins/todos/Note.ts"

const source: Note = {
  id: "reference",
  title: "Reference",
  body: "# Original\n\nKeep the complete body.\n",
  project: "chad",
  state: "active",
  revision: 4,
  createdAt: 1,
  updatedAt: 2,
}

test("note reviews export a private exact copy and prepare only a revision-matched body edit", async () => {
  const root = mkdtempSync(join(tmpdir(), "chad-note-review-"))
  try {
    const review = await Effect.runPromise(exportReview(source, root))
    expect(readFileSync(review.document, "utf8")).toBe(source.body)
    expect(JSON.parse(readFileSync(review.source, "utf8"))).toEqual(source)
    expect(statSync(review.directory).mode & 0o777).toBe(0o700)
    expect(statSync(review.document).mode & 0o777).toBe(0o600)
    expect(statSync(review.source).mode & 0o777).toBe(0o600)
    writeFileSync(
      review.feedback,
      JSON.stringify({
        decision: "annotated",
        feedback: "Add the agreed clarification.",
        annotationCount: 1,
        target: review.document,
      }),
    )
    const body = `${source.body}\nAn agreed clarification.\n`
    writeFileSync(review.document, body)
    expect(
      await Effect.runPromise(prepareEdit(review.directory, source)),
    ).toEqual({
      id: source.id,
      expectedRevision: 4,
      title: source.title,
      body,
      project: source.project,
    })
    const conflict = await Effect.runPromise(
      prepareEdit(review.directory, {
        ...source,
        revision: 5,
        body: "Changed elsewhere",
      }).pipe(Effect.result),
    )
    expect(Result.isFailure(conflict) && conflict.failure.reason).toBe(
      "conflict",
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("dismissal, approval notes, unchanged content and oversized edits never produce a save", async () => {
  const root = mkdtempSync(join(tmpdir(), "chad-note-review-"))
  try {
    const review = await Effect.runPromise(exportReview(source, root))
    for (const decision of ["dismissed", "approved"]) {
      writeFileSync(
        review.feedback,
        JSON.stringify({ decision, feedback: "A nonblocking note" }),
      )
      writeFileSync(review.document, "Changed draft")
      const result = await Effect.runPromise(
        prepareEdit(review.directory, source).pipe(Effect.result),
      )
      expect(Result.isFailure(result) && result.failure.reason).toBe(
        "not_annotated",
      )
    }
    writeFileSync(
      review.feedback,
      JSON.stringify({ decision: "annotated", feedback: "Please revise" }),
    )
    writeFileSync(review.document, source.body)
    const unchanged = await Effect.runPromise(
      prepareEdit(review.directory, source).pipe(Effect.result),
    )
    expect(Result.isFailure(unchanged) && unchanged.failure.reason).toBe(
      "no_changes",
    )
    writeFileSync(review.document, "x".repeat(16001))
    const oversized = await Effect.runPromise(
      prepareEdit(review.directory, source).pipe(Effect.result),
    )
    expect(Result.isFailure(oversized) && oversized.failure.reason).toBe(
      "invalid_input",
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
