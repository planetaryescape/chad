import type { WorkerObservability } from "@alchemy.run/cloudflare/Workers"

// Preserve existing provider logging, with the existing full head sampling.
// Native Cloudflare logs are NOT covered by the external Sentry allowlist:
// invocation metadata includes URLs/headers; generated runtime logs may render
// Causes. Query redaction helps but does not remove paths, headers or user IDs.
// Native traces stay off until URL/SQL metadata can be reviewed and controlled.
export const workerObservability: WorkerObservability = {
  enabled: true,
  headSamplingRate: 1,
  redactQueryString: true,
  issues: { enabled: false },
  logs: {
    enabled: true,
    invocationLogs: true,
    headSamplingRate: 1,
    persist: true,
  },
  traces: { enabled: false, headSamplingRate: 0, persist: false },
}
