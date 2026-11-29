import { statfs } from "node:fs/promises"
import {
  Config,
  Context,
  Effect,
  FileSystem,
  Layer,
  Path,
  Schema,
} from "effect"
import { maxReadBytes } from "./model.ts"

export const ProcFile = Schema.Literals([
  "meminfo",
  "stat",
  "loadavg",
  "vmstat",
  "pressure/cpu",
  "pressure/memory",
  "pressure/io",
])
export type ProcFile = typeof ProcFile.Type

export const AbsolutePath = Schema.String.check(
  Schema.isPattern(/^\/(?:[A-Za-z0-9_.@-]+\/?)*$/),
  Schema.isMaxLength(512),
  Schema.makeFilter((path) => !path.split("/").includes("..")),
)
export const ProcRoot = AbsolutePath.check(
  Schema.makeFilter((path) => path !== "/proc" && !path.startsWith("/proc/")),
)

export class HostReadUnavailable extends Schema.TaggedError<HostReadUnavailable>()(
  "HostReadUnavailable",
  { reason: Schema.Literals(["missing", "invalid", "deadline"]) },
) {}

const FilesystemUsage = Schema.Struct({
  totalBytes: Schema.Int.check(Schema.isGreaterThan(0)),
  freeBytes: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  availableBytes: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
}).check(
  Schema.makeFilter(
    (usage) =>
      Number.isSafeInteger(usage.totalBytes) &&
      usage.availableBytes <= usage.freeBytes &&
      usage.freeBytes <= usage.totalBytes,
  ),
)
export type FilesystemUsage = typeof FilesystemUsage.Type

export class HostReader extends Context.Service<
  HostReader,
  {
    readonly proc: (
      file: ProcFile,
    ) => Effect.Effect<string, HostReadUnavailable>
    readonly dataVolume: Effect.Effect<FilesystemUsage, HostReadUnavailable>
    readonly sampling: boolean
  }
>()("chad/plugins/host-status/Reader") {
  static readonly layer = Layer.effect(
    HostReader,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const config = yield* Config.all({
        procRoot: Config.schema(ProcRoot, "procRoot").pipe(
          Config.withDefault("/host/proc"),
        ),
        dataPath: Config.schema(AbsolutePath, "dataPath").pipe(
          Config.withDefault("/data"),
        ),
        sampling: Config.Boolean("sampling").pipe(Config.withDefault(true)),
      })
      const text = Effect.fnUntraced(function* (file: ProcFile) {
        const allowed = yield* Schema.decodeEffect(ProcFile)(file).pipe(
          Effect.mapError(() => new HostReadUnavailable({ reason: "invalid" })),
        )
        return yield* Effect.scoped(
          Effect.gen(function* () {
            const handle = yield* fs.open(path.join(config.procRoot, allowed), {
              flag: "r",
              noFollow: true,
            })
            const buffer = new Uint8Array(maxReadBytes + 1)
            let length = 0
            while (length <= maxReadBytes) {
              const read = yield* handle.read(buffer.subarray(length))
              if (read === 0) break
              length += read
            }
            if (length > maxReadBytes) {
              return yield* new HostReadUnavailable({ reason: "invalid" })
            }
            return new TextDecoder().decode(buffer.subarray(0, length))
          }),
        ).pipe(
          Effect.mapError((error) => {
            if (error._tag === "HostReadUnavailable") return error
            return new HostReadUnavailable({
              reason: error.reason._tag === "NotFound" ? "missing" : "invalid",
            })
          }),
        )
      })
      const dataVolume = Effect.tryPromise({
        try: () => statfs(config.dataPath),
        catch: () => new HostReadUnavailable({ reason: "missing" }),
      }).pipe(
        Effect.flatMap((stats) =>
          Schema.decodeEffect(FilesystemUsage)({
            totalBytes: stats.blocks * stats.bsize,
            freeBytes: stats.bfree * stats.bsize,
            availableBytes: stats.bavail * stats.bsize,
          }).pipe(
            Effect.mapError(
              () => new HostReadUnavailable({ reason: "invalid" }),
            ),
          ),
        ),
      )
      return HostReader.of({
        proc: text,
        dataVolume,
        sampling: config.sampling,
      })
    }),
  )
}
