import { ShardStateStore } from "dfx/DiscordGateway/Shard/StateStore"
import { Effect, Layer, Schema } from "effect"
import { KeyValueStore } from "effect/persistence"
import { Client } from "./Client.ts"

const Value = Schema.Union([
  Schema.TaggedStruct("String", { value: Schema.String }),
  Schema.TaggedStruct("Bytes", { value: Schema.String }),
])
const Entries = Schema.Array(Schema.Tuple([Schema.String, Value]))

export const keyValueLayer = (workspaceId: string, connectionId: string) =>
  Layer.effect(
    KeyValueStore.KeyValueStore,
    Effect.gen(function* () {
      const client = yield* Client
      const error = (method: string) =>
        new KeyValueStore.KeyValueStoreError({
          method,
          message: "Cloud connection storage unavailable",
        })
      const load = Effect.gen(function* () {
        const record = yield* client.get(workspaceId, connectionId)
        const entries = yield* Schema.decodeUnknownEffect(Entries)(
          record?.resume?.content ?? [],
        )
        return { revision: record?.revision ?? 0, values: new Map(entries) }
      }).pipe(Effect.mapError(() => error("get")))
      const mutate = Effect.fnUntraced(function* <A>(
        f: (values: Map<string, typeof Value.Type>) => A,
      ) {
        const { revision, values } = yield* load
        const result = f(values)
        yield* client
          .update(
            workspaceId,
            connectionId,
            revision,
            Array.from(values.entries()),
          )
          .pipe(Effect.mapError(() => error("set")))
        return result
      })
      const get = Effect.fnUntraced(function* (key: string) {
        const value = (yield* load).values.get(key)
        if (value === undefined) return undefined
        if (value._tag === "String") return value.value
        return new TextDecoder().decode(
          yield* Schema.decodeEffect(Schema.Uint8ArrayFromBase64)(
            value.value,
          ).pipe(Effect.mapError(() => error("get"))),
        )
      })
      const getUint8Array = Effect.fnUntraced(function* (key: string) {
        const value = (yield* load).values.get(key)
        if (value === undefined) return undefined
        if (value._tag === "String")
          return new TextEncoder().encode(value.value)
        return yield* Schema.decodeEffect(Schema.Uint8ArrayFromBase64)(
          value.value,
        ).pipe(Effect.mapError(() => error("getUint8Array")))
      })
      return KeyValueStore.make({
        get,
        getUint8Array,
        set: Effect.fnUntraced(function* (key, value) {
          const stored =
            typeof value === "string"
              ? Value.members[0].make({ _tag: "String", value })
              : Value.members[1].make({
                  _tag: "Bytes",
                  value: yield* Schema.encodeEffect(
                    Schema.Uint8ArrayFromBase64,
                  )(value).pipe(Effect.mapError(() => error("set"))),
                })
          yield* mutate((values) => {
            values.set(key, stored)
          })
        }),
        remove: (key) =>
          mutate((values) => {
            values.delete(key)
          }),
        clear: mutate((values) => {
          values.clear()
        }),
        clearPrefix: (prefix) =>
          mutate((values) => {
            for (const key of values.keys())
              if (key.startsWith(prefix)) values.delete(key)
          }),
        keys: Effect.map(load, ({ values }) => Array.from(values.keys())),
        size: Effect.map(load, ({ values }) => values.size),
        modify: Effect.fnUntraced(function* (key, f) {
          const { revision, values } = yield* load
          const current = values.get(key)
          if (current === undefined) return undefined
          const text =
            current._tag === "String"
              ? current.value
              : new TextDecoder().decode(
                  yield* Schema.decodeEffect(Schema.Uint8ArrayFromBase64)(
                    current.value,
                  ).pipe(Effect.mapError(() => error("modify"))),
                )
          const value = f(text)
          values.set(key, { _tag: "String", value })
          yield* client
            .update(
              workspaceId,
              connectionId,
              revision,
              Array.from(values.entries()),
            )
            .pipe(Effect.mapError(() => error("modify")))
          return value
        }),
        modifyUint8Array: Effect.fnUntraced(function* (key, f) {
          const { revision, values } = yield* load
          const current = values.get(key)
          if (current === undefined) return undefined
          const bytes =
            current._tag === "String"
              ? new TextEncoder().encode(current.value)
              : yield* Schema.decodeEffect(Schema.Uint8ArrayFromBase64)(
                  current.value,
                ).pipe(Effect.mapError(() => error("modifyUint8Array")))
          const value = f(bytes)
          const encoded = yield* Schema.encodeEffect(
            Schema.Uint8ArrayFromBase64,
          )(value).pipe(Effect.mapError(() => error("modifyUint8Array")))
          values.set(key, { _tag: "Bytes", value: encoded })
          yield* client
            .update(
              workspaceId,
              connectionId,
              revision,
              Array.from(values.entries()),
            )
            .pipe(Effect.mapError(() => error("modifyUint8Array")))
          return value
        }),
      })
    }),
  )

export const shardStateLayer = (workspaceId: string, connectionId: string) =>
  ShardStateStore.KVSLive.pipe(
    Layer.provide(keyValueLayer(workspaceId, connectionId)),
  )
