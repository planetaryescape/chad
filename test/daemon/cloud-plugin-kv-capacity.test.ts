import { createHash } from "node:crypto"
import { createServer } from "node:http"
import { Effect, Exit, Layer, Redacted, Schema } from "effect"
import { FetchHttpClient } from "effect/http"
import { KeyValueStore } from "effect/persistence"
import { expect, onTestFinished, test } from "vitest"
import * as PluginKV from "../../src/executor/PluginKV.ts"
import type { Config } from "../../src/executor/Config.ts"

const Input = Schema.Struct({
  scope: Schema.TaggedStruct("Machine", {
    workspaceId: Schema.String,
    machineId: Schema.String,
  }),
  plugin: Schema.String,
  key: Schema.optionalKey(Schema.String),
  generation: Schema.optionalKey(Schema.String),
  expectedRevision: Schema.optionalKey(Schema.Int),
  byteLength: Schema.optionalKey(Schema.Int),
  chunkCount: Schema.optionalKey(Schema.Int),
  sha256: Schema.optionalKey(Schema.String),
  index: Schema.optionalKey(Schema.Int),
  data: Schema.optionalKey(Schema.String),
  after: Schema.optionalKey(Schema.Union([Schema.String, Schema.Int])),
  limit: Schema.optionalKey(Schema.Int),
  value: Schema.optionalKey(Schema.Json),
  provenance: Schema.optionalKey(Schema.Json),
})
type Head = {
  key: string
  revision: number
  value: Schema.Json
  provenance: Schema.Json
}
type Upload = {
  key: string
  expectedRevision: number
  manifest: {
    _tag: "Chunked"
    generation: string
    byteLength: number
    chunkCount: number
    sha256: string
  }
  provenance: Schema.Json
  chunks: Map<number, string>
  committed?: Head
}

const fixture = async () => {
  const heads = new Map<string, Head>()
  const uploads = new Map<string, Upload>()
  const expiredGenerations = new Set<string>()
  const begins: Array<string> = []
  const chunkWrites: Array<string> = []
  const commits: Array<string> = []
  const requests: Array<{ path: string; bytes: number }> = []
  const faults = {
    loseCommitAck: false,
    loseBeginAck: false,
    loseChunkAck: false,
    conflict: false,
    corrupt: false,
    truncate: false,
    wrongLength: false,
    expireAfterPage: false,
  }
  const server = createServer(async (request, response) => {
    const chunks: Array<Buffer> = []
    for await (const chunk of request) chunks.push(Buffer.from(chunk))
    const encoded = Buffer.concat(chunks)
    const path = request.url ?? ""
    requests.push({ path, bytes: encoded.length })
    expect(encoded.length).toBeLessThanOrEqual(128 * 1024)
    expect(request.headers.authorization).toBe("Bearer fixture-machine-token")
    const input = Schema.decodeSync(Schema.fromJsonString(Input))(
      encoded.toString(),
    )
    expect(input.scope).toEqual({
      _tag: "Machine",
      workspaceId: "workspace",
      machineId: "machine",
    })
    expect(input.plugin).toBe("custom")
    const respond = (body: unknown, status = 200) => {
      const encoded = JSON.stringify(body)
      expect(Buffer.byteLength(encoded)).toBeLessThan(2 * 1024 * 1024)
      response.writeHead(status, { "content-type": "application/json" })
      response.end(encoded)
    }
    if (path.endsWith("/list")) {
      expect(input.limit).toBe(50)
      const items = [...heads.values()]
        .sort((a, b) => Buffer.compare(Buffer.from(a.key), Buffer.from(b.key)))
        .filter(
          (head) =>
            typeof input.after !== "string" ||
            Buffer.compare(Buffer.from(head.key), Buffer.from(input.after)) > 0,
        )
      const page = items.slice(0, 50)
      respond({
        items: page,
        next: items.length > 50 ? page.at(-1)?.key : null,
      })
      return
    }
    if (input.key === undefined) throw new Error("missing key")
    const previous = heads.get(input.key)
    if (path.endsWith("/get")) {
      respond(previous ?? null)
      return
    }
    if (path.endsWith("/compare-and-set")) {
      if (
        (previous?.revision ?? 0) !== input.expectedRevision ||
        faults.conflict
      ) {
        respond(null, 409)
        return
      }
      const head: Head = {
        key: input.key,
        revision: (previous?.revision ?? 0) + 1,
        value: input.value ?? null,
        provenance: input.provenance ?? null,
      }
      heads.set(input.key, head)
      respond(head)
      return
    }
    if (input.generation === undefined) throw new Error("missing generation")
    if (expiredGenerations.has(input.generation)) {
      respond(null, 404)
      return
    }
    if (path.endsWith("/begin")) {
      if (
        input.expectedRevision === undefined ||
        input.byteLength === undefined ||
        input.chunkCount === undefined ||
        input.sha256 === undefined
      )
        throw new Error("missing manifest")
      begins.push(input.generation)
      const upload: Upload = {
        key: input.key,
        expectedRevision: input.expectedRevision,
        manifest: {
          _tag: "Chunked",
          generation: input.generation,
          byteLength: input.byteLength,
          chunkCount: input.chunkCount,
          sha256: input.sha256,
        },
        provenance: input.provenance ?? null,
        chunks: new Map(),
      }
      const existing = uploads.get(input.generation)
      if (existing === undefined) uploads.set(input.generation, upload)
      else {
        expect(existing.manifest).toEqual(upload.manifest)
        expect(existing.expectedRevision).toBe(upload.expectedRevision)
        expect(existing.provenance).toEqual(upload.provenance)
      }
      if (faults.loseBeginAck) {
        faults.loseBeginAck = false
        response.destroy()
        return
      }
      respond({ generation: input.generation })
      return
    }
    const upload = uploads.get(input.generation)
    if (upload === undefined || upload.key !== input.key)
      throw new Error("missing upload")
    if (path.endsWith("/put-chunk")) {
      if (input.index === undefined || input.data === undefined)
        throw new Error("missing chunk")
      expect(Buffer.from(input.data, "base64").length).toBeLessThanOrEqual(
        16384,
      )
      chunkWrites.push(`${input.generation}/${input.index}`)
      const existing = upload.chunks.get(input.index)
      if (existing !== undefined) expect(existing).toBe(input.data)
      upload.chunks.set(input.index, input.data)
      if (faults.loseChunkAck) {
        faults.loseChunkAck = false
        response.destroy()
        return
      }
      respond(null)
      return
    }
    if (path.endsWith("/commit")) {
      commits.push(input.generation)
      if (upload.committed === undefined) {
        if (
          upload.expectedRevision !== (previous?.revision ?? 0) ||
          faults.conflict
        ) {
          respond(null, 409)
          return
        }
        const bytes = Buffer.concat(
          [...upload.chunks.entries()]
            .sort(([a], [b]) => a - b)
            .map(([, data]) => Buffer.from(data, "base64")),
        )
        expect(upload.chunks.size).toBe(upload.manifest.chunkCount)
        expect(bytes.length).toBe(upload.manifest.byteLength)
        expect(createHash("sha256").update(bytes).digest("hex")).toBe(
          upload.manifest.sha256,
        )
        upload.committed = {
          key: input.key,
          revision: (previous?.revision ?? 0) + 1,
          value: upload.manifest,
          provenance: upload.provenance,
        }
        heads.set(input.key, upload.committed)
      }
      if (faults.loseCommitAck) {
        faults.loseCommitAck = false
        response.destroy()
        return
      }
      respond(upload.committed)
      return
    }
    if (path.endsWith("/chunks")) {
      expect(input.limit).toBe(8)
      const after = typeof input.after === "number" ? input.after : -1
      const items = [...upload.chunks.entries()]
        .sort(([a], [b]) => a - b)
        .filter(([index]) => index > after)
        .slice(0, 8)
        .map(([index, data]) => ({
          index,
          data: faults.corrupt
            ? Buffer.alloc(Buffer.from(data, "base64").length).toString(
                "base64",
              )
            : data,
        }))
      if (faults.wrongLength && items[0] !== undefined) items[0].data = "AA=="
      if (faults.expireAfterPage && after === -1 && previous !== undefined) {
        expiredGenerations.add(input.generation)
        heads.set(input.key, {
          ...previous,
          revision: previous.revision + 2,
          value: { _tag: "Json", content: "replacement-current-value" },
        })
      }
      respond({
        items,
        next:
          !faults.truncate && after + items.length + 1 < upload.chunks.size
            ? items.at(-1)?.index
            : null,
      })
      return
    }
    throw new Error("unexpected route")
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  onTestFinished(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections()
        server.close(() => resolve())
      }),
  )
  const address = server.address()
  if (address === null || typeof address === "string")
    throw new Error("no fixture address")
  const config: Config = {
    url: `http://127.0.0.1:${address.port}`,
    machineId: "machine",
    token: Redacted.make("fixture-machine-token"),
  }
  const run = <A, E>(
    effect: Effect.Effect<A, E, KeyValueStore.KeyValueStore>,
  ) =>
    Effect.runPromise(
      effect.pipe(
        Effect.provide(
          PluginKV.layer(config, "workspace", "custom").pipe(
            Layer.provideMerge(FetchHttpClient.layer),
          ),
        ),
        Effect.scoped,
      ),
    )
  return {
    run,
    heads,
    faults,
    commits,
    requests,
    begins,
    chunkWrites,
    expiredGenerations,
  }
}

test("remote plugin KV preserves MiB strings and bytes with bounded transport and one logical commit after a lost acknowledgement", async () => {
  const cloud = await fixture()
  await cloud.run(
    Effect.gen(function* () {
      const store = yield* KeyValueStore.KeyValueStore
      const text = "\ud800🙂漢\0".repeat(Math.floor((1024 * 1024) / 5)) + "!"
      const bytes = Uint8Array.from({ length: 1024 * 1024 }, (_, i) => i % 256)
      cloud.faults.loseBeginAck = true
      cloud.faults.loseChunkAck = true
      yield* store.set("text", text)
      expect(cloud.begins).toHaveLength(2)
      expect(cloud.begins[0]).toBe(cloud.begins[1])
      expect(new Set(cloud.chunkWrites).size).toBe(cloud.chunkWrites.length - 1)
      expect(yield* store.get("text")).toBe(text)
      expect(yield* store.getUint8Array("text")).toEqual(
        new TextEncoder().encode(text),
      )
      cloud.faults.loseCommitAck = true
      let calls = 0
      expect(
        yield* store.modify("text", (value) => {
          calls++
          expect(value).toBe(text)
          return value + "modified"
        }),
      ).toBe(text + "modified")
      expect(calls).toBe(1)
      expect(cloud.commits.at(-1)).toBe(cloud.commits.at(-2))
      expect(cloud.heads.get("text")?.revision).toBe(2)
      expect(yield* store.get("text")).toBe(text + "modified")
      yield* store.set("bytes", bytes)
      expect(yield* store.getUint8Array("bytes")).toEqual(bytes)
      expect(
        yield* store.modifyUint8Array("bytes", (value) => value.reverse()),
      ).toEqual(bytes.slice().reverse())
      expect(yield* store.getUint8Array("bytes")).toEqual(
        bytes.slice().reverse(),
      )
      const head = cloud.heads.get("text")
      if (head === undefined) throw new Error("missing head")
      for (let index = 0; index < 47; index++) {
        const key = `seed-${index.toString().padStart(2, "0")}`
        cloud.heads.set(key, { ...head, key })
      }
      for (const key of [
        "\uE000",
        ...Array.from(
          { length: 50 },
          (_, index) => `🙂${index.toString().padStart(2, "0")}`,
        ),
        "\u{10ffff}",
      ])
        cloud.heads.set(key, { ...head, key })
      const start = cloud.requests.length
      expect(yield* store.keys).toEqual(
        [...cloud.heads.keys()].sort((a, b) =>
          Buffer.compare(Buffer.from(a), Buffer.from(b)),
        ),
      )
      expect(yield* store.size).toBe(101)
      expect(cloud.requests.slice(start)).toHaveLength(6)
      expect(
        cloud.requests.slice(start).every(({ path }) => path.endsWith("/list")),
      ).toBe(true)
      yield* store.clearPrefix("seed-")
      yield* store.remove("text")
      expect(yield* store.get("text")).toBeUndefined()
      yield* store.set("text", "\ud800")
      expect(cloud.heads.get("text")?.revision).toBe(4)
      expect(yield* store.get("text")).toBe("\ud800")
      yield* store.clear
      expect(yield* store.size).toBe(0)
    }),
  )
})

test("remote plugin KV rejects corrupt or incomplete generations and never replays a conflicting modify callback", async () => {
  const cloud = await fixture()
  await cloud.run(
    Effect.gen(function* () {
      const store = yield* KeyValueStore.KeyValueStore
      const text = "private-value".repeat(16384)
      yield* store.set("text", text)
      const faults: Array<"corrupt" | "truncate" | "wrongLength"> = [
        "corrupt",
        "truncate",
        "wrongLength",
      ]
      for (const fault of faults) {
        cloud.faults[fault] = true
        const result = yield* Effect.exit(store.get("text"))
        expect(Exit.isFailure(result)).toBe(true)
        expect(JSON.stringify(result)).not.toContain("private-value")
        cloud.faults[fault] = false
      }
      cloud.faults.conflict = true
      let calls = 0
      const result = yield* Effect.exit(
        store.modify("text", (value) => {
          calls++
          return value + "changed"
        }),
      )
      expect(Exit.isFailure(result)).toBe(true)
      expect(calls).toBe(1)
      expect(cloud.heads.get("text")?.revision).toBe(1)
      expect(yield* store.get("text")).toBe(text)
    }),
  )
})

test("remote plugin KV fails an expired pinned read without substituting the current head or replaying modify", async () => {
  const cloud = await fixture()
  await cloud.run(
    Effect.gen(function* () {
      const store = yield* KeyValueStore.KeyValueStore
      yield* store.set("text", "private-pinned-value".repeat(16384))
      const pinned = cloud.heads.get("text")
      if (pinned === undefined) throw new Error("missing pinned head")
      cloud.faults.expireAfterPage = true
      let calls = 0
      const operations = [
        store.get("text"),
        store.modify("text", (value) => {
          calls++
          return value + "modified"
        }),
      ]
      for (const operation of operations) {
        cloud.heads.set("text", pinned)
        cloud.expiredGenerations.clear()
        const start = cloud.requests.length
        const result = yield* Effect.exit(operation)
        expect(Exit.isFailure(result)).toBe(true)
        expect(JSON.stringify(result)).toContain("KeyValueStoreError")
        expect(JSON.stringify(result)).not.toContain("private-pinned-value")
        expect(cloud.requests.slice(start).map(({ path }) => path)).toEqual([
          "/api/persistence/plugins/get",
          "/api/persistence/plugins/chunks",
          "/api/persistence/plugins/chunks",
        ])
        expect(cloud.expiredGenerations.size).toBe(1)
        expect(calls).toBe(0)
        expect(cloud.begins).toHaveLength(1)
        expect(cloud.commits).toHaveLength(1)
        expect(yield* store.get("text")).toBe("replacement-current-value")
      }
    }),
  )
})
