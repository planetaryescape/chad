import {
  NodeClient,
  Scope,
  makeNodeTransport,
  type ErrorEvent,
} from "@sentry/node"
import * as http from "node:http"
import * as https from "node:https"
import { observability } from "../Timings.ts"
import {
  disabled,
  type Boundary,
  type Code,
  type Reporter,
} from "./Reporter.ts"

const boundaries = new Set<Boundary>([
  "daemon",
  "turn",
  "timer-rearm",
  "skill-hashes",
])
const codes = new Set<Code>(["defect", "internal"])

/** Rebuild, never redact. Even ambient SDK scopes/processors cannot add application data. */
export const safeEvent = (event: ErrorEvent): ErrorEvent | null => {
  const id = event.event_id
  const boundary = event.tags?.["boundary"] as Boundary
  const code = event.tags?.["code"] as Code
  if (
    !boundaries.has(boundary) ||
    !codes.has(code) ||
    typeof id !== "string" ||
    !/^[a-f0-9]{32}$/.test(id)
  )
    return null
  return {
    type: undefined,
    event_id: id,
    platform: "node",
    level: "error",
    message: "Chad internal incident",
    exception: {
      values: [
        { type: "ChadInternalIncident", value: "Chad internal incident" },
      ],
    },
    tags: { component: "native-daemon", boundary, code },
    fingerprint: ["chad-native", boundary, code],
  }
}

type Transport = ConstructorParameters<typeof NodeClient>[0]["transport"]

/** Per daemon; deliberately does not call Sentry.init, install handlers, or bind a global scope. */
export const make = (
  dsn: string | undefined,
  transport?: Transport,
): Reporter => {
  if (dsn === undefined || dsn.trim() === "") return disabled
  try {
    // Validate without SDK parsing: its invalid-DSN diagnostic includes the supplied value.
    const url = new URL(dsn)
    if (
      !/^https?:$/.test(url.protocol) ||
      !/^[a-zA-Z0-9_]+$/.test(url.username) ||
      url.password !== "" ||
      url.search !== "" ||
      url.hash !== "" ||
      !/^[a-zA-Z0-9.-]+$/.test(url.hostname) ||
      !/^\/(?:[a-zA-Z0-9_-]+\/)*[0-9]+$/.test(url.pathname)
    )
      return disabled
    let networkClosed = false
    const outstanding = new Set<() => void>()
    const nativeHttp = url.protocol === "https:" ? https : http
    const boundedTransport: Transport = (options) =>
      makeNodeTransport({
        ...options,
        httpModule: {
          request: (options, callback) => {
            // SDK event processing may finish after close has already returned.
            if (networkClosed) throw new Error("Incident reporter closed")
            let response: http.IncomingMessage | undefined
            const request = nativeHttp.request(options, (incoming) => {
              response = incoming
              incoming.once("end", release)
              incoming.once("close", release)
              incoming.once("error", destroy)
              // The SDK's cut-down Node interface omits explicit undefined on
              // statusCode; native IncomingMessage is its intended implementation.
              callback?.(
                incoming as Parameters<NonNullable<typeof callback>>[0],
              )
            })
            const release = () => {
              clearTimeout(timer)
              outstanding.delete(destroy)
            }
            const destroy = () => {
              release()
              response?.destroy()
              request.destroy()
            }
            // An absolute deadline, not the agent's inactivity timeout: headers
            // and a continuously dripping body must not keep a socket alive.
            const timer = setTimeout(destroy, observability.requestDeadlineMs)
            timer.unref()
            outstanding.add(destroy)
            request.once("error", destroy)
            request.once("close", () => {
              if (response === undefined) destroy()
            })
            return request
          },
        },
      })
    const client = new NodeClient({
      dsn: url.href,
      integrations: [],
      transport: transport ?? boundedTransport,
      transportOptions: { bufferSize: 8, keepAlive: false, proxy: false },
      stackParser: () => [],
      enableOpenTelemetrySetup: false,
      enableRuntimeChannelInjection: false,
      includeServerName: false,
      dataCollection: {
        userInfo: false,
        cookies: false,
        httpHeaders: false,
        httpBodies: [],
        urlQueryParams: false,
        genAI: { inputs: false, outputs: false },
        mcp: { inputs: false, outputs: false },
        graphQL: { document: false, variables: false },
      },
      sendClientReports: false,
      beforeSendLog: () => null,
      beforeSendMetric: () => null,
      _flushInterval: 0,
      tracePropagationTargets: [],
      profileSessionSampleRate: 0,
      includeLocalVariables: false,
      attachStacktrace: false,
      maxBreadcrumbs: 0,
      shutdownTimeout: observability.flushMs,
      beforeSend: (event, hint) => {
        delete hint.attachments
        return networkClosed ? null : safeEvent(event)
      },
    })
    // Serialization adds static SDK metadata after beforeSend; keep even the final envelope minimal.
    client.on("beforeEnvelope", (envelope) => {
      envelope[0] = {}
      for (let index = envelope[1].length - 1; index >= 0; index--) {
        const item = envelope[1][index]!
        const event =
          item[0].type === "event" ? safeEvent(item[1] as ErrorEvent) : null
        if (event === null) {
          envelope[1].splice(index, 1)
          continue
        }
        envelope[0] = { event_id: event.event_id }
        item[0] = { type: "event" }
        item[1] = event
      }
    })
    // No init: this client has no integrations or background/process-global lifecycle.
    const scope = new Scope()
    let closed = false
    let window = 0
    let count = 0
    return {
      capture: (boundary, code) => {
        if (closed || !boundaries.has(boundary) || !codes.has(code))
          return undefined
        try {
          const now = Date.now()
          if (now - window >= observability.rateWindowMs) {
            window = now
            count = 0
          }
          if (count >= 8) return undefined
          count++
          return client.captureEvent({ tags: { boundary, code } }, {}, scope)
        } catch {
          return undefined
        }
      },
      close: async () => {
        if (closed) return
        closed = true
        let timer: ReturnType<typeof setTimeout> | undefined
        try {
          await Promise.race([
            Promise.resolve(client.close(observability.flushMs)),
            new Promise<void>((resolve) => {
              timer = setTimeout(resolve, observability.flushMs)
            }),
          ])
        } catch {
          // Never log exporter failures: no recursion and no effect on daemon shutdown.
        } finally {
          if (timer !== undefined) clearTimeout(timer)
          networkClosed = true
          for (const destroy of outstanding) destroy()
        }
      },
    }
  } catch {
    return disabled
  }
}
