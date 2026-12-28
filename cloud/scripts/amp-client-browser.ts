import { Effect, Option, Redacted, Schema, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"

const SETTINGS_URL = "https://ampcode.com/settings/integrations"
const PUBLIC_MCP_URL = "https://chad-prod-api.guideg6.workers.dev/mcp"
const CLIENT_ID = "amp-cloud-personal"
const SSH_DESTINATION = "guidefari@guides-macbook-pro.tail2afaf7.ts.net"
const MAX_CHILD_BYTES = 256 * 1024
const PREFLIGHT_MARKER = "AMP_PREFLIGHT:"
const ansiPattern = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g")

export const BrowserTab = Schema.String.check(
  Schema.isPattern(/^[0-9]+$/),
).pipe(Schema.brand("BrowserTab"))
export type BrowserTab = typeof BrowserTab.Type

export interface BrowserOptions {
  readonly tab: BrowserTab
}

export const PreflightMetadata = Schema.Struct({
  ok: Schema.Boolean,
  url: Schema.Boolean,
  dialog: Schema.Boolean,
  serverUrl: Schema.Boolean,
  name: Schema.Boolean,
  id: Schema.Boolean,
  headerName1: Schema.Boolean,
  headerValue1: Schema.Boolean,
  headerName2: Schema.Boolean,
  headerName3: Schema.Boolean,
  headerValue2Present: Schema.Boolean,
  headerValue3Present: Schema.Boolean,
  bearerTokenPresent: Schema.Boolean,
  secret2: Schema.Boolean,
  secret3: Schema.Boolean,
  privacyOff: Schema.Boolean,
})

export type PreflightMetadata = typeof PreflightMetadata.Type

export class BrowserError extends Schema.TaggedError<BrowserError>()(
  "BrowserError",
  {
    reason: Schema.Literals([
      "request_failed",
      "timeout",
      "preflight_failed",
      "invalid_browser_tab",
      "browser_uncertain",
    ]),
  },
) {}

const expectedForm = {
  url: SETTINGS_URL,
  serverUrl: PUBLIC_MCP_URL,
  name: "Chad",
  id: "chad",
  headerName1: "x-chad-client-id",
  headerValue1: CLIENT_ID,
  headerName2: "CF-Access-Client-Id",
  headerName3: "CF-Access-Client-Secret",
}

interface BrowserValues {
  bearerToken: string
  cfClientId: string
  cfClientSecret: string
}

const browserScript = (values: BrowserValues | undefined) => `
const expected = ${JSON.stringify(expectedForm)};
const values = ${values === undefined ? "null" : JSON.stringify(values)};
const marker = ${JSON.stringify(PREFLIGHT_MARKER)};
try {
  const dialog = page.getByRole("dialog", { name: "Add MCP Server", exact: true });
  const text = (name) => page.getByRole("textbox", { name, exact: true });
  const serverUrl = text("Server URL");
  const name = text("Name");
  const id = text("ID");
  const headerName1 = text("Header Name 1");
  const headerValue1 = text("Header Value 1");
  const headerName2 = text("Header Name 2");
  const headerName3 = text("Header Name 3");
  const headerValue2 = text("Header Value 2");
  const headerValue3 = text("Header Value 3");
  const bearer = text("Bearer Token");
  const secret2 = page.getByRole("checkbox", { name: "Header 2 Is Secret", exact: true });
  const secret3 = page.getByRole("checkbox", { name: "Header 3 Is Secret", exact: true });
  const privacySwitch = page.getByRole("switch", { name: "Use in Multiplayer Threads", exact: true });
  const privacy = (await privacySwitch.count()) === 1
    ? privacySwitch
    : page.getByRole("checkbox", { name: "Use in Multiplayer Threads", exact: true });
  const checks = {
    url: page.url() === expected.url,
    dialog: (await dialog.count()) === 1,
    serverUrl: (await serverUrl.count()) === 1 && (await serverUrl.inputValue()) === expected.serverUrl,
    name: (await name.count()) === 1 && (await name.inputValue()) === expected.name,
    id: (await id.count()) === 1 && (await id.inputValue()) === expected.id,
    headerName1: (await headerName1.count()) === 1 && (await headerName1.inputValue()) === expected.headerName1,
    headerValue1: (await headerValue1.count()) === 1 && (await headerValue1.inputValue()) === expected.headerValue1,
    headerName2: (await headerName2.count()) === 1 && (await headerName2.inputValue()) === expected.headerName2,
    headerName3: (await headerName3.count()) === 1 && (await headerName3.inputValue()) === expected.headerName3,
    headerValue2Present: (await headerValue2.count()) === 1,
    headerValue3Present: (await headerValue3.count()) === 1,
    bearerTokenPresent: (await bearer.count()) === 1,
    secret2: (await secret2.count()) === 1 && (await secret2.isChecked()),
    secret3: (await secret3.count()) === 1 && (await secret3.isChecked()),
    privacyOff: (await privacy.count()) === 1 && !(await privacy.isChecked()),
  };
  if (values === null) {
    const ok = Object.values(checks).every((value) => value === true);
    return marker + JSON.stringify({ ok, ...checks });
  }
  const ready = [
    checks.url,
    checks.dialog,
    checks.serverUrl,
    checks.name,
    checks.id,
    checks.headerName1,
    checks.headerValue1,
    checks.headerName2,
    checks.headerName3,
    checks.headerValue2Present,
    checks.headerValue3Present,
    checks.bearerTokenPresent,
  ];
  if (!ready.every((value) => value === true)) return false;
  if (!(await secret2.isChecked())) await secret2.check();
  if (!(await secret3.isChecked())) await secret3.check();
  if (await privacy.isChecked()) await privacy.click();
  if (!(await secret2.isChecked()) || !(await secret3.isChecked()) || (await privacy.isChecked())) return false;
  await bearer.fill(values.bearerToken);
  await headerValue2.fill(values.cfClientId);
  await headerValue3.fill(values.cfClientSecret);
  await page.getByRole("button", { name: "Connect", exact: true }).click();
  await Promise.race([
    dialog.waitFor({ state: "hidden", timeout: 30000 }),
    page.getByRole("button", { name: "Manage Chad", exact: true }).waitFor({ state: "visible", timeout: 30000 }),
  ]);
  return true;
} catch {
  return values === null ? marker + JSON.stringify({ ok: false }) : false;
}
`

const readBounded = Effect.fnUntraced(function* <E>(
  stream: Stream.Stream<Uint8Array, E>,
) {
  const chunks: Array<Uint8Array> = []
  let size = 0
  let overflow = false
  yield* Stream.runForEach(stream, (chunk) =>
    Effect.sync(() => {
      if (overflow) return
      if (size + chunk.byteLength > MAX_CHILD_BYTES) {
        overflow = true
        return
      }
      chunks.push(chunk)
      size += chunk.byteLength
    }),
  )
  const bytes = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return { text: new TextDecoder().decode(bytes), overflow }
})

const runScript = Effect.fn("AmpBrowser.runScript")(function* (
  script: string,
  options: BrowserOptions,
  timeout: "45 seconds" | "120 seconds",
) {
  const tab = yield* Schema.decodeUnknownEffect(BrowserTab)(options.tab).pipe(
    Effect.mapError(() => new BrowserError({ reason: "invalid_browser_tab" })),
  )
  const browseCommand = `/Users/guidefari/.local/bin/browse execute --file - --tab ${tab}`
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawner
        .spawn(
          ChildProcess.make(
            "ssh",
            [
              "-o",
              "BatchMode=yes",
              "-o",
              "ConnectTimeout=10",
              SSH_DESTINATION,
              browseCommand,
            ],
            {
              stdin: Stream.make(new TextEncoder().encode(script)),
              stdout: "pipe",
              stderr: "pipe",
            },
          ),
        )
        .pipe(
          Effect.mapError(() => new BrowserError({ reason: "request_failed" })),
        )
      const collected = yield* Effect.all(
        [
          readBounded(handle.stdout),
          readBounded(handle.stderr),
          handle.exitCode,
        ],
        { concurrency: "unbounded" },
      ).pipe(
        Effect.mapError(() => new BrowserError({ reason: "request_failed" })),
        Effect.timeoutOption(timeout),
      )
      if (Option.isNone(collected)) {
        yield* handle
          .kill({ killSignal: "SIGTERM", forceKillAfter: "2 seconds" })
          .pipe(Effect.ignore)
        return yield* new BrowserError({ reason: "timeout" })
      }
      const [stdout, stderr, exitCode] = collected.value
      return {
        stdout: stdout.text,
        stderr: stderr.text,
        overflow: stdout.overflow || stderr.overflow,
        exitCode,
      }
    }),
  )
})

const stripAnsi = (text: string) => text.replace(ansiPattern, "")

export const preflight = Effect.fn("AmpBrowser.preflight")(function* (
  options: BrowserOptions,
) {
  const result = yield* runScript(
    browserScript(undefined),
    options,
    "45 seconds",
  )
  if (result.exitCode !== ChildProcessSpawner.ExitCode(0) || result.overflow) {
    return yield* new BrowserError({ reason: "preflight_failed" })
  }
  const lines = stripAnsi(result.stdout)
    .split(/\r?\n/)
    .map((line) => line.trim())
  const marker = lines.find((line) => line.startsWith(PREFLIGHT_MARKER))
  if (marker === undefined) {
    return yield* new BrowserError({ reason: "preflight_failed" })
  }
  const metadata = yield* Schema.decodeUnknownEffect(
    Schema.fromJsonString(PreflightMetadata),
  )(marker.slice(PREFLIGHT_MARKER.length)).pipe(
    Effect.mapError(() => new BrowserError({ reason: "preflight_failed" })),
  )
  const checks = [
    metadata.ok,
    metadata.url,
    metadata.dialog,
    metadata.serverUrl,
    metadata.name,
    metadata.id,
    metadata.headerName1,
    metadata.headerValue1,
    metadata.headerName2,
    metadata.headerName3,
    metadata.headerValue2Present,
    metadata.headerValue3Present,
    metadata.bearerTokenPresent,
    metadata.secret2,
    metadata.secret3,
    metadata.privacyOff,
  ]
  if (!checks.every((value) => value)) {
    return yield* new BrowserError({ reason: "preflight_failed" })
  }
  return metadata
})

const applySuccess = (raw: string) => {
  const lines = stripAnsi(raw)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
  if (
    lines.some((line) => /^(Error:|Warnings:|Console:|Challenge:)/.test(line))
  ) {
    return false
  }
  return lines.some((line) => line === "true" || line === '"true"')
}

export const apply = Effect.fn("AmpBrowser.apply")(function* (
  options: BrowserOptions,
  bearerToken: Redacted.Redacted<string>,
  cfClientId: string,
  cfClientSecret: Redacted.Redacted<string>,
) {
  const result = yield* runScript(
    browserScript({
      bearerToken: Redacted.value(bearerToken),
      cfClientId,
      cfClientSecret: Redacted.value(cfClientSecret),
    }),
    options,
    "120 seconds",
  )
  if (
    result.exitCode !== ChildProcessSpawner.ExitCode(0) ||
    result.overflow ||
    !applySuccess(result.stdout)
  ) {
    return yield* new BrowserError({ reason: "browser_uncertain" })
  }
  return yield* Effect.void
})
