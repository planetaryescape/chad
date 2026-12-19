import { Effect, Layer, Option, Redacted } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import * as Once from "../daemon/Once.ts"
import type { Config } from "./Config.ts"

const transportKeys: ReadonlyArray<string> = [
  "CHAD_CLOUD_MACHINE_TOKEN",
  "CHAD_CLOUD_OWNER_TOKEN",
  "CHAD_OWNER_TOKEN",
  "OWNER_API_TOKEN",
  "CHAD_TODOS_AUTHORIZATION",
]

export const nativeEnvironment = <A>(
  environment: Readonly<Record<string, A>>,
  blocked: ReadonlyArray<string> = transportKeys,
) => {
  const forbidden = new Set(blocked)
  return Object.fromEntries(
    Object.entries(environment).filter(([key]) => !forbidden.has(key)),
  )
}

export const nativeLookup =
  <A, E, R>(lookup: (name: string) => Effect.Effect<Option.Option<A>, E, R>) =>
  (name: string): Effect.Effect<Option.Option<A>, E, R> =>
    transportKeys.includes(name) ? Effect.succeedNone : lookup(name)

export const transportSecrets = (
  environment: Readonly<Record<string, string | undefined>>,
) =>
  transportKeys
    .flatMap((name) => {
      const value = environment[name]
      if (value === undefined || value === "") return []
      return value.toLowerCase().startsWith("bearer ")
        ? [value, value.slice(7)]
        : [value]
    })
    .filter((value) => value !== "")

export const register = (
  masks: Once.Daemon,
  sessionId: string,
  config: Config,
  secrets: ReadonlyArray<string> = [],
) => {
  for (const [index, value] of [
    Redacted.value(config.token),
    ...secrets,
  ].entries()) {
    if (value.length > 0) masks.hide(sessionId, `executor-${index}`, value)
  }
}

export const childProcesses = (
  environment: Readonly<Record<string, string | undefined>>,
  blocked: ReadonlyArray<string> = transportKeys,
) =>
  Layer.effect(
    ChildProcessSpawner.ChildProcessSpawner,
    Effect.map(ChildProcessSpawner.ChildProcessSpawner, (inner) => {
      const sanitize = (
        command: ChildProcess.Command,
      ): ChildProcess.Command => {
        if (command._tag === "PipedCommand") {
          return ChildProcess.pipeTo(
            sanitize(command.left),
            sanitize(command.right),
            command.options,
          )
        }
        const inherited = command.options.extendEnv === false ? {} : environment
        const env = nativeEnvironment(
          { ...inherited, ...command.options.env },
          blocked,
        )
        return ChildProcess.make(command.command, command.args, {
          ...command.options,
          env,
          extendEnv: false,
        })
      }
      return ChildProcessSpawner.make((command) =>
        inner.spawn(sanitize(command)),
      )
    }),
  )
