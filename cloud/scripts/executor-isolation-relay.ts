import { isolation } from "./executor-isolation-policy.ts"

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
  "/api/connections/commands/claim",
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
  "/api/persistence/notices/record-intent",
  "/api/persistence/notices/clear",
  "/api/persistence/notices/get",
  "/api/persistence/notices/list",
  "/api/persistence/notices/reserve",
  "/api/persistence/notices/acknowledge",
  "/api/persistence/connections/get",
  "/api/persistence/connections/update",
  "/api/persistence/connections/list",
])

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
  if (method === "POST") {
    const contentType = headers["content-type"] ?? ""
    if (contentType.length > 1024) return rejected(400, "header_too_large")
    const mediaType = contentType.split(";")[0]?.trim()
    if (mediaType?.toLowerCase() !== "application/json") {
      return rejected(415, "unsupported_media_type")
    }
    const length = headers["content-length"]
    if (length !== undefined) {
      if (!/^[0-9]+$/.test(length)) return rejected(400, "invalid_length")
      if (Number(length) > isolation.maxBodyBytes) {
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
  } = {},
) => {
  const { createServer } = await import("node:https")
  const { readFileSync } = await import("node:fs")
  const { request } = await import("node:https")
  const server = createServer(
    {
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
      const length = incoming.headers["content-length"]
      if (length !== undefined && Number(length) > isolation.maxBodyBytes) {
        outgoing.writeHead(413, {
          "content-type": "application/json",
          "cache-control": "no-store",
        })
        outgoing.end(JSON.stringify({ error: "body_too_large" }))
        return
      }
      const upstream = request(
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
          responseHeaders["cache-control"] = "no-store"
          outgoing.writeHead(response.statusCode ?? 502, responseHeaders)
          response.pipe(outgoing)
        },
      )
      upstream.on("error", () => {
        if (!outgoing.headersSent) {
          outgoing.writeHead(502, {
            "content-type": "application/json",
            "cache-control": "no-store",
          })
        }
        outgoing.end(JSON.stringify({ error: "upstream_unavailable" }))
      })
      let bytes = 0
      incoming.on("data", (chunk: Buffer) => {
        bytes += chunk.length
        if (bytes <= isolation.maxBodyBytes) return
        upstream.destroy()
        if (!outgoing.headersSent) {
          outgoing.writeHead(413, {
            "content-type": "application/json",
            "cache-control": "no-store",
          })
        }
        outgoing.end(JSON.stringify({ error: "body_too_large" }))
      })
      incoming.pipe(upstream)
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
