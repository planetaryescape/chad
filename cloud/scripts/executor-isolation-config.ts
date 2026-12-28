const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const identifier = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,255}$/
const variablePattern = /\$\{([A-Za-z_][A-Za-z0-9_]*)/g

export const sanitizeUrl = (raw: unknown): string | undefined => {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 2048) {
    return undefined
  }
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    return undefined
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return undefined
  }
  if (parsed.username !== "" || parsed.password !== "") return undefined
  const path = parsed.pathname === "/" ? "" : parsed.pathname
  return `${parsed.protocol}//${parsed.host}${path}`
}

const templateNames = (value: unknown, found = new Set<string>()) => {
  if (typeof value === "string") {
    for (const match of value.matchAll(variablePattern)) {
      if (match[1] !== undefined) found.add(match[1])
    }
    return found
  }
  if (Array.isArray(value)) {
    for (const item of value) templateNames(item, found)
    return found
  }
  if (isRecord(value)) {
    for (const key of Object.keys(value)) {
      templateNames(key, found)
      templateNames(value[key], found)
    }
  }
  return found
}

const stringArray = (value: unknown) =>
  Array.isArray(value)
    ? value.filter(
        (item): item is string =>
          typeof item === "string" && item.length > 0 && item.length <= 512,
      )
    : []

const keysOf = (value: unknown) =>
  isRecord(value) ? Object.keys(value).sort() : []

const pluginSummary = (value: unknown) => {
  if (!isRecord(value)) return null
  const settings = isRecord(value.settings) ? value.settings : {}
  const urls: Record<string, string> = {}
  for (const key of ["url", "baseUrl", "endpoint"]) {
    if (Object.hasOwn(settings, key)) {
      const safe = sanitizeUrl(settings[key])
      if (safe !== undefined) urls[key] = safe
    }
  }
  const http = isRecord(settings.http)
    ? {
        enabled:
          typeof settings.http.enabled === "boolean"
            ? settings.http.enabled
            : null,
        host:
          typeof settings.http.host === "string"
            ? settings.http.host.slice(0, 256)
            : null,
        port:
          typeof settings.http.port === "number" ? settings.http.port : null,
        allowedHosts: stringArray(settings.http.allowedHosts),
        allowedOrigins: stringArray(settings.http.allowedOrigins),
      }
    : null
  return {
    enabled: typeof value.enabled === "boolean" ? value.enabled : null,
    settingKeys: Object.keys(settings).sort(),
    urls,
    http,
    templateNames: [...templateNames(settings)].sort(),
  }
}

export const summarizeChadConfig = (value: unknown) => {
  if (!isRecord(value)) return null
  const plugins = isRecord(value.plugins) ? value.plugins : {}
  return {
    topKeys: Object.keys(value).filter((key) => key === "plugins"),
    plugins: Object.fromEntries(
      Object.entries(plugins).map(([name, entry]) => [
        name,
        pluginSummary(entry),
      ]),
    ),
  }
}

export const summarizeMcpConfig = (value: unknown) => {
  if (!isRecord(value)) return null
  const servers = isRecord(value.mcpServers) ? value.mcpServers : {}
  return {
    servers: Object.fromEntries(
      Object.entries(servers).map(([name, raw]) => {
        const entry = isRecord(raw) ? raw : {}
        const kind =
          typeof entry.type === "string"
            ? entry.type
            : entry.command !== undefined
              ? "stdio"
              : entry.url !== undefined
                ? "http"
                : null
        const url =
          kind === "http" || kind === "sse"
            ? (sanitizeUrl(entry.url) ?? null)
            : null
        const command =
          typeof entry.command === "string"
            ? (entry.command.split("/").pop() ?? null)
            : null
        return [
          name,
          {
            kind,
            url,
            command: command !== null && command.length <= 128 ? command : null,
            argCount: Array.isArray(entry.args) ? entry.args.length : 0,
            envKeys: keysOf(entry.env),
            headerKeys: keysOf(entry.headers),
            oauth: entry.oauth !== undefined,
            templateNames: [...templateNames(entry.url)].sort(),
          },
        ]
      }),
    ),
  }
}

const envUrlKeys: ReadonlyArray<string> = [
  "CHAD_CLOUD_URL",
  "CHAD_OPENAI_API_URL",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
]

export const unsafeEnvironmentKeys: ReadonlyArray<string> = [
  "NODE_OPTIONS",
  "NODE_PATH",
  "NODE_EXTRA_CA_CERTS",
  "NODE_REPL_EXTERNAL_MODULE",
  "BUN_OPTIONS",
  "BUN_CONFIG",
  "BUN_PRELOAD",
  "BUN_PRELOAD_CONFIG",
  "LD_PRELOAD",
  "LD_AUDIT",
  "LD_LIBRARY_PATH",
  "GCONV_PATH",
  "BASH_ENV",
  "ENV",
  "PYTHONPATH",
  "PYTHONSTARTUP",
  "PERL5OPT",
  "RUBYOPT",
]

export const inspectEnvironment = (
  env: Readonly<Record<string, string | undefined>>,
) => {
  const keys = Object.keys(env).sort()
  return {
    keys,
    nonEmpty: Object.fromEntries(
      keys.map((key) => [key, (env[key]?.length ?? 0) > 0]),
    ),
    unsafePreloadKeys: unsafeEnvironmentKeys.filter(
      (key) => (env[key]?.length ?? 0) > 0,
    ),
  }
}

const secretPresenceKeys: ReadonlyArray<string> = [
  "CHAD_CLOUD_MACHINE_TOKEN",
  "CHAD_CLOUD_OWNER_TOKEN",
  "OWNER_API_TOKEN",
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "ASPHODEL_TOKEN",
  "DISCORD_TOKEN",
  "GITHUB_TOKEN",
  "CHAD_TODOS_HTTP_TOKEN",
  "CHAD_HOST_HTTP_TOKEN",
  "CHAD_SENTRY_HTTP_TOKEN",
]

export interface IsolationConfigInput {
  readonly chad: unknown
  readonly mcp: unknown
  readonly model?: string | null
  readonly env?: Readonly<Record<string, string | undefined>>
}

export const summarizeIsolationConfig = (input: IsolationConfigInput) => {
  const env = input.env ?? {}
  const urls: Record<string, string> = {}
  for (const key of envUrlKeys) {
    const raw = env[key]
    if (raw === undefined || raw.length === 0) continue
    const safe = sanitizeUrl(raw)
    if (safe !== undefined) urls[key] = safe
  }
  if (
    env["NO_PROXY"] !== undefined ||
    env["no_proxy"] !== undefined ||
    env["NO_PROXY"] === "" ||
    env["no_proxy"] === ""
  ) {
    urls["NO_PROXY"] = "configured"
  }
  const secretPresence = Object.fromEntries(
    secretPresenceKeys.map((key) => [key, (env[key]?.length ?? 0) > 0]),
  )
  const machineId = env["CHAD_CLOUD_MACHINE_ID"]
  const workspaceId = env["CHAD_CLOUD_WORKSPACE_ID"]
  const connectors = (env["CHAD_CLOUD_CONNECTOR_CONNECTIONS"] ?? "")
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0 && identifier.test(part))
  const model =
    typeof input.model === "string" &&
    input.model.length > 0 &&
    input.model.length <= 256 &&
    /^[A-Za-z0-9._/:-]+$/.test(input.model)
      ? input.model
      : null
  return {
    cloud: {
      url: urls["CHAD_CLOUD_URL"] ?? null,
      machineId:
        machineId !== undefined && identifier.test(machineId)
          ? machineId
          : null,
      workspaceId:
        workspaceId !== undefined && identifier.test(workspaceId)
          ? workspaceId
          : null,
      connectorConnections: connectors,
    },
    model,
    environment: {
      ...inspectEnvironment(env),
      urls,
      secretPresence,
    },
    chad: summarizeChadConfig(input.chad),
    mcp: summarizeMcpConfig(input.mcp),
  }
}

const errorCode = (error: unknown) => {
  if (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof error.code === "string"
  ) {
    return error.code
  }
  return "unreadable"
}

interface JsonLoad {
  readonly ok: boolean
  readonly value?: unknown
  readonly code?: string
}

interface TextLoad {
  readonly ok: boolean
  readonly value: string | null
  readonly code?: string
}

const loadJson = async (path: string): Promise<JsonLoad> => {
  const { readFileSync } = await import("node:fs")
  try {
    const text = readFileSync(path, "utf8")
    const value: unknown = JSON.parse(text)
    return { ok: true, value }
  } catch (error) {
    return { ok: false, code: errorCode(error) }
  }
}

const loadText = async (path: string): Promise<TextLoad> => {
  const { readFileSync } = await import("node:fs")
  try {
    return { ok: true, value: readFileSync(path, "utf8").trim() }
  } catch (error) {
    return { ok: false, value: null, code: errorCode(error) }
  }
}

const runCli = async () => {
  const args = process.argv.slice(2)
  const option = (name: string) => {
    const index = args.indexOf(name)
    return index === -1 ? undefined : args[index + 1]
  }
  const tree = option("--tree") ?? process.env["EXECUTOR_ISOLATION_TREE"]
  const modelPath = option("--model") ?? process.env["EXECUTOR_ISOLATION_MODEL"]
  if (tree === undefined) {
    console.error(
      "usage: executor-isolation-config.ts --tree <repo-tree> [--model <model-file>]",
    )
    process.exitCode = 2
    return
  }
  const chad = await loadJson(`${tree}/chad.json`)
  const mcp = await loadJson(`${tree}/mcp.json`)
  const model: TextLoad =
    modelPath === undefined
      ? { ok: true, value: null }
      : await loadText(modelPath)
  const summary = summarizeIsolationConfig({
    chad: chad.ok ? chad.value : null,
    mcp: mcp.ok ? mcp.value : null,
    model: model.ok ? model.value : null,
    env: process.env,
  })
  console.log(
    JSON.stringify(
      {
        ...summary,
        sources: {
          chadJson: chad.ok ? "read" : chad.code,
          mcpJson: mcp.ok ? "read" : mcp.code,
          modelFile: model.ok
            ? model.value === null
              ? "not_requested"
              : "read"
            : model.code,
        },
      },
      null,
      2,
    ),
  )
  if (!chad.ok || !mcp.ok) process.exitCode = 1
}

const invokedDirectly =
  typeof process !== "undefined" &&
  process.argv[1] !== undefined &&
  (process.argv[1].endsWith("/executor-isolation-config.ts") ||
    process.argv[1].endsWith("\\executor-isolation-config.ts"))

if (invokedDirectly) {
  void runCli()
}
