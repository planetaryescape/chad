export type Json =
  | null
  | boolean
  | number
  | string
  | ReadonlyArray<Json>
  | { readonly [key: string]: Json }

export interface HistoryChunk {
  readonly _tag: "ChadHistoryChunk"
  readonly version: 1 | 2
  readonly hash: string
  readonly part: number
  readonly total: number
  readonly data: string
}

type Failure = {
  readonly ok: false
  readonly reason:
    "InvalidChunk" | "HashMismatch" | "InvalidJson" | "HashUnavailable"
}

type Result<A> = { readonly ok: true; readonly value: A } | Failure

export const canonicalJson = (value: Json): string => {
  if (value === null || typeof value !== "object") return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`
  return `{${Object.entries(value)
    .sort(([left], [right]) => {
      if (left === right) return 0
      return left < right ? -1 : 1
    })
    .map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`)
    .join(",")}}`
}

const digest = async (text: string): Promise<Result<string>> => {
  try {
    const bytes = await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(text),
    )
    return {
      ok: true,
      value: Array.from(new Uint8Array(bytes), (byte) =>
        byte.toString(16).padStart(2, "0"),
      ).join(""),
    }
  } catch {
    return { ok: false, reason: "HashUnavailable" }
  }
}

export const encode = async (
  messages: ReadonlyArray<Json>,
): Promise<Result<ReadonlyArray<Json>>> => {
  const encoded: Array<Json> = []
  for (const message of messages) {
    const text = JSON.stringify(message)
    if (new TextEncoder().encode(text).length <= 384 * 1024) {
      encoded.push(message)
      continue
    }
    const hash = await digest(text)
    if (!hash.ok) return hash
    const bytes = new TextEncoder().encode(text)
    const total = Math.ceil(bytes.length / 49152)
    for (let part = 0; part < total; part++) {
      encoded.push({
        _tag: "ChadHistoryChunk",
        version: 2,
        hash: hash.value,
        part,
        total,
        data: btoa(
          String.fromCharCode(
            ...bytes.subarray(part * 49152, (part + 1) * 49152),
          ),
        ),
      })
    }
  }
  return { ok: true, value: encoded }
}

export const decode = async (
  messages: ReadonlyArray<Json>,
): Promise<Result<ReadonlyArray<unknown>>> => {
  const decoded: Array<unknown> = []
  let pending:
    | {
        readonly hash: string
        readonly version: 1 | 2
        readonly total: number
        readonly data: Array<string>
      }
    | undefined
  for (const message of messages) {
    if (
      typeof message !== "object" ||
      message === null ||
      !("_tag" in message) ||
      message._tag !== "ChadHistoryChunk"
    ) {
      if (pending !== undefined) return { ok: false, reason: "InvalidChunk" }
      decoded.push(message)
      continue
    }
    if (
      !("version" in message) ||
      (message.version !== 1 && message.version !== 2) ||
      !("hash" in message) ||
      typeof message.hash !== "string" ||
      !/^[a-f0-9]{64}$/.test(message.hash) ||
      !("part" in message) ||
      typeof message.part !== "number" ||
      !Number.isSafeInteger(message.part) ||
      message.part < 0 ||
      !("total" in message) ||
      typeof message.total !== "number" ||
      !Number.isSafeInteger(message.total) ||
      message.total < 1 ||
      !("data" in message) ||
      typeof message.data !== "string" ||
      message.data.length > 65536
    ) {
      return { ok: false, reason: "InvalidChunk" }
    }
    if (pending === undefined) {
      if (message.part !== 0) return { ok: false, reason: "InvalidChunk" }
      pending = {
        hash: message.hash,
        version: message.version,
        total: message.total,
        data: [],
      }
    }
    if (
      pending.hash !== message.hash ||
      pending.version !== message.version ||
      pending.total !== message.total ||
      message.part !== pending.data.length ||
      message.part >= message.total
    ) {
      return { ok: false, reason: "InvalidChunk" }
    }
    pending.data.push(message.data)
    if (pending.data.length !== pending.total) continue
    let text: string
    if (pending.version === 1) {
      text = pending.data.join("")
    } else {
      try {
        const chunks = pending.data.map((part) => {
          if (
            !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(
              part,
            )
          ) {
            throw new Error("Invalid base64")
          }
          const binary = atob(part)
          return Uint8Array.from(binary, (character) => character.charCodeAt(0))
        })
        const bytes = new Uint8Array(
          chunks.reduce((size, chunk) => size + chunk.length, 0),
        )
        let offset = 0
        for (const chunk of chunks) {
          bytes.set(chunk, offset)
          offset += chunk.length
        }
        text = new TextDecoder("utf-8", { fatal: true }).decode(bytes)
      } catch {
        return { ok: false, reason: "InvalidChunk" }
      }
    }
    const hash = await digest(text)
    if (!hash.ok) return hash
    if (hash.value !== pending.hash)
      return { ok: false, reason: "HashMismatch" }
    try {
      const value: unknown = JSON.parse(text)
      decoded.push(value)
    } catch {
      return { ok: false, reason: "InvalidJson" }
    }
    pending = undefined
  }
  if (pending !== undefined) return { ok: false, reason: "InvalidChunk" }
  return { ok: true, value: decoded }
}
