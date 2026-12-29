import { createHash, randomBytes, randomUUID } from "node:crypto"
import { hostname } from "node:os"
import { join } from "node:path"
import { Console, Effect, FileSystem, Redacted, Schema } from "effect"
import { Command, Flag } from "effect/cli"
import { HttpClient, HttpClientRequest } from "effect/http"
import * as Config from "../../executor/Config.ts"
import { Id } from "../../executor/Protocol.ts"
import * as Messages from "../../Messages.ts"
import { Timings } from "../../Timings.ts"
import { Environment } from "../Environment.ts"
import { ExitCode, Failure } from "../Failure.ts"
import * as Files from "../Files.ts"
import * as Owner from "../Owner.ts"

const SavedPair = Schema.Struct({
  id: Schema.String.check(Schema.isPattern(/^[0-9a-f-]{36}$/)),
  url: Schema.String,
  machineId: Id,
  name: Schema.NonEmptyString.check(Schema.isMaxLength(256)),
  capabilities: Schema.Array(Id).check(Schema.isMaxLength(64)),
  token: Schema.RedactedFromValue(
    Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/)),
  ),
})
const PairStatus = Schema.Struct({
  id: SavedPair.fields.id,
  code: Schema.String.check(Schema.isPattern(/^[0-9A-F]{8}$/)),
  machineId: Id,
  state: Schema.Literals([
    "Pending",
    "Approved",
    "Collected",
    "Denied",
    "Expired",
  ]),
})
const failed = () =>
  new Failure({ code: ExitCode.failed, message: Messages.workerJoinFailed })

const joinWorker = Effect.fn("worker.join")(
  function* (
    inputUrl: string,
    name: string,
    capabilities: ReadonlyArray<string>,
  ) {
    yield* Owner.only("worker join")
    const environment = yield* Environment
    if ((yield* Config.read(environment.inherited)) !== undefined)
      return yield* new Failure({
        code: ExitCode.failed,
        message: Messages.workerJoinDifferent,
      })
    const target = yield* Config.read({
      CHAD_CLOUD_URL: inputUrl,
      CHAD_CLOUD_MACHINE_ID: "pairing",
      CHAD_CLOUD_MACHINE_TOKEN: "pairing",
    })
    if (target === undefined) return yield* failed()
    const url = target.url
    const fs = yield* FileSystem.FileSystem
    const timings = yield* Timings
    const http = (yield* HttpClient.HttpClient).pipe(HttpClient.filterStatusOk)
    yield* fs.makeDirectory(environment.data, { recursive: true, mode: 0o700 })
    yield* Files.writable("worker join")
    yield* fs.makeDirectory(join(environment.data, "state"), {
      recursive: true,
      mode: 0o700,
    })
    yield* Effect.acquireRelease(Files.take("worker join"), (release) =>
      Effect.sync(release),
    )
    yield* Files.writable("worker join")
    const completePath = join(environment.data, "state", "worker.json")
    if (yield* fs.exists(completePath)) {
      const existing = yield* Config.load({}, environment.data)
      if (existing?.url !== url)
        return yield* new Failure({
          code: ExitCode.failed,
          message: Messages.workerJoinDifferent,
        })
      return yield* Console.log(Messages.workerAlreadyJoined)
    }
    const pendingPath = join(environment.data, "state", "worker-pair.json")
    const saved = yield* fs
      .readFileString(pendingPath)
      .pipe(
        Effect.catchTag("PlatformError", (error) =>
          error.reason._tag === "NotFound"
            ? Effect.undefined
            : Effect.fail(error),
        ),
      )
    const pair =
      saved === undefined
        ? yield* Schema.decodeEffect(SavedPair)({
            id: randomUUID(),
            url,
            name,
            capabilities,
            machineId: `worker-${randomUUID()}`,
            token: randomBytes(32).toString("hex"),
          })
        : yield* Schema.decodeEffect(Schema.fromJsonString(SavedPair))(saved)
    const config = yield* Config.read({
      CHAD_CLOUD_URL: url,
      CHAD_CLOUD_MACHINE_ID: pair.machineId,
      CHAD_CLOUD_MACHINE_TOKEN: Redacted.value(pair.token),
    })
    if (
      config === undefined ||
      config.url !== pair.url ||
      pair.name !== name ||
      JSON.stringify(pair.capabilities) !== JSON.stringify(capabilities)
    )
      return yield* new Failure({
        code: ExitCode.failed,
        message: Messages.workerJoinDifferent,
      })
    const write = Effect.fnUntraced(function* (path: string) {
      const temporary = `${path}.${randomUUID()}.next`
      const json = yield* Schema.encodeEffect(Schema.fromJsonString(SavedPair))(
        pair,
      )
      yield* fs.writeFileString(temporary, json, { mode: 0o600, flag: "wx" })
      yield* fs.rename(temporary, path)
      const verified = yield* fs.readFileString(path)
      if (verified !== json) return yield* failed()
    }, Effect.uninterruptible)
    // Persist first: an interrupted request reuses this identity and secret.
    if (saved === undefined) yield* write(pendingPath)
    const request = Effect.fnUntraced(
      function* (path: string, body: unknown, authenticated: boolean) {
        let outgoing = HttpClientRequest.post(config.url + path).pipe(
          HttpClientRequest.bodyJsonUnsafe(body),
          HttpClientRequest.setHeader("accept", "application/json"),
        )
        if (authenticated)
          outgoing = outgoing.pipe(HttpClientRequest.bearerToken(pair.token))
        const response = yield* http.execute(outgoing)
        const status = yield* response.json.pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(PairStatus)),
        )
        if (status.id !== pair.id || status.machineId !== pair.machineId)
          return yield* failed()
        return status
      },
      Effect.timeoutOrElse({
        duration: timings.workerPairRequest,
        orElse: failed,
      }),
    )
    const begun = yield* request(
      "/api/workers/pair/begin",
      {
        id: pair.id,
        machineId: pair.machineId,
        name: pair.name,
        capabilities: pair.capabilities,
        credentialHash: createHash("sha256")
          .update(Redacted.value(pair.token))
          .digest("hex"),
      },
      false,
    )
    const approval = new URL("/workers", config.url)
    approval.searchParams.set("pair", begun.code)
    yield* Console.log(
      Messages.workerJoinPrompt(approval.toString(), begun.code),
    )
    yield* Effect.gen(function* () {
      while (true) {
        const status = yield* request(
          "/api/workers/pair/status",
          { id: pair.id },
          true,
        )
        if (status.state === "Collected") break
        if (status.state === "Denied" || status.state === "Expired")
          return yield* new Failure({
            code: ExitCode.failed,
            message: Messages.workerJoinStopped(status.state),
          })
        yield* Effect.sleep(timings.workerPairPoll)
      }
    }).pipe(
      Effect.timeoutOrElse({
        duration: timings.workerPairWait,
        orElse: failed,
      }),
    )
    yield* write(completePath)
    yield* fs.remove(pendingPath)
    yield* Console.log(Messages.workerJoined(pair.machineId))
  },
  Effect.mapError((error) => (error._tag === "Failure" ? error : failed())),
)

const workerJoin = Command.make(
  "join",
  {
    url: Flag.String("url").pipe(
      Flag.withDescription("Cloudflare Chad origin"),
    ),
    name: Flag.String("name").pipe(Flag.withDefault(hostname())),
    capabilities: Flag.String("capability").pipe(Flag.atMost(64)),
  },
  ({ url, name, capabilities }) =>
    Effect.scoped(joinWorker(url.replace(/\/$/, ""), name, capabilities)),
)

export const worker = Command.make("worker").pipe(
  Command.withDescription("Enroll a native executor with owner approval"),
  Command.withSubcommands([workerJoin]),
)
