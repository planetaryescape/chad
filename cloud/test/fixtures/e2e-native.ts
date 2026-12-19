import { spawn } from "node:child_process"
import type { Buffer } from "node:buffer"
import { fileURLToPath } from "node:url"
import { Effect, Schema } from "effect"
import * as P from "../../src/execution/Protocol.ts"

const History = Schema.Struct({
  messages: Schema.Int,
  utf8Bytes: Schema.Int,
  sha256: Schema.String,
  imageBytes: Schema.Int,
  imageSha256: Schema.String,
  textSha256: Schema.String,
  textCodeUnits: Schema.Int,
})
const Message = Schema.TaggedUnion({
  Checkpointed: {
    effectVersion: Schema.String,
    execution: P.ExecutionRef,
    committedThrough: Schema.Int,
    transportRecords: Schema.Int,
    replacementChunks: Schema.Int,
    stagedRecords: Schema.Int,
    history: History,
  },
  Restored: {
    effectVersion: Schema.String,
    execution: P.ExecutionRef,
    snapshot: Schema.Struct({
      environment: Schema.NullOr(Schema.Json),
      system: Schema.NullOr(Schema.String),
      prompt: Schema.String,
      promptHeld: Schema.Boolean,
      resumed: Schema.Boolean,
      usage: Schema.Struct({
        inputTokens: Schema.Int,
        outputTokens: Schema.Int,
        cacheRead: Schema.Int,
        cacheWrite: Schema.Int,
        contextTokens: Schema.Int,
      }),
      committedThrough: Schema.Int,
    }),
    history: History,
  },
  Done: { effectVersion: Schema.String },
  ChatReady: {
    effectVersion: Schema.String,
    threadId: Schema.String,
    externalPlatform: Schema.Literal("effect/chat ChatTest"),
  },
  NativeReady: {
    plugins: Schema.Array(Schema.String),
    diagnostic: Schema.String,
  },
  NativeCronQueued: { name: Schema.String, targetMachineId: Schema.String },
  NativeHook: {
    event: Schema.String,
    sessionId: Schema.String,
    calls: Schema.Int,
  },
  NativeStats: { resets: Schema.Int, calls: Schema.Int },
  NativeRunning: {
    execution: P.ExecutionRef,
    thread: Schema.String,
    canonical: Schema.String,
    connectionId: Schema.String,
    actorId: Schema.String,
    name: Schema.String,
    scheduledAt: Schema.NullOr(Schema.Number),
    listed: Schema.Array(
      Schema.Struct({
        name: Schema.String,
        thread: Schema.String,
        prompt: Schema.String,
      }),
    ),
  },
  NativeRejected: { rejected: Schema.Boolean },
  NativeQueued: {},
  NativePass: {
    succeeded: Schema.Boolean,
    rejected: Schema.Boolean,
    diagnostic: Schema.optionalKey(Schema.String),
  },
  Timers: {
    effectVersion: Schema.String,
    scheduled: Schema.Array(
      Schema.Struct({
        name: Schema.String,
        thread: Schema.String,
        prompt: Schema.String,
      }),
    ),
    cancelled: Schema.Array(Schema.String),
  },
  Failed: {
    operation: Schema.String,
    reason: Schema.String,
    remoteReason: Schema.optionalKey(Schema.NullOr(Schema.String)),
    diagnostic: Schema.optionalKey(Schema.String),
  },
})

export const nativeExecutor = (input: {
  readonly url: string
  readonly machineId: string
  readonly token: string
  readonly directory: string
  readonly incarnationId: string
  readonly mode:
    | "checkpoint"
    | "resume"
    | "timers"
    | "timers-import"
    | "native-timers"
    | "native-cron"
  readonly target?: {
    readonly workspaceId: string
    readonly connectionId: string
    readonly actorId: string
    readonly threadId: string
  }
  readonly sourceConnectionId?: string
}) => {
  const child = spawn(
    process.execPath,
    [
      fileURLToPath(
        new URL("../../../proof/cloud/executor-smoke.ts", import.meta.url),
      ),
    ],
    {
      cwd: fileURLToPath(new URL("../../../", import.meta.url)),
      stdio: ["pipe", "pipe", "pipe", "ipc"],
    },
  )
  const messages: unknown[] = []
  let receive: ((message: unknown) => void) | undefined
  let stderr = ""
  child.stdout?.on("data", () => {})
  child.stderr?.on("data", (data: Buffer) => {
    stderr += data.toString("utf8")
  })
  child.on("message", (message: unknown) => {
    if (receive === undefined) messages.push(message)
    else {
      const current = receive
      receive = undefined
      current(message)
    }
  })
  const exited = new Promise<{
    code: number | null
    signal: NodeJS.Signals | null
  }>((resolve) => {
    child.once("exit", (code, signal) => resolve({ code, signal }))
    child.once("error", () => resolve({ code: -1, signal: null }))
  })
  child.stdin?.end(JSON.stringify(input))
  const diagnostic = () =>
    stderr.replaceAll(input.token, "[redacted]").slice(-4000)
  return {
    exited,
    command: (
      tag:
        | "Pass"
        | "Continue"
        | "Reject"
        | "QueueSecurity"
        | "Stop"
        | "Activate"
        | "QueueCron"
        | "ResetPass"
        | "ReleaseAfter"
        | "Stats",
    ) =>
      new Promise<void>((resolve, reject) => {
        child.send({ _tag: tag }, (error) =>
          error === null ? resolve() : reject(error),
        )
      }),
    next: async () => {
      const message =
        messages.length > 0
          ? messages.shift()
          : await Promise.race([
              new Promise<unknown>((resolve) => {
                receive = resolve
              }),
              exited.then((exit) => {
                throw new Error(
                  `Native executor exited (${exit.code ?? exit.signal}): ${diagnostic()}`,
                )
              }),
            ])
      const parsed = await Effect.runPromise(
        Schema.decodeUnknownEffect(Message)(message),
      )
      if (parsed._tag === "Failed") {
        throw new Error(
          `Native executor ${parsed.operation}: ${parsed.reason}/${parsed.remoteReason ?? ""} ${parsed.diagnostic ?? ""}`,
        )
      }
      return parsed
    },
    stop: async () => {
      if (child.exitCode === null && child.signalCode === null)
        child.kill("SIGKILL")
      return await exited
    },
    diagnostic,
  }
}
