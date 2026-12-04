import { homedir } from "node:os"
import { isAbsolute, join, resolve } from "node:path"
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs"
import { fileURLToPath } from "node:url"
import { Effect, Schema } from "effect"
import * as Note from "../src/plugins/todos/Note.ts"

export const Decision = Schema.Struct({
  decision: Schema.Literals(["approved", "annotated", "dismissed"]),
  feedback: Schema.optionalKey(Schema.String),
  annotationCount: Schema.optionalKey(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  ),
  target: Schema.optionalKey(Schema.String),
})

export class NoteReviewError extends Schema.TaggedError<NoteReviewError>()(
  "NoteReviewError",
  {
    reason: Schema.Literals([
      "invalid_input",
      "filesystem",
      "unsafe_directory",
      "conflict",
      "not_annotated",
      "no_changes",
    ]),
  },
) {}

const io = <A>(action: () => A) =>
  Effect.try({
    try: action,
    catch: () => new NoteReviewError({ reason: "filesystem" }),
  })
const decode = <A>(schema: Schema.ConstraintDecoder<A>, text: string) =>
  Schema.decodeEffect(Schema.fromJsonString(schema), {
    onExcessProperty: "error",
  })(text).pipe(
    Effect.mapError(() => new NoteReviewError({ reason: "invalid_input" })),
  )
const privateDirectory = Effect.fnUntraced(function* (directory: string) {
  const stat = yield* io(() => lstatSync(directory))
  if (
    !stat.isDirectory() ||
    stat.isSymbolicLink() ||
    (stat.mode & 0o077) !== 0
  ) {
    return yield* new NoteReviewError({ reason: "unsafe_directory" })
  }
})

export const exportReview = Effect.fn("NoteReview.export")(function* (
  note: Note.Note,
  root: string,
) {
  const parsed = yield* Schema.decodeEffect(Note.Note, {
    onExcessProperty: "error",
  })(note).pipe(
    Effect.mapError(() => new NoteReviewError({ reason: "invalid_input" })),
  )
  if (!isAbsolute(root)) {
    return yield* new NoteReviewError({ reason: "unsafe_directory" })
  }
  yield* io(() => mkdirSync(root, { recursive: true, mode: 0o700 }))
  yield* privateDirectory(root)
  const directory = yield* io(() => mkdtempSync(join(root, "review-")))
  const document = join(directory, "note.md")
  const source = join(directory, "source.json")
  yield* io(() => {
    writeFileSync(document, parsed.body, { mode: 0o600, flag: "wx" })
    writeFileSync(source, JSON.stringify(parsed, null, 2), {
      mode: 0o600,
      flag: "wx",
    })
  })
  return {
    directory,
    document,
    source,
    feedback: join(directory, "feedback.json"),
    edit: join(directory, "edit.json"),
    id: parsed.id,
    revision: parsed.revision,
    title: parsed.title,
  }
})

export const prepareEdit = Effect.fn("NoteReview.prepareEdit")(function* (
  directory: string,
  current: Note.Note,
) {
  yield* privateDirectory(directory)
  const source = yield* decode(
    Note.Note,
    yield* io(() => readFileSync(join(directory, "source.json"), "utf8")),
  )
  const parsed = yield* Schema.decodeEffect(Note.Note, {
    onExcessProperty: "error",
  })(current).pipe(
    Effect.mapError(() => new NoteReviewError({ reason: "invalid_input" })),
  )
  if (
    parsed.id !== source.id ||
    parsed.revision !== source.revision ||
    parsed.title !== source.title ||
    parsed.body !== source.body ||
    parsed.project !== source.project ||
    parsed.state !== source.state
  ) {
    return yield* new NoteReviewError({ reason: "conflict" })
  }
  const decision = yield* decode(
    Decision,
    yield* io(() => readFileSync(join(directory, "feedback.json"), "utf8")),
  )
  if (
    decision.decision !== "annotated" ||
    decision.feedback === undefined ||
    decision.feedback.trim() === ""
  ) {
    return yield* new NoteReviewError({ reason: "not_annotated" })
  }
  const body = yield* io(() => readFileSync(join(directory, "note.md"), "utf8"))
  if (body === source.body) {
    return yield* new NoteReviewError({ reason: "no_changes" })
  }
  return yield* Schema.decodeEffect(Note.Edit)({
    id: source.id,
    expectedRevision: source.revision,
    title: source.title,
    body,
    project: source.project,
  }).pipe(
    Effect.mapError(() => new NoteReviewError({ reason: "invalid_input" })),
  )
})

const main = Effect.gen(function* () {
  const input = yield* io(() => readFileSync(0, "utf8"))
  const note = yield* decode(Note.Note, input)
  const [action, directory, ...extra] = process.argv.slice(2)
  if (extra.length !== 0) {
    return yield* new NoteReviewError({ reason: "invalid_input" })
  }
  if (action === "export" && directory === undefined) {
    const data = process.env["XDG_DATA_HOME"] ?? join(homedir(), ".local/share")
    return yield* exportReview(note, join(data, "chad/note-reviews"))
  }
  if (
    action === "prepare" &&
    directory !== undefined &&
    isAbsolute(directory)
  ) {
    const edit = yield* prepareEdit(directory, note)
    const path = join(directory, "edit.json")
    yield* io(() =>
      writeFileSync(path, JSON.stringify(edit, null, 2), {
        mode: 0o600,
        flag: "wx",
      }),
    )
    return { path, id: edit.id, expectedRevision: edit.expectedRevision }
  }
  return yield* new NoteReviewError({ reason: "invalid_input" })
})

if (
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  await Effect.runPromise(
    main.pipe(
      Effect.match({
        onSuccess: (value) => console.log(JSON.stringify(value)),
        onFailure: (error) => {
          console.error(`review-note: ${error.reason}`)
          process.exitCode = 1
        },
      }),
    ),
  )
}
