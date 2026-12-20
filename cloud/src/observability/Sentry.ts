import { Option, Schema } from "effect"
import {
  CloudflareClient,
  createTransport,
  type ErrorEvent,
} from "@sentry/cloudflare"

// Deliberately no withSentry wrapper, global scope, or automatic integrations.
// This adapter never receives a Request, an environment, a Cause, or an Error.
const deadlineMs = 1_000
// Best effort per-isolate bound, not an account-wide quota.
let windowStart = 0
let captures = 0
// A strict HTTPS DSN subset, validated before the SDK can log a malformed value.
const Dsn = Schema.String.check(
  Schema.isPattern(
    /^https:\/\/[a-zA-Z0-9_]+@[a-zA-Z0-9](?:[a-zA-Z0-9.-]*[a-zA-Z0-9])?\/[0-9]+$/,
  ),
)
const decodeDsn = Schema.decodeUnknownOption(Dsn)

export const reportPublicDefect = (
  dsn: string | undefined,
  context: Pick<ExecutionContext, "waitUntil"> | undefined,
): void => {
  try {
    const incidentId = crypto.randomUUID().replaceAll("-", "")
    // This marker is local to the Worker logs, even when outgoing reporting is off.
    // Never pass the original Cause/Request/configuration into console or the SDK.
    console.error({
      event: "chad.public.defect",
      component: "public-worker",
      boundary: "fetch",
      error_code: "unexpected_defect",
      incident_id: incidentId,
    })
    if (!context || Option.isNone(decodeDsn(dsn))) return
    const now = Date.now()
    if (now - windowStart >= 60_000) {
      windowStart = now
      captures = 0
    }
    if (captures >= 8) return
    captures++
    const safeEvent = (): ErrorEvent => ({
      type: undefined,
      event_id: incidentId,
      level: "error",
      message: "Unexpected public Worker defect",
      tags: {
        boundary: "fetch",
        component: "public-worker",
        error_code: "unexpected_defect",
        incident_id: incidentId,
      },
      fingerprint: ["public-worker", "fetch", "unexpected_defect"],
    })
    const client = new CloudflareClient({
      dsn,
      integrations: [],
      stackParser: () => [],
      traceLifecycle: "static",
      tracePropagationTargets: [],
      attachStacktrace: false,
      dataCollection: {
        userInfo: false,
        cookies: false,
        httpHeaders: false,
        httpBodies: [],
        urlQueryParams: false,
        graphQL: { document: false, variables: false },
        genAI: { inputs: false, outputs: false },
        mcp: { inputs: false, outputs: false },
        databaseQueryData: false,
        queues: false,
        stackFrameVariables: false,
        frameContextLines: 0,
      },
      sendClientReports: false,
      beforeSendLog: () => null,
      beforeSendMetric: () => null,
      maxBreadcrumbs: 0,
      // Reconstruct, rather than scrub: even SDK-added context is discarded.
      beforeSend: (_event, hint) => {
        delete hint.attachments
        return safeEvent()
      },
      beforeSendTransaction: () => null,
      beforeBreadcrumb: () => null,
      transport: (options) =>
        createTransport(options, async (request) => {
          const response = await fetch(options.url, {
            method: "POST",
            body:
              typeof request.body === "string"
                ? request.body
                : new Uint8Array(request.body),
            signal: AbortSignal.timeout(deadlineMs),
            redirect: "error",
            credentials: "omit",
            referrerPolicy: "no-referrer",
          })
          // Status is enough; do not retain an unread/dripping response body.
          await response.body?.cancel()
          return { statusCode: response.status }
        }),
    })
    // Scope attachments become separate items after beforeSend. Rebuild the final
    // envelope as well, so SDK metadata or future item kinds cannot carry data.
    client.on("beforeEnvelope", (envelope) => {
      const hasEvent = envelope[1].some(([header]) => header.type === "event")
      envelope[0] = { event_id: incidentId }
      envelope[1] = hasEvent ? [[{ type: "event" }, safeEvent()]] : []
    })
    client.captureEvent(safeEvent())
    context.waitUntil(
      client
        .flush(deadlineMs)
        .catch(() => false)
        .finally(() => client.dispose()),
    )
  } catch {
    // Telemetry must never change the response or produce a second raw log.
  }
}
