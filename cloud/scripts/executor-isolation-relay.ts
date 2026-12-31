import type { ClientRequest, IncomingMessage } from "node:http"
import type { RequestOptions } from "node:https"
import { Schema } from "effect"
import { ExecutionRef } from "../src/execution/Protocol.ts"
import { isolation } from "./executor-isolation-policy.ts"

const Identifier = Schema.NonEmptyString.check(Schema.isMaxLength(256))

const GET_PATHS = new Set([
  "/api/todos",
  "/api/notes",
  "/api/notes/get",
  "/api/catalog",
  "/api/activity/machine",
])

const POST_PATHS = new Set([
  "/api/machines/connect",
  "/api/machines/heartbeat",
  "/api/machines/capabilities",
  "/api/execution/work",
  "/api/execution/claim",
  "/api/execution/checkpoint",
  "/api/execution/complete",
  "/api/execution/interrupt",
  "/api/execution/reconcile",
  "/api/execution/attempt",
  "/api/execution/attempts",
  "/api/execution/snapshot",
  "/api/execution/controls",
  "/api/execution/acknowledge-control",
  "/api/execution/events",
  "/api/execution/tasks",
  "/api/execution/resets/list",
  "/api/execution/resets/peek",
  "/api/execution/resets/claim",
  "/api/connections/ingest",
  "/api/connections/resolve",
  "/api/connections/turns/admit",
  "/api/connections/turns/outcome",
  "/api/connections/current",
  "/api/connections/machine-context",
  "/api/connections/commands/claim",
  "/api/connections/commands/authorize",
  "/api/connections/commands/continue-secret",
  "/api/connections/commands/claim-reset",
  "/api/todos",
  "/api/todos/capture",
  "/api/todos/list",
  "/api/todos/edit",
  "/api/todos/set-status",
  "/api/todos/complete",
  "/api/todos/cancel",
  "/api/todos/triage",
  "/api/notes",
  "/api/notes/capture",
  "/api/notes/list",
  "/api/notes/get",
  "/api/notes/edit",
  "/api/notes/archive",
  "/api/notes/restore",
  "/api/metadata/get",
  "/api/metadata/list",
  "/api/metadata/set-handoff",
  "/api/catalog/get",
  "/api/catalog/query",
  "/api/catalog/neighborhood",
  "/api/catalog/project-create",
  "/api/catalog/project-edit",
  "/api/catalog/project-archive",
  "/api/catalog/project-restore",
  "/api/catalog/tag-create",
  "/api/catalog/tag-rename",
  "/api/catalog/project-attach",
  "/api/catalog/project-detach",
  "/api/catalog/tag-attach",
  "/api/catalog/tag-detach",
  "/api/catalog/relationship-attach",
  "/api/catalog/relationship-detach",
  "/api/catalog/legacy-map",
  "/api/catalog/legacy-unmap",
  "/api/cron/get",
  "/api/cron/list",
  "/api/cron/save",
  "/api/cron/remove",
  "/api/cron/retarget",
  "/api/cron/assigned",
  "/api/timers/resolve",
  "/api/timers/save",
  "/api/timers/cancel",
  "/api/timers/queue",
  "/api/timers/inspect",
  "/api/timers/list",
  "/api/admin/machine/status",
  "/api/admin/machine/drop-plugin",
  "/api/admin/machine/purge-timers",
  "/api/admin/machine/forget-connection",
  "/api/persistence/plugins/get",
  "/api/persistence/plugins/list",
  "/api/persistence/plugins/begin",
  "/api/persistence/plugins/put-chunk",
  "/api/persistence/plugins/commit",
  "/api/persistence/plugins/chunks",
  "/api/persistence/plugins/compare-and-set",
  "/api/persistence/notices/announce",
  "/api/persistence/notices/record-intent",
  "/api/persistence/notices/clear",
  "/api/persistence/notices/get",
  "/api/persistence/notices/list",
  "/api/persistence/notices/reserve",
  "/api/persistence/notices/acknowledge",
  "/api/persistence/connections/get",
  "/api/persistence/connections/update",
  "/api/persistence/connections/list",
  "/api/persistence/chat/enqueue",
  "/api/persistence/chat/get",
  "/api/persistence/chat/media/content",
  "/api/persistence/chat/post/upload",
])

const postUploadPath = "/api/persistence/chat/post/upload"
// Mirror only the transport boundary in persistence/ChatOperations.ts and
// ChatMediaStorage.ts: the desktop imports this source directly with Node,
// so it must not load the Worker service graph or its build-time .js specifiers.
const PostUpload = Schema.Struct({
  id: Identifier,
  execution: ExecutionRef,
  target: Schema.Struct({
    workspaceId: Identifier,
    connectionId: Identifier,
    threadId: Identifier,
    actorId: Identifier,
  }),
  index: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 9 })),
  file: Schema.Struct({
    name: Schema.NonEmptyString.check(Schema.isMaxLength(256)),
    contentType: Schema.NonEmptyString.check(Schema.isMaxLength(256)),
    media: Schema.Struct({
      sha256: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
      bytes: Schema.Int.check(
        Schema.isBetween({ minimum: 0, maximum: 25 * 1024 * 1024 }),
      ),
    }),
  }),
})
const parsePostUpload = Schema.decodeUnknownSync(
  Schema.fromJsonString(PostUpload),
  { onExcessProperty: "error" },
)

const forbiddenExactHeaders = new Set([
  "x-chad-client-id",
  "cookie",
  "origin",
  "proxy-authorization",
  "x-forwarded-host",
  "x-forwarded-for",
  "x-forwarded-proto",
  "forwarded",
  "via",
])

export interface RelayRequestInput {
  readonly method: string
  readonly url: string
  readonly headers: Readonly<Record<string, string | string[] | undefined>>
}

export type RelayDecision =
  | {
      readonly allow: true
      readonly target: string
      readonly method: "GET" | "POST"
      readonly headers: Readonly<Record<string, string>>
      readonly maxBodyBytes: number
      readonly bodyBytes?: number
    }
  | {
      readonly allow: false
      readonly status: number
      readonly reason: string
    }

const rejected = (status: number, reason: string): RelayDecision => ({
  allow: false,
  status,
  reason,
})

const headerValue = (headers: RelayRequestInput["headers"], name: string) => {
  const value = headers[name]
  return Array.isArray(value) ? value[0] : value
}

const hasControl = (text: string) => {
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index)
    if (code < 32 || code === 127) return true
  }
  return false
}

const parseTarget = (rawUrl: string) => {
  if (
    rawUrl.length === 0 ||
    rawUrl.length > 16_384 ||
    !rawUrl.startsWith("/") ||
    rawUrl.includes("#") ||
    rawUrl.includes("\\") ||
    hasControl(rawUrl)
  ) {
    return undefined
  }
  const index = rawUrl.indexOf("?")
  const path = index === -1 ? rawUrl : rawUrl.slice(0, index)
  const query = index === -1 ? "" : rawUrl.slice(index)
  if (
    path.length === 0 ||
    path.includes("//") ||
    path.includes("..") ||
    path.includes("%") ||
    query.length > 8192 ||
    hasControl(query)
  ) {
    return undefined
  }
  return { path, query }
}

export const decideRelayRequest = (input: RelayRequestInput): RelayDecision => {
  const method = input.method.toUpperCase()
  if (method !== "GET" && method !== "POST") {
    return rejected(405, "method_not_allowed")
  }
  const target = parseTarget(input.url)
  if (target === undefined) return rejected(400, "invalid_path")
  const allowed = method === "GET" ? GET_PATHS : POST_PATHS
  if (!allowed.has(target.path)) return rejected(403, "path_not_allowed")

  const headers: Record<string, string> = {}
  for (const key of Object.keys(input.headers)) {
    headers[key.toLowerCase()] = headerValue(input.headers, key) ?? ""
  }
  for (const key of Object.keys(headers)) {
    if (key.startsWith("cf-access-") || forbiddenExactHeaders.has(key)) {
      return rejected(403, "forbidden_header")
    }
  }
  const authorization = headers["authorization"]
  if (
    authorization === undefined ||
    !authorization.startsWith("Bearer ") ||
    authorization.length <= 7 ||
    authorization.length > 8192
  ) {
    return rejected(401, "unauthenticated")
  }
  const suppliedMachine = headers["x-chad-machine-id"]
  if (
    suppliedMachine !== undefined &&
    suppliedMachine.length > 0 &&
    suppliedMachine !== isolation.machineId
  ) {
    return rejected(403, "machine_identity_mismatch")
  }
  const accept = headers["accept"] ?? "application/json"
  if (accept.length > 1024) return rejected(400, "header_too_large")
  let maxBodyBytes = isolation.maxBodyBytes
  let bodyBytes: number | undefined
  const upload = target.path === postUploadPath
  if (method === "POST") {
    const contentType = headers["content-type"] ?? ""
    if (contentType.length > 1024) return rejected(400, "header_too_large")
    if (upload) {
      // Match the production binary handler, including its encoded header bound.
      if (contentType !== "application/octet-stream") {
        return rejected(415, "unsupported_media_type")
      }
      const mediaHeader = headers["x-chad-chat-media"]
      if (mediaHeader === undefined) return rejected(400, "invalid_input")
      if (new TextEncoder().encode(mediaHeader).byteLength > 32768) {
        return rejected(400, "header_too_large")
      }
      let input: typeof PostUpload.Type
      try {
        input = parsePostUpload(decodeURIComponent(mediaHeader))
      } catch {
        return rejected(400, "invalid_input")
      }
      if (input.execution.machine.machineId !== isolation.machineId) {
        return rejected(403, "machine_identity_mismatch")
      }
      bodyBytes = input.file.media.bytes
      maxBodyBytes = bodyBytes
    } else {
      const mediaType = contentType.split(";")[0]?.trim()
      if (mediaType?.toLowerCase() !== "application/json") {
        return rejected(415, "unsupported_media_type")
      }
    }
    const length = headers["content-length"]
    if (length !== undefined) {
      if (!/^[0-9]+$/.test(length)) return rejected(400, "invalid_length")
      if (bodyBytes !== undefined && length !== String(bodyBytes)) {
        return rejected(400, "invalid_length")
      }
      if (Number(length) > maxBodyBytes) {
        return rejected(413, "body_too_large")
      }
    }
  }
  const forwarded: Record<string, string> = {
    authorization,
    "x-chad-machine-id": isolation.machineId,
    accept,
  }
  if (headers["content-type"] !== undefined) {
    forwarded["content-type"] = headers["content-type"]
  }
  if (headers["content-length"] !== undefined) {
    forwarded["content-length"] = headers["content-length"]
  }
  if (upload && headers["x-chad-chat-media"] !== undefined) {
    forwarded["x-chad-chat-media"] = headers["x-chad-chat-media"]
  }
  for (const key of [
    "x-chad-execution",
    "x-chad-timer-scope",
    "x-chad-protocol-version",
  ]) {
    const value = headers[key]
    if (value === undefined) continue
    if (value.length > 16_384) return rejected(400, "header_too_large")
    forwarded[key] = value
  }
  const base = new URL(isolation.cloudOrigin)
  const targetUrl = `${base.origin}${target.path}${target.query}`
  let parsed: URL
  try {
    parsed = new URL(targetUrl)
  } catch {
    return rejected(400, "invalid_path")
  }
  if (
    parsed.origin !== base.origin ||
    parsed.pathname !== target.path ||
    parsed.search !== target.query
  ) {
    return rejected(400, "invalid_path")
  }
  forwarded["host"] = base.host
  return {
    allow: true,
    target: targetUrl,
    method,
    headers: forwarded,
    maxBodyBytes,
    ...(bodyBytes === undefined ? {} : { bodyBytes }),
  }
}

const caddyCertPath =
  "/home/guidefari/.local/share/caddy/certificates/acme-v02.api.letsencrypt.org-directory/chad.local.pxp.sh/chad.local.pxp.sh.crt"
const caddyKeyPath =
  "/home/guidefari/.local/share/caddy/certificates/acme-v02.api.letsencrypt.org-directory/chad.local.pxp.sh/chad.local.pxp.sh.key"

export const startRelay = async (
  options: {
    readonly host?: string
    readonly port?: number
    readonly certPath?: string
    readonly keyPath?: string
    /** Supplies the HTTPS transport; production uses Node's verified TLS request. */
    readonly upstreamRequest?: (
      target: string,
      options: RequestOptions,
      response: (message: IncomingMessage) => void,
    ) => ClientRequest
  } = {},
) => {
  const { createServer } = await import("node:https")
  const { readFileSync } = await import("node:fs")
  const { request } = await import("node:https")
  const server = createServer(
    {
      // The upload metadata alone may occupy 32 KiB, plus bounded auth headers.
      maxHeaderSize: 64 * 1024,
      cert: readFileSync(options.certPath ?? caddyCertPath),
      key: readFileSync(options.keyPath ?? caddyKeyPath),
    },
    (incoming, outgoing) => {
      const headers: Record<string, string | string[] | undefined> = {}
      for (const [key, value] of Object.entries(incoming.headers)) {
        headers[key] = value
      }
      const decision = decideRelayRequest({
        method: incoming.method ?? "",
        url: incoming.url ?? "",
        headers,
      })
      if (!decision.allow) {
        outgoing.writeHead(decision.status, {
          "content-type": "application/json",
          "cache-control": "no-store",
        })
        outgoing.end(JSON.stringify({ error: decision.reason }))
        return
      }
      const upstream = (options.upstreamRequest ?? request)(
        decision.target,
        {
          method: decision.method,
          headers: decision.headers,
          rejectUnauthorized: true,
        },
        (response) => {
          const responseHeaders: Record<string, string> = {}
          const contentType = response.headers["content-type"]
          if (typeof contentType === "string") {
            responseHeaders["content-type"] = contentType
          }
          if (
            new URL(decision.target).pathname ===
            "/api/persistence/chat/media/content"
          ) {
            for (const key of ["content-length", "x-chad-sha256"]) {
              const value = response.headers[key]
              if (typeof value === "string") responseHeaders[key] = value
            }
          }
          responseHeaders["cache-control"] = "no-store"
          outgoing.writeHead(response.statusCode ?? 502, responseHeaders)
          response.pipe(outgoing)
        },
      )
      let bodyRejected = false
      upstream.on("error", () => {
        if (bodyRejected || outgoing.writableEnded) return
        if (!outgoing.headersSent) {
          outgoing.writeHead(502, {
            "content-type": "application/json",
            "cache-control": "no-store",
          })
        }
        outgoing.end(JSON.stringify({ error: "upstream_unavailable" }))
      })
      let bytes = 0
      const rejectBody = (status: number, reason: string) => {
        bodyRejected = true
        upstream.destroy()
        if (!outgoing.headersSent) {
          outgoing.writeHead(status, {
            "content-type": "application/json",
            "cache-control": "no-store",
          })
        }
        outgoing.end(JSON.stringify({ error: reason }))
      }
      incoming.on("data", (chunk: Buffer) => {
        if (bodyRejected) return
        bytes += chunk.length
        if (bytes > decision.maxBodyBytes) {
          rejectBody(413, "body_too_large")
          return
        }
        if (!upstream.write(chunk)) incoming.pause()
      })
      upstream.on("drain", () => incoming.resume())
      incoming.on("end", () => {
        if (bodyRejected) return
        if (decision.bodyBytes !== undefined && bytes !== decision.bodyBytes) {
          rejectBody(400, "invalid_length")
          return
        }
        upstream.end()
      })
      incoming.on("aborted", () => upstream.destroy())
    },
  )
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(
      options.port ?? isolation.relay.port,
      options.host ?? isolation.relay.host,
      () => resolve(),
    )
  })
  return server
}

const invokedDirectly =
  typeof process !== "undefined" &&
  process.argv[1] !== undefined &&
  process.argv[1].endsWith("executor-isolation-relay.ts")

if (invokedDirectly) {
  startRelay().catch(() => {
    console.error("executor isolation relay failed to start")
    process.exitCode = 1
  })
}
