import { resolve } from "node:path"
import { fileURLToPath } from "node:url"
import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient"
import * as NodeRuntime from "@effect/platform-node/NodeRuntime"
import * as NodeServices from "@effect/platform-node/NodeServices"
import {
  ByteSize,
  Config,
  Console,
  Effect,
  FileSystem,
  Layer,
  Redacted,
  Schema,
} from "effect"
import { HttpClient, HttpClientRequest, HttpIncomingMessage } from "effect/http"
import * as Todos from "../src/plugins/todos/Todos.ts"

export const endpoint = "http://127.0.0.1:8788"
const archive = "oracle-task-snapshot-20261129.json"
const maximumBytes = 4 * 1024 * 1024
const Timestamp = Schema.Int.check(
  Schema.isBetween({ minimum: 0, maximum: 8_640_000_000_000_000 }),
)
const SourceTask = Schema.Struct({
  id: Todos.Identifier,
  title: Todos.Capture.fields.title,
  description: Todos.Capture.fields.description,
  priority: Todos.Capture.fields.priority,
  status: Todos.Status,
  sources: Schema.Array(Todos.Source).check(Schema.isMaxLength(9)),
  revision: Todos.Target.fields.expectedRevision,
  createdAt: Timestamp,
  updatedAt: Timestamp,
  assignee: Schema.NullOr(Schema.String.check(Schema.isMaxLength(512))),
})
const Snapshot = Schema.Struct({
  position: Schema.Struct({
    sourceAuthorityGeneration: Schema.String.check(
      Schema.isBetweenLength(1, 512),
    ),
  }),
  snapshot: Schema.Struct({
    source: Schema.Struct({
      tasks: Schema.Array(SourceTask).check(Schema.isBetweenLength(49, 49)),
    }),
  }),
})
const Token = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9_-]{43,128}$/),
  Schema.makeFilter((value) => new Set(value).size >= 16),
)

export class ImportFailed extends Schema.TaggedError<ImportFailed>()(
  "OracleTodoImportFailed",
  {
    stage: Schema.Literals([
      "configuration",
      "snapshot",
      "read",
      "reconcile",
      "capture",
      "status",
      "verify",
    ]),
    id: Schema.optionalKey(Todos.Identifier),
  },
) {}

interface Planned {
  readonly capture: Todos.Capture
  readonly status: typeof Todos.Status.Type
}

const canonical = (task: Todos.Capture) =>
  JSON.stringify({
    id: task.id,
    title: task.title,
    description: task.description,
    priority: task.priority,
    project: task.project,
    sources: (task.sources ?? []).map((source) => ({
      kind: source.kind,
      externalId: source.externalId,
      uri: source.uri,
      excerpt: source.excerpt,
      attachmentIds: source.attachmentIds,
    })),
  })

const plan = Effect.fnUntraced(function* (input: unknown) {
  const snapshot = yield* Schema.decodeUnknownEffect(Snapshot)(input).pipe(
    Effect.mapError(() => new ImportFailed({ stage: "snapshot" })),
  )
  const tasks = snapshot.snapshot.source.tasks
  if (new Set(tasks.map((task) => task.id)).size !== tasks.length) {
    return yield* new ImportFailed({ stage: "snapshot" })
  }
  const planned: Array<Planned> = []
  for (const task of tasks) {
    const capture = yield* Schema.decodeEffect(Todos.Capture)({
      id: task.id,
      title: task.title,
      description: task.description,
      priority: task.priority,
      project: null,
      sources: [
        ...task.sources,
        {
          kind: "oracle",
          externalId: task.id,
          uri: null,
          excerpt: JSON.stringify({
            authorityGeneration: snapshot.position.sourceAuthorityGeneration,
            revision: task.revision,
            createdAt: task.createdAt,
            updatedAt: task.updatedAt,
            assignee: task.assignee,
            archive,
          }),
          attachmentIds: [],
        },
      ],
    }).pipe(
      Effect.mapError(
        () => new ImportFailed({ stage: "snapshot", id: task.id }),
      ),
    )
    if (Buffer.byteLength(JSON.stringify(capture), "utf8") > 64 * 1024) {
      return yield* new ImportFailed({ stage: "snapshot", id: task.id })
    }
    planned.push({ capture, status: task.status })
  }
  return planned
})

const reconcile = (planned: Planned, current: Todos.Todo) => {
  if (canonical(planned.capture) !== canonical(current)) return "conflict"
  const revision = planned.status === "todo" ? 1 : 2
  if (current.status === planned.status && current.revision === revision) {
    return "matched"
  }
  if (current.status === "todo" && current.revision === 1) return "pending"
  return "conflict"
}

export const importSnapshot = Effect.fnUntraced(function* (
  input: unknown,
  token: Redacted.Redacted<string>,
) {
  if (!Schema.is(Token)(Redacted.value(token))) {
    return yield* new ImportFailed({ stage: "configuration" })
  }
  const planned = yield* plan(input)
  const client = HttpClient.withScope(yield* HttpClient.HttpClient)
  const request = Effect.fnUntraced(function* <A>(
    schema: Schema.ConstraintDecoder<A>,
    path: string,
    stage: ImportFailed["stage"],
    id?: string,
    value?: Todos.Capture | Todos.Target | Todos.SetStatus,
  ) {
    const failed = () =>
      new ImportFailed({ stage, ...(id === undefined ? {} : { id }) })
    return yield* Effect.scoped(
      Effect.gen(function* () {
        let outgoing = HttpClientRequest.get(`${endpoint}${path}`)
        if (value !== undefined) {
          outgoing = yield* HttpClientRequest.bodyJson(
            HttpClientRequest.post(`${endpoint}${path}`),
            value,
          ).pipe(Effect.mapError(failed))
        }
        outgoing = outgoing.pipe(
          HttpClientRequest.bearerToken(token),
          HttpClientRequest.acceptJson,
        )
        const response = yield* client
          .execute(outgoing)
          .pipe(Effect.mapError(failed))
        if (response.status !== 200) return yield* failed()
        const body = yield* response.json.pipe(Effect.mapError(failed))
        return yield* Schema.decodeEffect(schema)(body).pipe(
          Effect.mapError(failed),
        )
      }),
    ).pipe(
      Effect.provideService(
        HttpIncomingMessage.MaxBodySize,
        ByteSize.bytes(maximumBytes),
      ),
      Effect.timeoutOrElse({
        duration: "15 seconds",
        orElse: () => Effect.fail(failed()),
      }),
    )
  })
  const list = Effect.fnUntraced(function* (stage: "read" | "verify") {
    const tasks = new Map<string, Todos.Todo>()
    let after: string | null = null
    do {
      const query = new URLSearchParams({ limit: "100" })
      if (after !== null) query.set("after", after)
      const page = yield* request(Todos.Page, `/api/todos?${query}`, stage)
      let previous: string | null = after
      for (const task of page.tasks) {
        if (
          tasks.has(task.id) ||
          tasks.size >= 500 ||
          (previous !== null && task.id <= previous)
        ) {
          return yield* new ImportFailed({ stage })
        }
        tasks.set(task.id, task)
        previous = task.id
      }
      if (
        page.next !== null &&
        (page.tasks.length === 0 || page.next !== previous)
      ) {
        return yield* new ImportFailed({ stage })
      }
      after = page.next
    } while (after !== null)
    return tasks
  })
  const before = yield* list("read")
  const missing = planned.filter((task) => !before.has(task.capture.id))
  if (before.size + missing.length > 500) {
    return yield* new ImportFailed({ stage: "reconcile" })
  }
  for (const task of planned) {
    const current = before.get(task.capture.id)
    if (current !== undefined && reconcile(task, current) === "conflict") {
      return yield* new ImportFailed({ stage: "reconcile", id: current.id })
    }
  }
  let created = 0
  let transitioned = 0
  for (const task of planned) {
    let current = before.get(task.capture.id)
    if (current === undefined) {
      current = yield* request(
        Todos.Todo,
        "/api/todos/capture",
        "capture",
        task.capture.id,
        task.capture,
      )
      created++
    }
    const state = reconcile(task, current)
    if (state === "conflict") {
      return yield* new ImportFailed({ stage: "reconcile", id: current.id })
    }
    if (state === "pending") {
      const target = { id: current.id, expectedRevision: current.revision }
      let path: string
      let value: Todos.Target | Todos.SetStatus = target
      if (task.status === "done") {
        path = "/api/todos/complete"
      } else if (task.status === "cancelled") {
        path = "/api/todos/cancel"
      } else {
        path = "/api/todos/set-status"
        value = { ...target, status: task.status }
      }
      const updated = yield* request(
        Todos.Todo,
        path,
        "status",
        target.id,
        value,
      )
      if (reconcile(task, updated) !== "matched") {
        return yield* new ImportFailed({ stage: "status", id: target.id })
      }
      transitioned++
    }
  }
  const after = yield* list("verify")
  if (after.size !== before.size + created) {
    return yield* new ImportFailed({ stage: "verify" })
  }
  for (const task of planned) {
    const current = after.get(task.capture.id)
    if (current === undefined || reconcile(task, current) !== "matched") {
      return yield* new ImportFailed({ stage: "verify", id: task.capture.id })
    }
  }
  const imported = new Set(planned.map((task) => task.capture.id))
  for (const [id, original] of before) {
    if (imported.has(id)) continue
    const current = after.get(id)
    if (
      current === undefined ||
      canonical(current) !== canonical(original) ||
      current.status !== original.status ||
      current.revision !== original.revision ||
      current.createdAt !== original.createdAt ||
      current.updatedAt !== original.updatedAt
    ) {
      return yield* new ImportFailed({ stage: "verify", id })
    }
  }
  return {
    status: "verified",
    input: planned.length,
    verified: planned.length,
    created,
    transitioned,
    existing: planned.length - created,
    ids: planned.map((task) => task.capture.id),
  }
})

const main = Effect.gen(function* () {
  const args = process.argv.slice(2)
  const parsed = new Map<string, string>()
  for (let index = 0; index < args.length; index += 2) {
    const key = args[index]
    const value = args[index + 1]
    if (
      (key !== "--snapshot" && key !== "--endpoint") ||
      value === undefined ||
      parsed.has(key)
    ) {
      return yield* new ImportFailed({ stage: "configuration" })
    }
    parsed.set(key, value)
  }
  const snapshot = parsed.get("--snapshot")
  if (
    snapshot === undefined ||
    !snapshot.startsWith("/") ||
    parsed.get("--endpoint") !== endpoint
  ) {
    return yield* new ImportFailed({ stage: "configuration" })
  }
  const token = yield* Config.Redacted("CHAD_TODOS_HTTP_TOKEN").pipe(
    Effect.mapError(() => new ImportFailed({ stage: "configuration" })),
  )
  const input = yield* Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const file = yield* fs.open(snapshot, { flag: "r", noFollow: true })
      const stat = yield* file.stat
      if (stat.type !== "File" || (stat.mode & 0o077) !== 0) {
        return yield* new ImportFailed({ stage: "snapshot" })
      }
      const buffer = new Uint8Array(maximumBytes + 1)
      let length = 0
      while (length <= maximumBytes) {
        const read = yield* file.read(buffer.subarray(length))
        if (read === 0) break
        length += read
      }
      if (length > maximumBytes) {
        return yield* new ImportFailed({ stage: "snapshot" })
      }
      return yield* Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown))(
        new TextDecoder().decode(buffer.subarray(0, length)),
      )
    }),
  ).pipe(Effect.mapError(() => new ImportFailed({ stage: "snapshot" })))
  yield* Console.log(JSON.stringify(yield* importSnapshot(input, token)))
}).pipe(
  Effect.tapError((error) =>
    Console.error(
      JSON.stringify({
        status: `stopped_${error.stage}`,
        ...(error.id === undefined ? {} : { id: error.id }),
      }),
    ),
  ),
)

if (
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  NodeRuntime.runMain(
    main.pipe(
      Effect.provide(
        Layer.merge(NodeServices.layer, NodeHttpClient.layerNodeHttp),
      ),
    ),
    { disableErrorReporting: true },
  )
}
