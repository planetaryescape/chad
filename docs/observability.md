# Chad observability

Chad has two execution surfaces: the Cloudflare API and Cluster Durable Object
pool coordinate application state; the registered native daemon runs model turns,
tools and chat connections. The separate Asphodel service is not covered by these
settings. See [cloud runtime](./cloud-runtime.md) for the deployed topology.

## Existing diagnostics

- Structured daemon logs correlate sessions, turns, scripts, subagents and plugins.
- The turn store records outcomes, failure details, timing and token usage. In cloud
  mode, application records live in D1 rather than the old local SQLite database.
- `chad status`, filtered `chad logs`, host telemetry and the cloud activity APIs
  answer different health questions; one ready process does not establish that
  every dependency is healthy. The stock status command can time out while the
  cloud-backed report is still running; see the runtime guide.

## Cloudflare-native collection

Native platform metrics apply to the API Worker, private pool and D1. They do
not automatically expose model latency, tool activity or native daemon failures.

The pinned Alchemy provider already defaults to `observability.enabled: true`,
with logs and invocation logs enabled when the Worker omits the setting. Absence
of an explicit property was therefore not evidence that Cloudflare logging was
off. Source configuration is also not proof of the current deployed settings.

This change makes the collection policy explicit for both Worker declarations.
Inspect the plan and review live script settings after an approved deployment;
do not infer deployment or successful ingestion from a local build.

The native policy preserves Worker logs and invocation records, with query-string
redaction enabled and full head sampling. This policy explicitly disables native
request tracing and Cloudflare automatic issue detection.
Cloudflare platform logs are **not** the Sentry allowlist below: invocation metadata,
explicit console output and runtime exceptions can contain application data.
Query redaction does not scrub arbitrary console messages, URL paths or exception
text. Treat access to those logs as access to private operational records.
See [Workers Logs](https://developers.cloudflare.com/workers/observability/logs/workers-logs/)
for platform collection and sampling semantics.

## Outgoing Sentry reporting

The existing `sentry-alerts` plugin is an **incoming** alert/investigation path.
It does not enable outgoing error reporting. Outgoing reporting is separately
opt-in and uses the official runtime-specific SDK. Neither side requires enabling
automatic investigations on the other.

The initial reporting scope is deliberately narrow: terminal unexpected failures,
not all error-level logs, tool failures, rejected requests or retries. Expected
authentication, validation, ownership refusals, ordinary provider errors and
cancellation are not incident signals. Existing responses and failure semantics
must remain unchanged if reporting is unavailable.

Covered boundaries:

- Native daemon boot/runtime defects, including terminal defects in the active
  cloud executor path, are reported at the `daemon` boundary.
- Local-mode turns classified as `Internal` report once per turn. Recovered
  local-mode timer-rearm and bundled-skill-hash defects have separate categories.
- Public API defects reaching the outer `fetch` recovery boundary emit a safe
  `chad.public.defect` Worker log marker, even when Sentry is disabled. With Sentry
  enabled, its `incident_id` matches the exported event. The HTTP response stays
  the existing generic unavailable response.

This is not all-cloud-error coverage. Typed storage failures already recovered
inside HTTP routes do not reach that outer boundary. The generated private
Durable Object pool has the native logging policy but no outgoing Sentry SDK.
Cloud-mode per-turn reporting is not separately instrumented; terminal native
executor defects use the daemon boundary above.

### Data boundary

Outgoing incidents use fixed component/boundary/error categories and a newly
generated opaque incident identifier. Original diagnostics remain in their existing
local/cloud records. Incident identifiers are the link back to those records.

Do not export original exception text/stacks, `Cause.pretty`, arbitrary log
annotations, prompts, tool inputs/results, HTTP headers/cookies/bodies, URLs,
environment dumps or raw identity/session/machine identifiers. The final SDK
send hooks reconstruct the allowed event and envelope instead of relying on a
denylist; ambient SDK scope attachments are also discarded.

Automatic request, console, HTTP, AI and database instrumentation, breadcrumbs,
profiling and replay are not part of this feature. End-to-end tracing, source-map
upload, latency SLOs and proactive stall alerts are separate work. A sanitized
incident is intentionally less detailed than the original local error.

### Enabling and verifying

The opt-in setting is `CHAD_SENTRY_DSN`:

- **Native daemon:** supply it in the daemon process environment through the
  approved service/container secret mechanism. A secret saved for tools or a
  shell environment does not automatically update an already-running daemon.
- **Public API:** Alchemy reads an optional redacted `CHAD_SENTRY_DSN` config and
  creates a secret binding on `PublicApi` only. See `cloud/.env.example`; never
  commit a populated environment file. This does not configure the private pool,
  dashboard browser or Asphodel.

Missing, blank or unsupported/malformed DSNs disable export without printing the
supplied value. The Worker accepts standard HTTPS DSNs without a custom port or
path prefix; native reporting also supports HTTP and prefixed self-hosted DSNs.
No global SDK initialization or automatic instrumentation is installed.

Reporting is best effort: at most eight incidents per minute per native daemon
or Worker isolate, with bounded queues. The native shutdown flush has a 250 ms
budget; outgoing requests have a one-second absolute deadline and native close
releases its outstanding network resources. Worker delivery uses `waitUntil`,
not a delay to the response. Native `incident.captured` means **queued**, not
confirmed Sentry delivery. A new isolate resets its rate bound; this is not an
account-wide quota or a billing control.

Code and local tests alone do not enable reporting on the live responder. A
Sentry project/DSN and explicitly approved deployment/runtime configuration are
required. Keep configuration out of Git, command arguments and chat. Do not
expose a production debug endpoint or deliberately crash the running responder
to prove ingestion.

Local tests must use synthetic credentials, disposable bindings and captured
transports. They must exercise an unexpected failure, exclusion of expected
failures/cancellation, the final serialized payload, and exporter failure without
changing application behavior.

For a separately approved live acceptance check:

1. Review the Worker plan for identity, routing, storage and binding changes;
   this observability change does not authorize replacements or data import.
2. Verify the deployed API and pool observability settings independently.
3. Enable the runtime-specific Sentry configuration through secret tooling.
4. Use a disposable/staging process and synthetic failure; find the matching
   incident in Sentry and its correlation identifier in local diagnostics.
5. Inspect the received event for forbidden data, and verify cancellation and
   ordinary requests produce no incidents. Disable reporting if these checks fail.

Do not claim live Sentry delivery until the received event has actually been
observed. Do not change billing, spending limits or log retention implicitly.
