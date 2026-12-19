import { createHash, randomUUID } from "node:crypto"
import { Effect, Layer, Schedule, Schema } from "effect"
import { KeyValueStore } from "effect/persistence"
import type { Config } from "./Config.ts"
import * as RemoteHttp from "./RemoteHttp.ts"
import type { CloudError } from "./Protocol.ts"

const Payload = Schema.Union([
  Schema.TaggedStruct("Json", { content: Schema.Json }),
  Schema.TaggedStruct("Bytes", { base64: Schema.String }),
])
const chunkBytes = 16384
const inlineBytes = 32768
const maxBytes = 8 * 1024 * 1024
const Manifest = Schema.TaggedStruct("Chunked", {
  generation: Schema.String,
  byteLength: Schema.Int.check(
    Schema.isBetween({ minimum: 1, maximum: maxBytes }),
  ),
  chunkCount: Schema.Int.check(
    Schema.isBetween({ minimum: 1, maximum: maxBytes / chunkBytes }),
  ),
  sha256: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
})
const Record = Schema.Struct({
  key: Schema.String,
  revision: Schema.Int,
  value: Schema.NullOr(Schema.Union([Payload, Manifest])),
  provenance: Schema.Struct({
    sourceStore: Schema.String,
    sourceKey: Schema.String,
    sourceVersion: Schema.String,
    importId: Schema.NullOr(Schema.String),
  }),
})
const Page = Schema.Struct({
  items: Schema.Array(Record).check(Schema.isMaxLength(50)),
  next: Schema.NullOr(Schema.String),
})
const Chunks = Schema.Struct({
  items: Schema.Array(
    Schema.Struct({
      index: Schema.Int,
      data: Schema.String.check(Schema.isMaxLength(21848)),
    }),
  ).check(Schema.isMaxLength(8)),
  next: Schema.NullOr(Schema.Int),
})
const retry = <A>(effect: Effect.Effect<A, CloudError>) =>
  effect.pipe(
    Effect.retry({
      times: 2,
      schedule: Schedule.exponential("100 millis"),
      while: (error) =>
        error.reason === "Transport" ||
        error.reason === "InvalidResponse" ||
        (error.reason === "Rejected" &&
          error.status !== undefined &&
          (error.status === 429 || error.status >= 500)),
    }),
  )

export const layer = (config: Config, workspaceId: string, plugin: string) =>
  Layer.effect(
    KeyValueStore.KeyValueStore,
    Effect.gen(function* () {
      const request = yield* RemoteHttp.make(config)
      const namespace = {
        scope: { _tag: "Machine", workspaceId, machineId: config.machineId },
        plugin,
      }
      const error = (method: string) =>
        new KeyValueStore.KeyValueStoreError({
          method,
          message: "Cloud plugin storage unavailable",
        })
      const getRecord = (key: string) =>
        request(
          "/api/persistence/plugins/get",
          {
            ...namespace,
            key,
          },
          Schema.NullOr(Record),
        ).pipe(retry)
      const write = Effect.fnUntraced(function* (
        key: string,
        previous: typeof Record.Type | null,
        value: typeof Payload.Type | null,
      ) {
        const provenance = {
          sourceStore: "machine-plugin",
          sourceKey: key,
          sourceVersion: "1",
          importId: null,
        }
        const encoded = new TextEncoder().encode(JSON.stringify(value))
        if (encoded.length > maxBytes) return yield* error("set")
        if (encoded.length <= inlineBytes || value === null)
          return yield* request(
            "/api/persistence/plugins/compare-and-set",
            {
              ...namespace,
              key,
              expectedRevision: previous?.revision ?? 0,
              value,
              provenance,
            },
            Record,
          )
        const generation = yield* Effect.sync(randomUUID)
        const chunkCount = Math.ceil(encoded.length / chunkBytes)
        const sha256 = createHash("sha256").update(encoded).digest("hex")
        const begun = yield* request(
          "/api/persistence/plugins/begin",
          {
            ...namespace,
            key,
            expectedRevision: previous?.revision ?? 0,
            generation,
            byteLength: encoded.length,
            chunkCount,
            sha256,
            provenance,
          },
          Schema.Struct({ generation: Schema.String }),
        ).pipe(retry)
        if (begun.generation !== generation) return yield* error("set")
        yield* Effect.forEach(
          Array.from({ length: chunkCount }, (_, index) => index),
          Effect.fnUntraced(function* (index) {
            const data = yield* Schema.encodeEffect(
              Schema.Uint8ArrayFromBase64,
            )(encoded.subarray(index * chunkBytes, (index + 1) * chunkBytes))
            yield* request(
              "/api/persistence/plugins/put-chunk",
              { ...namespace, key, generation, index, data },
              Schema.Null,
            ).pipe(retry)
          }),
          { concurrency: 4, discard: true },
        )
        const committed = yield* request(
          "/api/persistence/plugins/commit",
          { ...namespace, key, generation },
          Record,
        ).pipe(retry)
        if (
          committed.key !== key ||
          committed.revision !== (previous?.revision ?? 0) + 1 ||
          committed.value?._tag !== "Chunked" ||
          committed.value.generation !== generation ||
          committed.value.byteLength !== encoded.length ||
          committed.value.chunkCount !== chunkCount ||
          committed.value.sha256 !== sha256
        )
          return yield* error("set")
        return committed
      })
      const entries = Effect.gen(function* () {
        const values: Array<typeof Record.Type> = []
        const cursors = new Set<string>()
        let after: string | undefined
        for (;;) {
          const page = yield* request(
            "/api/persistence/plugins/list",
            {
              ...namespace,
              limit: 50,
              ...(after === undefined ? {} : { after }),
            },
            Page,
          )
          values.push(...page.items.filter((item) => item.value !== null))
          if (page.next === null) return values
          if (cursors.has(page.next)) return yield* error("keys")
          cursors.add(page.next)
          after = page.next
        }
      })
      const read = Effect.fnUntraced(function* (
        record: typeof Record.Type | null,
      ) {
        if (record === null || record.value === null) return undefined
        const value = record.value
        if (value._tag !== "Chunked") return value
        if (value.chunkCount !== Math.ceil(value.byteLength / chunkBytes))
          return yield* error("get")
        const encoded = new Uint8Array(value.byteLength)
        let index = 0
        let offset = 0
        let after: number | undefined
        for (;;) {
          const page = yield* request(
            "/api/persistence/plugins/chunks",
            {
              ...namespace,
              key: record.key,
              generation: value.generation,
              limit: 8,
              ...(after === undefined ? {} : { after }),
            },
            Chunks,
          ).pipe(retry)
          if (page.items.length === 0) return yield* error("get")
          for (const item of page.items) {
            if (item.index !== index || index >= value.chunkCount)
              return yield* error("get")
            const bytes = yield* Schema.decodeEffect(
              Schema.Uint8ArrayFromBase64,
            )(item.data)
            if (
              bytes.length !== Math.min(chunkBytes, value.byteLength - offset)
            )
              return yield* error("get")
            encoded.set(bytes, offset)
            offset += bytes.length
            index++
          }
          if (page.next === null) break
          if (page.next !== index - 1 || index >= value.chunkCount)
            return yield* error("get")
          after = page.next
        }
        if (
          index !== value.chunkCount ||
          offset !== value.byteLength ||
          createHash("sha256").update(encoded).digest("hex") !== value.sha256
        )
          return yield* error("get")
        const text = yield* Effect.try({
          try: () => new TextDecoder("utf-8", { fatal: true }).decode(encoded),
          catch: () => error("get"),
        })
        return yield* Schema.decodeEffect(Schema.fromJsonString(Payload))(text)
      })
      const bytes = Effect.fnUntraced(function* (
        value: typeof Payload.Type | undefined,
      ) {
        if (value === undefined) return undefined
        if (value._tag === "Bytes")
          return yield* Schema.decodeEffect(Schema.Uint8ArrayFromBase64)(
            value.base64,
          )
        if (typeof value.content !== "string") return yield* error("get")
        return new TextEncoder().encode(value.content)
      })
      const getUint8Array = (key: string) =>
        getRecord(key).pipe(
          Effect.flatMap(read),
          Effect.flatMap(bytes),
          Effect.mapError(() => error("getUint8Array")),
        )
      const string = Effect.fnUntraced(function* (
        value: typeof Payload.Type | undefined,
      ) {
        if (value === undefined) return undefined
        if (value._tag === "Json") {
          if (typeof value.content !== "string") return yield* error("get")
          return value.content
        }
        return new TextDecoder().decode(yield* bytes(value))
      })
      const get = (key: string) =>
        getRecord(key).pipe(
          Effect.flatMap(read),
          Effect.flatMap(string),
          Effect.mapError(() => error("get")),
        )
      const payload = Effect.fnUntraced(function* (value: string | Uint8Array) {
        if (typeof value === "string")
          return Payload.members[0].make({ content: value })
        return Payload.members[1].make({
          base64: yield* Schema.encodeEffect(Schema.Uint8ArrayFromBase64)(
            value,
          ),
        })
      })
      const modify = Effect.fnUntraced(
        function* <A extends string | Uint8Array, E>(
          key: string,
          decode: (
            value: typeof Payload.Type | undefined,
          ) => Effect.Effect<A | undefined, E>,
          f: (value: A) => A,
        ) {
          const previous = yield* getRecord(key)
          const value = yield* decode(yield* read(previous))
          if (value === undefined) return undefined
          const next = f(value)
          yield* write(key, previous, yield* payload(next))
          return next
        },
        Effect.mapError(() => error("modify")),
      )
      const remove = Effect.fnUntraced(
        function* (key: string) {
          const previous = yield* getRecord(key)
          if (previous !== null && previous.value !== null)
            yield* write(key, previous, null)
        },
        Effect.mapError(() => error("remove")),
      )
      return KeyValueStore.make({
        get,
        getUint8Array,
        set: Effect.fnUntraced(
          function* (key, value) {
            const previous = yield* getRecord(key)
            yield* write(key, previous, yield* payload(value))
          },
          Effect.mapError(() => error("set")),
        ),
        remove,
        keys: entries.pipe(
          Effect.map((items) => items.map((item) => item.key)),
          Effect.mapError(() => error("keys")),
        ),
        size: entries.pipe(
          Effect.map((items) => items.length),
          Effect.mapError(() => error("size")),
        ),
        clear: entries.pipe(
          Effect.flatMap((items) =>
            Effect.forEach(items, (item) => remove(item.key), {
              discard: true,
            }),
          ),
          Effect.mapError(() => error("clear")),
        ),
        clearPrefix: (prefix) =>
          entries.pipe(
            Effect.flatMap((items) =>
              Effect.forEach(
                items.filter((item) => item.key.startsWith(prefix)),
                (item) => remove(item.key),
                { discard: true },
              ),
            ),
            Effect.mapError(() => error("clearPrefix")),
          ),
        modify: (key, f) => modify(key, string, f),
        modifyUint8Array: (key, f) => modify(key, bytes, f),
      })
    }),
  )
