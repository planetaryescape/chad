import {
  ByteSize,
  DateTime,
  Effect,
  Layer,
  Option,
  Redacted,
  Schema,
} from "effect"
import { HttpClient, HttpClientRequest, HttpIncomingMessage } from "effect/http"
import { KeyValueStore } from "effect/persistence"
import * as Jobs from "../plugins/cron/Jobs.ts"
import { CurrentSession } from "../Session.ts"
import type { Binding } from "./ActiveExecution.ts"
import type { Config } from "./Config.ts"
import * as PluginKV from "./PluginKV.ts"
import { CloudError } from "./Protocol.ts"

const Record = Schema.Struct({
  version: Schema.Literal(1),
  workspaceId: Schema.String,
  name: Schema.String,
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  targetMachineId: Schema.String,
  timezone: Schema.String,
  job: Schema.NullOr(Jobs.Job),
})
const Page = Schema.Struct({
  items: Schema.Array(Record).check(Schema.isMaxLength(50)),
  next: Schema.NullOr(Schema.String),
})
const headerJson = (value: object) =>
  JSON.stringify(value).replace(
    /[\u0080-\uffff]/g,
    (character) =>
      `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`,
  )

export const layer = (
  config: Config,
  workspaceId: string,
  plugin: string,
  current: Effect.Effect<Binding, CloudError>,
  background?: {
    readonly workspaceId: string
    readonly connectionId: string
    readonly actorId: string
  },
) =>
  Layer.merge(
    PluginKV.layer(config, workspaceId, plugin),
    Layer.effect(
      Jobs.Persistence,
      Effect.gen(function* () {
        const http = yield* HttpClient.HttpClient
        const zone = DateTime.zoneToString(yield* DateTime.CurrentTimeZone)
        const records = new Map<string, typeof Record.Type | null>()
        const metadata = new WeakMap<Jobs.Job, typeof Record.Type>()
        const error = (method: string) =>
          new KeyValueStore.KeyValueStoreError({
            method,
            message: "Cloud cron storage unavailable or assignment changed",
          })
        const request = Effect.fnUntraced(
          function* <A>(
            method: string,
            body: Schema.Json,
            output: Schema.Codec<A>,
          ) {
            const session = yield* Effect.serviceOption(CurrentSession)
            const binding = yield* current.pipe(
              Effect.catchIf(
                (failure) =>
                  failure.reason === "CapabilityUnavailable" &&
                  Option.isNone(session) &&
                  background !== undefined,
                () => Effect.void,
              ),
            )
            let req = HttpClientRequest.post(
              config.url + "/api/cron/" + method,
            ).pipe(
              HttpClientRequest.bodyJsonUnsafe(body),
              HttpClientRequest.bearerToken(Redacted.value(config.token)),
              HttpClientRequest.setHeader(
                "x-chad-machine-id",
                config.machineId,
              ),
              HttpClientRequest.setHeader("x-chad-protocol-version", "1"),
              HttpClientRequest.acceptJson,
            )
            if (binding !== undefined) {
              yield* binding.authority.beforeAction
              req = HttpClientRequest.setHeader(
                req,
                "x-chad-execution",
                headerJson(binding.execution),
              )
            } else {
              if (
                background === undefined ||
                background.workspaceId !== workspaceId
              )
                return yield* error(method)
              req = HttpClientRequest.setHeader(
                req,
                "x-chad-timer-scope",
                headerJson({ ...background, plugin: "cron" }),
              )
            }
            const response = yield* http.execute(req)
            if (response.status < 200 || response.status >= 300)
              return yield* error(method)
            return yield* Schema.decodeUnknownEffect(output)(
              yield* response.json,
            )
          },
          Effect.timeoutOrElse({
            duration: "15 seconds",
            orElse: () => error("request"),
          }),
          Effect.provideService(
            HttpIncomingMessage.MaxBodySize,
            ByteSize.mebibytes(2),
          ),
          Effect.mapError(() => error("request")),
        )
        const remember = (record: typeof Record.Type): Jobs.Job | undefined => {
          records.set(record.name, record)
          if (record.job === null) return undefined
          const job = {
            ...record.job,
            timezone: record.job.timezone ?? record.timezone,
          }
          metadata.set(job, record)
          return job
        }
        const valid = (record: typeof Record.Type) =>
          record.workspaceId === workspaceId &&
          (record.job === null || record.job.name === record.name)
        const get = Effect.fn("CloudExecutor.CronKV.get")(function* (
          name: string,
        ) {
          const record = yield* request(
            "get",
            { workspaceId, name },
            Schema.NullOr(Record),
          )
          if (record === null) {
            records.set(name, null)
            return undefined
          }
          if (!valid(record) || record.name !== name) return yield* error("get")
          return remember(record)
        })
        const previous = Effect.fnUntraced(function* (name: string) {
          if (!records.has(name)) return yield* error("revision")
          return records.get(name) ?? null
        })
        return Jobs.Persistence.of({
          get,
          all: Effect.gen(function* () {
            const jobs: Array<Jobs.Job> = []
            const cursors = new Set<string>()
            let after: string | undefined
            for (;;) {
              const page = yield* request(
                "list",
                {
                  workspaceId,
                  limit: 50,
                  ...(after === undefined ? {} : { after }),
                },
                Page,
              )
              for (const record of page.items) {
                if (!valid(record)) return yield* error("list")
                const job = remember(record)
                if (job !== undefined) jobs.push(job)
              }
              if (page.next === null)
                return jobs.sort((a, b) => a.name.localeCompare(b.name))
              if (cursors.has(page.next)) return yield* error("list")
              cursors.add(page.next)
              after = page.next
            }
          }),
          set: Effect.fn("CloudExecutor.CronKV.set")(function* (job) {
            const prior = yield* previous(job.name)
            const existingLive = prior !== null && prior.job !== null
            const targetMachineId = existingLive
              ? prior.targetMachineId
              : config.machineId
            if (
              targetMachineId !== config.machineId ||
              (existingLive && prior.job.id !== job.id)
            )
              return yield* error("set")
            const record = yield* request(
              "save",
              {
                workspaceId,
                name: job.name,
                expectedRevision: prior?.revision ?? 0,
                targetMachineId,
                timezone:
                  job.timezone ?? (existingLive ? prior.timezone : zone),
                job,
              },
              Record,
            )
            if (
              !valid(record) ||
              record.name !== job.name ||
              record.job?.id !== job.id ||
              record.targetMachineId !== targetMachineId ||
              record.revision !== (prior?.revision ?? 0) + 1
            )
              return yield* error("set")
            remember(record)
          }),
          remove: Effect.fn("CloudExecutor.CronKV.remove")(function* (name) {
            const prior = yield* previous(name)
            if (prior === null || prior.job === null) return
            if (prior.targetMachineId !== config.machineId)
              return yield* error("remove")
            const record = yield* request(
              "remove",
              { workspaceId, name, expectedRevision: prior.revision },
              Record,
            )
            if (
              !valid(record) ||
              record.name !== name ||
              record.job !== null ||
              record.revision !== prior.revision + 1
            )
              return yield* error("remove")
            remember(record)
          }),
          assigned: (job) =>
            request(
              "assigned",
              { workspaceId, name: job.name, jobId: job.id },
              Schema.Boolean,
            ),
          target: (job) => metadata.get(job)?.targetMachineId,
        })
      }),
    ),
  )
