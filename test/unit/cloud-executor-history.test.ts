import { Effect, Schema } from "effect"
import { Prompt } from "effect/ai"
import { expect, test } from "vitest"
import { imageLimit } from "../../src/daemon/Attachments.ts"
import * as HistoryCodec from "../../src/executor/HistoryCodec.ts"

test("an initial image at the native attachment limit survives bounded wire records without dropping bytes", async () => {
  const image = new Uint8Array(imageLimit)
  for (let index = 0; index < image.length; index++) image[index] = index % 251
  const message = Prompt.userMessage({
    content: [
      Prompt.textPart({ text: "a" + "😀".repeat(150000) + "\ud800" }),
      Prompt.filePart({
        mediaType: "image/png",
        fileName: "original-🖼️.png",
        data: image,
      }),
    ],
  })
  const original = await Effect.runPromise(
    Schema.encodeEffect(Schema.Array(Schema.toCodecJson(Prompt.Message)))([
      message,
    ]),
  )
  const encoded = await HistoryCodec.encode(original)
  expect(encoded.ok).toBe(true)
  if (!encoded.ok) throw new Error(encoded.reason)
  expect(encoded.value.length).toBeGreaterThan(100)
  expect(
    encoded.value.every(
      (record) =>
        new TextEncoder().encode(JSON.stringify(record)).length < 512 * 1024,
    ),
  ).toBe(true)
  const decoded = await HistoryCodec.decode(encoded.value)
  expect(decoded.ok).toBe(true)
  if (!decoded.ok) throw new Error(decoded.reason)
  expect(JSON.stringify(decoded.value) === JSON.stringify(original)).toBe(true)
  const restored = await Effect.runPromise(
    Schema.decodeUnknownEffect(
      Schema.Array(Schema.toCodecJson(Prompt.Message)),
    )(decoded.value),
  )
  const content = restored[0]?.content
  if (content === undefined || typeof content === "string") {
    throw new Error("image message was not restored")
  }
  const file = content.find((part) => part.type === "file")
  if (file?.type !== "file" || !(file.data instanceof Uint8Array)) {
    throw new Error("image bytes were not restored")
  }
  expect(file.data.length).toBe(imageLimit)
  expect(Buffer.compare(Buffer.from(file.data), Buffer.from(image))).toBe(0)
})

test("incomplete, reordered, or tampered history fragments cannot become a restored message", async () => {
  const encoded = await HistoryCodec.encode([{ text: "x".repeat(600000) }])
  if (!encoded.ok) throw new Error(encoded.reason)
  const first = encoded.value[0]
  if (typeof first !== "object" || first === null || !("_tag" in first)) {
    throw new Error("fixture did not produce a chunk")
  }
  const tampered = [
    { ...first, data: btoa("tampered") },
    ...encoded.value.slice(1),
  ]
  expect(await HistoryCodec.decode(tampered)).toEqual({
    ok: false,
    reason: "HashMismatch",
  })
  expect(await HistoryCodec.decode(encoded.value.slice(0, -1))).toEqual({
    ok: false,
    reason: "InvalidChunk",
  })
  expect(await HistoryCodec.decode([...encoded.value].reverse())).toEqual({
    ok: false,
    reason: "InvalidChunk",
  })
  const legacy = { text: "a" + "😀".repeat(100) }
  const text = JSON.stringify(legacy)
  const hash = Buffer.from(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)),
  ).toString("hex")
  expect(
    await HistoryCodec.decode([
      {
        _tag: "ChadHistoryChunk",
        version: 1,
        hash,
        part: 0,
        total: 2,
        data: text.slice(0, 10),
      },
      {
        _tag: "ChadHistoryChunk",
        version: 1,
        hash,
        part: 1,
        total: 2,
        data: text.slice(10),
      },
    ]),
  ).toEqual({ ok: true, value: [legacy] })
})
