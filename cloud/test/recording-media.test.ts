import { applyD1Migrations } from "cloudflare:test"
import { env } from "cloudflare:workers"
import { Effect, Layer } from "effect"
import { beforeEach, expect, it } from "vitest"
import {
  RecordingBucket,
  RecordingMedia,
  type Upload,
} from "../src/recordings/Media.ts"
import { D1Binding } from "../src/storage/D1.ts"

const layer = RecordingMedia.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      Layer.succeed(D1Binding, env.RECORDINGS_DB),
      Layer.succeed(RecordingBucket, env.RECORDING_BUCKET),
    ),
  ),
)
const bytes = new TextEncoder().encode("original audio bytes")
const other = new TextEncoder().encode("different audio data")
const stream = (data: Uint8Array) =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(data)
      controller.close()
    },
  })
const hash = async (data: Uint8Array) =>
  Array.from(
    new Uint8Array(
      await crypto.subtle.digest("SHA-256", Uint8Array.from(data)),
    ),
  )
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("")
const input = async (data = bytes): Promise<Upload> => ({
  id: crypto.randomUUID(),
  sha256: await hash(data),
  bytes: data.byteLength,
  kind: "memo",
  createdAt: 1_800_000_000_000,
  contentType: "audio/mp4",
})
const run = <A, E>(effect: Effect.Effect<A, E, RecordingMedia>) =>
  Effect.runPromise(effect.pipe(Effect.provide(layer)))

beforeEach(async () => {
  await applyD1Migrations(env.RECORDINGS_DB, env.TEST_RECORDING_MIGRATIONS)
})

it("accepts a streamed conditional R2 put with a SHA-256 checksum", async () => {
  const recording = await input()
  const body = new FixedLengthStream(bytes.byteLength)
  const options = {
    onlyIf: { etagDoesNotMatch: "*" },
    sha256: recording.sha256,
    httpMetadata: { contentType: recording.contentType },
    customMetadata: { sha256: recording.sha256 },
  }
  const [object] = await Promise.all([
    env.RECORDING_BUCKET.put(
      `originals/${recording.id}`,
      body.readable,
      options,
    ),
    stream(bytes).pipeTo(body.writable),
  ])
  expect(object?.size).toBe(bytes.byteLength)
  expect(
    await env.RECORDING_BUCKET.put(`originals/${recording.id}`, bytes, options),
  ).toBeNull()
})

it("stores exact bytes, returns a stable receipt on replay, and never overwrites conflicts", async () => {
  const recording = await input()
  await run(
    Effect.gen(function* () {
      const media = yield* RecordingMedia
      const receipt = yield* media.upload(recording, stream(bytes))
      expect(receipt).toMatchObject({
        id: recording.id,
        sha256: recording.sha256,
        bytes: bytes.byteLength,
      })
      expect(receipt.backedUpAt).toBeGreaterThan(0)
      expect(yield* media.upload(recording, stream(bytes))).toEqual(receipt)
      const object = yield* media.content(recording.id)
      expect(
        new Uint8Array(yield* Effect.promise(() => object.arrayBuffer())),
      ).toEqual(bytes)
      expect(yield* media.get(recording.id)).toMatchObject(receipt)
      const differentHash = yield* Effect.promise(() => hash(other))
      expect(
        (yield* Effect.flip(
          media.upload({ ...recording, sha256: differentHash }, stream(other)),
        )).reason,
      ).toBe("conflict")
      expect(
        (yield* Effect.flip(
          media.upload(
            { ...recording, createdAt: recording.createdAt + 1 },
            stream(bytes),
          ),
        )).reason,
      ).toBe("conflict")
      const original = yield* media.content(recording.id)
      expect(
        new Uint8Array(yield* Effect.promise(() => original.arrayBuffer())),
      ).toEqual(bytes)
    }),
  )
})

it.each(["checksum", "short", "long"])(
  "does not commit %s failures",
  async (failure) => {
    const original = await input()
    const recording =
      failure === "checksum"
        ? { ...original, sha256: await hash(other) }
        : {
            ...original,
            bytes: bytes.byteLength + (failure === "short" ? 1 : -1),
          }
    await run(
      Effect.gen(function* () {
        const media = yield* RecordingMedia
        yield* Effect.flip(media.upload(recording, stream(bytes)))
        expect((yield* Effect.flip(media.get(recording.id))).reason).toBe(
          "not_found",
        )
        expect(
          yield* Effect.promise(() =>
            env.RECORDING_BUCKET.head(`originals/${recording.id}`),
          ),
        ).toBeNull()
      }),
    )
  },
)

it("commits an existing verified object after an interrupted upload reservation", async () => {
  const recording = await input()
  await env.RECORDINGS_DB.prepare(
    "INSERT INTO recordings (id, sha256, bytes, kind, created_at, content_type, state) VALUES (?, ?, ?, ?, ?, ?, 'uploading')",
  )
    .bind(
      recording.id,
      recording.sha256,
      recording.bytes,
      recording.kind,
      recording.createdAt,
      recording.contentType,
    )
    .run()
  await env.RECORDING_BUCKET.put(`originals/${recording.id}`, bytes, {
    sha256: recording.sha256,
    customMetadata: { sha256: recording.sha256 },
    httpMetadata: { contentType: recording.contentType },
    onlyIf: { etagDoesNotMatch: "*" },
  })
  await run(
    Effect.gen(function* () {
      const media = yield* RecordingMedia
      const receipt = yield* media.upload(recording, stream(bytes))
      expect(receipt).toMatchObject({
        id: recording.id,
        sha256: recording.sha256,
        bytes: recording.bytes,
      })
      const object = yield* media.content(recording.id)
      expect(
        new Uint8Array(yield* Effect.promise(() => object.arrayBuffer())),
      ).toEqual(bytes)
    }),
  )
})

it("keeps a tombstone on repeated deletion and refuses resurrection", async () => {
  const recording = await input()
  await run(
    Effect.gen(function* () {
      const media = yield* RecordingMedia
      yield* media.upload(recording, stream(bytes))
      yield* media.remove(recording.id)
      yield* media.remove(recording.id)
      expect((yield* Effect.flip(media.get(recording.id))).reason).toBe(
        "not_found",
      )
      expect(
        (yield* Effect.flip(media.upload(recording, stream(bytes)))).reason,
      ).toBe("conflict")
      expect(
        yield* Effect.promise(() =>
          env.RECORDING_BUCKET.head(`originals/${recording.id}`),
        ),
      ).toBeNull()
    }),
  )
})

it("pages all committed records without an arbitrary total cap", async () => {
  const recording = await input()
  const ids = Array.from(
    { length: 205 },
    (_, index) =>
      `00000000-0000-4000-8000-${index.toString(16).padStart(12, "0")}`,
  )
  for (const id of ids) {
    await env.RECORDINGS_DB.prepare(
      "INSERT INTO recordings (id, sha256, bytes, kind, created_at, content_type, state, backed_up_at) VALUES (?, ?, ?, ?, ?, ?, 'committed', ?)",
    )
      .bind(
        id,
        recording.sha256,
        recording.bytes,
        recording.kind,
        recording.createdAt,
        recording.contentType,
        recording.createdAt,
      )
      .run()
  }
  await run(
    Effect.gen(function* () {
      const media = yield* RecordingMedia
      const seen: string[] = []
      let after = ""
      do {
        const page = yield* media.list(after, 37)
        seen.push(...page.recordings.map((item) => item.id))
        if (page.next === null) break
        expect(page.next).not.toBe(after)
        after = page.next
      } while (seen.length <= ids.length)
      expect(seen).toEqual(ids)
    }),
  )
})
