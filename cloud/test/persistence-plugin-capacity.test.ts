import { env } from "cloudflare:workers"
import { drizzle } from "drizzle-orm/d1"
import { Effect, Layer, Redacted, Schema } from "effect"
import { expect, it } from "vitest"
import {
  Authentication,
  AuthenticationError,
  type Credentials,
  type Principal,
} from "../src/auth/Authentication.ts"
import { makePersistenceHandler } from "../src/persistence/Http.ts"
import * as Live from "../src/persistence/Live.ts"
import * as M from "../src/persistence/Model.ts"
import {
  Chunk,
  PluginHead,
  PluginStore,
} from "../src/persistence/PluginStore.ts"
import { pluginChunks, pluginRecords } from "../src/persistence/schema.ts"
import { D1Binding } from "../src/storage/D1.ts"

const denied = () =>
  Effect.fail(new AuthenticationError({ reason: "unauthenticated" }))
const authorized = (credentials: Credentials) =>
  credentials.bearer !== undefined &&
  Redacted.value(credentials.bearer) === "fixture-only"
const auth = Layer.succeed(Authentication, {
  owner: (credentials) =>
    authorized(credentials)
      ? Effect.succeed({ _tag: "Owner" } satisfies Principal)
      : denied(),
  machine: (credentials) =>
    authorized(credentials) && credentials.machineId !== undefined
      ? Effect.succeed({
          _tag: "Machine",
          machineId: credentials.machineId,
        } satisfies Principal)
      : denied(),
  dashboard: () => denied(),
})
const layer = Layer.mergeAll(auth, Live.layer).pipe(
  Layer.provide(Layer.succeed(D1Binding, env.DB)),
)
const scope = {
  _tag: "Machine",
  workspaceId: "workspace",
  machineId: "desktop",
} satisfies M.Scope
const address = { scope, plugin: "sentry-alerts", key: "sentry/alerts/v2" }
const provenance = {
  sourceStore: "plugin_kv_sentry-alerts",
  sourceKey: address.key,
  sourceVersion: "v2",
  importId: null,
}
const digest = async (bytes: Uint8Array) =>
  Array.from(
    new Uint8Array(
      await crypto.subtle.digest("SHA-256", new Uint8Array(bytes)),
    ),
    (byte) => byte.toString(16).padStart(2, "0"),
  ).join("")
const Chunks = Schema.Struct({
  items: Schema.Array(Chunk),
  next: Schema.NullOr(Schema.Int),
})

it("round-trips a 1 MiB Unicode value through bounded HTTP chunks, publishes only complete CAS generations, and safely repeats a lost commit acknowledgement", async () => {
  const handle = await Effect.runPromise(
    makePersistenceHandler.pipe(Effect.provide(layer)),
  )
  const request = async (
    operation: string,
    input: unknown,
    machineId = "desktop",
    loseResponse = false,
  ) => {
    const response = await Effect.runPromise(
      handle(
        new Request(
          `https://chad.example/api/persistence/plugins/${operation}`,
          {
            method: "POST",
            headers: {
              authorization: "Bearer fixture-only",
              "x-chad-machine-id": machineId,
              "content-type": "application/json",
            },
            body: JSON.stringify(input),
          },
        ),
      ),
    )
    if (response === undefined) throw new Error("Expected plugin response")
    if (loseResponse) throw new Error("Fixture lost the committed response")
    const text = await response.text()
    expect(new TextEncoder().encode(text).length).toBeLessThan(2 * 1024 * 1024)
    const value: unknown = JSON.parse(text)
    return { status: response.status, value }
  }
  const stage = async (
    generation: string,
    expectedRevision: number,
    value: M.Payload | null,
  ) => {
    const serialized = await Effect.runPromise(M.encodePluginValue(value))
    const bytes = new TextEncoder().encode(serialized)
    const input = {
      ...address,
      generation,
      expectedRevision,
      byteLength: bytes.length,
      chunkCount: Math.ceil(bytes.length / M.PluginChunkBytes),
      sha256: await digest(bytes),
      provenance,
    }
    expect((await request("begin", input)).status).toBe(200)
    expect((await request("begin", input)).status).toBe(200)
    expect((await request("commit", { ...address, generation })).status).toBe(
      409,
    )
    for (let index = 0; index < input.chunkCount; index += 1) {
      const data = Schema.encodeSync(Schema.Uint8ArrayFromBase64)(
        bytes.slice(
          index * M.PluginChunkBytes,
          (index + 1) * M.PluginChunkBytes,
        ),
      )
      const upload = { ...address, generation, index, data }
      expect(
        new TextEncoder().encode(JSON.stringify(upload)).length,
      ).toBeLessThan(128 * 1024)
      expect((await request("put-chunk", upload)).status).toBe(200)
      if (index === 0)
        expect((await request("put-chunk", upload)).status).toBe(200)
    }
    return { ...address, generation }
  }
  const text =
    "😀é\u0000中".repeat(Math.floor((1024 * 1024) / 10)) +
    "x".repeat((1024 * 1024) % 10)
  expect(new TextEncoder().encode(text).length).toBe(1024 * 1024)
  const value: M.Payload = { _tag: "Json", content: text }
  const generation = await stage("unicode-generation", 0, value)
  expect((await request("get", address)).value).toBeNull()
  await expect(request("commit", generation, "desktop", true)).rejects.toThrow(
    "Fixture lost the committed response",
  )
  const retry = await request("commit", generation)
  expect(retry.status).toBe(200)
  const head = Schema.decodeUnknownSync(PluginHead)(retry.value)
  expect(head.revision).toBe(1)
  if (head.value?._tag !== "Chunked") throw new Error("Expected chunk manifest")
  const manifest = head.value
  const bytes = new Uint8Array(manifest.byteLength)
  let count = 0
  let after: number | undefined
  for (;;) {
    const response = await request("chunks", {
      ...generation,
      limit: 8,
      ...(after === undefined ? {} : { after }),
    })
    expect(response.status).toBe(200)
    const page = Schema.decodeUnknownSync(Chunks)(response.value)
    expect(page.items.length).toBeLessThanOrEqual(8)
    for (const chunk of page.items) {
      expect(chunk.index).toBe(count)
      const part = Schema.decodeUnknownSync(Schema.Uint8ArrayFromBase64)(
        chunk.data,
      )
      expect(part.length).toBeLessThanOrEqual(M.PluginChunkBytes)
      bytes.set(part, count * M.PluginChunkBytes)
      count += 1
    }
    if (page.next === null) break
    after = page.next
  }
  expect(count).toBe(manifest.chunkCount)
  expect(await digest(bytes)).toBe(manifest.sha256)
  expect(
    Schema.decodeUnknownSync(Schema.fromJsonString(M.Payload))(
      new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    ),
  ).toEqual(value)
  expect((await request("get", address, "laptop")).status).toBe(403)
  expect((await request("chunks", { ...generation, limit: 9 })).status).toBe(
    400,
  )
  expect(
    (await request("chunks", { ...generation, key: "foreign-key", limit: 8 }))
      .status,
  ).toBe(404)

  const left = await stage("writer-left", 1, { _tag: "Json", content: "left" })
  const right = await stage("writer-right", 1, {
    _tag: "Json",
    content: "right",
  })
  expect(
    Schema.decodeUnknownSync(PluginHead)((await request("get", address)).value),
  ).toEqual(head)
  const competitors = await Promise.all([
    request("commit", left),
    request("commit", right),
  ])
  expect(competitors.map((result) => result.status).sort()).toEqual([200, 409])
  const current = Schema.decodeUnknownSync(PluginHead)(
    (await request("get", address)).value,
  )
  expect(current.revision).toBe(2)
  expect(["left", "right"]).toContain(
    current.value?._tag === "Json" ? current.value.content : "",
  )
  expect(
    Schema.decodeUnknownSync(PluginHead)(
      (await request("commit", generation)).value,
    ),
  ).toEqual(head)
  expect(
    Schema.decodeUnknownSync(PluginHead)((await request("get", address)).value),
  ).toEqual(current)
  const persisted = await drizzle(env.DB).select().from(pluginRecords)
  expect(
    persisted.every(
      (row) => new TextEncoder().encode(row.value).length <= 65536,
    ),
  ).toBe(true)
  const physical = await drizzle(env.DB)
    .select({ data: pluginChunks.data })
    .from(pluginChunks)
    .limit(200)
  expect(
    physical.every(
      (row) => row.data.length <= 4 * Math.ceil(M.PluginChunkBytes / 3),
    ),
  ).toBe(true)
  const replacement = await stage("replacement-generation", 2, {
    _tag: "Json",
    content: "replacement",
  })
  expect((await request("commit", replacement)).status).toBe(200)
  expect((await request("chunks", { ...generation, limit: 8 })).status).toBe(
    404,
  )
  expect((await request("commit", generation)).status).toBe(404)
  expect(
    (
      await request("begin", {
        ...generation,
        expectedRevision: 0,
        byteLength: manifest.byteLength,
        chunkCount: manifest.chunkCount,
        sha256: manifest.sha256,
        provenance,
      })
    ).status,
  ).toBe(409)
  const final = Schema.decodeUnknownSync(PluginHead)(
    (await request("get", address)).value,
  )
  expect(final.revision).toBe(3)
  expect(final.value).toEqual({ _tag: "Json", content: "replacement" })
})

it("keeps logical direct-service CAS and byte payloads lossless without widening non-plugin record limits", async () => {
  let statements = 0
  const binding: D1Database = {
    prepare: (text) => {
      statements += 1
      return env.DB.prepare(text)
    },
    batch: <T>(queries: D1PreparedStatement[]) => env.DB.batch<T>(queries),
    exec: (text) => env.DB.exec(text),
    withSession: (constraint) => env.DB.withSession(constraint),
    dump: () => env.DB.dump(),
  }
  const counted = Live.layer.pipe(
    Layer.provide(Layer.succeed(D1Binding, binding)),
  )
  await Effect.runPromise(
    Effect.gen(function* () {
      const store = yield* PluginStore
      const source = new Uint8Array(1024 * 1024).map((_, index) => index % 256)
      const value: M.Payload = {
        _tag: "Bytes",
        base64: yield* Schema.encodeEffect(Schema.Uint8ArrayFromBase64)(source),
      }
      const mutation = { ...address, expectedRevision: 0, value, provenance }
      const first = yield* store.compareAndSet(mutation)
      expect(statements).toBeLessThanOrEqual(40)
      expect(first.value).toEqual(value)
      expect(
        (yield* store.compareAndSet(mutation).pipe(Effect.flip)).reason,
      ).toBe("conflict")
      const read = yield* store.get(address)
      expect(read).toEqual(first)
      if (read?.value?._tag !== "Bytes") throw new Error("Expected bytes")
      expect(
        yield* Schema.decodeEffect(Schema.Uint8ArrayFromBase64)(
          read.value.base64,
        ),
      ).toEqual(source)
      expect(
        (yield* store.list({ scope, plugin: address.plugin, limit: 50 })).items,
      ).toEqual([first])
      expect((yield* M.encode(value).pipe(Effect.flip)).reason).toBe(
        "invalid_input",
      )
      yield* store.compareAndSet({
        ...mutation,
        expectedRevision: 1,
        value: null,
      })
      expect((yield* store.get(address))?.value).toBeNull()
      expect(
        (yield* store
          .compareAndSet({
            ...mutation,
            value: { _tag: "Json", content: "stale" },
          })
          .pipe(Effect.flip)).reason,
      ).toBe("conflict")
    }).pipe(Effect.provide(counted)),
  )
})
