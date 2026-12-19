import { createHash } from "node:crypto"

export const imageByteLength = 10 * 1024 * 1024
export const unicodeText = () => `a${"😀漢字é🧭".repeat(30_000)}\ud800`
export const makeImage = () => {
  const image = new Uint8Array(imageByteLength)
  for (let index = 0; index < image.length; index++) image[index] = index % 251
  return image
}
export const historyEvidence = (
  history: ReadonlyArray<unknown>,
  image: Uint8Array,
  text: string,
) => {
  const serialized = JSON.stringify(history)
  const canonical = JSON.stringify(history, (_key, value: unknown) => {
    if (value === null || typeof value !== "object" || Array.isArray(value))
      return value
    return Object.fromEntries(
      Object.entries(value).sort(([left], [right]) =>
        left < right ? -1 : Number(left > right),
      ),
    )
  })
  return {
    messages: history.length,
    utf8Bytes: new TextEncoder().encode(serialized).length,
    sha256: createHash("sha256").update(canonical).digest("hex"),
    imageBytes: image.byteLength,
    imageSha256: createHash("sha256").update(image).digest("hex"),
    textSha256: createHash("sha256").update(text).digest("hex"),
    textCodeUnits: text.length,
  }
}
