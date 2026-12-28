var __defProp = Object.defineProperty
var __getOwnPropNames = Object.getOwnPropertyNames
var __getOwnPropDesc = Object.getOwnPropertyDescriptor
var __hasOwnProp = Object.prototype.hasOwnProperty
function __accessProp(key) {
  return this[key]
}
var __toCommonJS = (from) => {
  var entry = (__moduleCache ??= new WeakMap()).get(from),
    desc
  if (entry) return entry
  entry = __defProp({}, "__esModule", { value: true })
  if ((from && typeof from === "object") || typeof from === "function") {
    for (var key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(entry, key))
        __defProp(entry, key, {
          get: __accessProp.bind(from, key),
          enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable,
        })
  }
  __moduleCache.set(from, entry)
  return entry
}
var __moduleCache
var __returnValue = (v) => v
function __exportSetter(name, newValue) {
  this[name] = __returnValue.bind(null, newValue)
}
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, {
      get: all[name],
      enumerable: true,
      configurable: true,
      set: __exportSetter.bind(all, name),
    })
}

// cloud/scripts/executor-isolation-gate-runtime.ts
var exports_executor_isolation_gate_runtime = {}
__export(exports_executor_isolation_gate_runtime, {
  main: () => main,
})
module.exports = __toCommonJS(exports_executor_isolation_gate_runtime)
var import_node_child_process = require("node:child_process")
var import_node_fs = require("node:fs")

// cloud/scripts/executor-isolation-gate.ts
var isRecord = (value) =>
  typeof value === "object" && value !== null && !Array.isArray(value)
var bootIdPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
var parseBootId = (text) => {
  const bootId = text.trim()
  if (!bootIdPattern.test(bootId)) throw new GateError("identity_mismatch")
  return bootId
}

class GateError extends Error {
  reason
  constructor(reason) {
    super(reason)
    this.name = "GateError"
    this.reason = reason
  }
}
var markerMatches = (marker, identity) =>
  marker.version === 2 &&
  marker.netnsInode === identity.netnsInode &&
  marker.pid1StartTicks === identity.pid1StartTicks &&
  marker.bootId === identity.bootId
var parseGuardMarker = (text) => {
  let value
  try {
    value = JSON.parse(text)
  } catch {
    throw new GateError("marker_invalid")
  }
  if (!isRecord(value)) {
    throw new GateError("marker_invalid")
  }
  const record = value
  if (
    Object.keys(record).some(
      (key) =>
        !["version", "netnsInode", "pid1StartTicks", "bootId"].includes(key),
    ) ||
    record["version"] !== 2 ||
    typeof record["netnsInode"] !== "string" ||
    record["netnsInode"].length < 3 ||
    typeof record["pid1StartTicks"] !== "string" ||
    !/^[0-9]+$/.test(record["pid1StartTicks"]) ||
    typeof record["bootId"] !== "string" ||
    !bootIdPattern.test(record["bootId"])
  ) {
    throw new GateError("marker_invalid")
  }
  return {
    version: 2,
    netnsInode: record["netnsInode"],
    pid1StartTicks: record["pid1StartTicks"],
    bootId: record["bootId"],
  }
}
var pid1StartTicksFromStat = (stat) => {
  const close = stat.lastIndexOf(")")
  if (close < 0) return
  const fields = stat
    .slice(close + 2)
    .trim()
    .split(/\s+/)
  const value = fields[19]
  return value !== undefined && /^[0-9]+$/.test(value) ? value : undefined
}
var currentGateIdentity = (options) => {
  let netns
  try {
    netns = options.readLink("/proc/self/ns/net")
  } catch {
    throw new GateError("identity_mismatch")
  }
  const inode = netns.match(/^net:\[([0-9]+)\]$/)
  if (inode?.[1] === undefined) throw new GateError("identity_mismatch")
  let stat
  try {
    stat = options.readText("/proc/1/stat")
  } catch {
    throw new GateError("identity_mismatch")
  }
  const ticks = pid1StartTicksFromStat(stat)
  if (ticks === undefined) throw new GateError("identity_mismatch")
  let bootText
  try {
    bootText = options.readText("/proc/sys/kernel/random/boot_id")
  } catch {
    throw new GateError("identity_mismatch")
  }
  return {
    netnsInode: inode[1],
    pid1StartTicks: ticks,
    bootId: parseBootId(bootText),
  }
}
var waitForGuard = async (options) => {
  const timeoutMs = options.timeoutMs ?? 30000
  const intervalMs = options.intervalMs ?? 100
  if (timeoutMs <= 0 || intervalMs <= 0) {
    throw new GateError("marker_invalid")
  }
  const deadline = options.now() + timeoutMs
  let lastReason = "marker_missing"
  const maxAttempts = Math.max(1, Math.ceil(timeoutMs / intervalMs) + 1)
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    let text
    try {
      text = options.readMarker(options.markerPath)
    } catch {
      text = undefined
    }
    if (text !== undefined) {
      try {
        const decoded = parseGuardMarker(text)
        if (markerMatches(decoded, options.identity)) {
          return options.identity
        }
        lastReason = "identity_mismatch"
      } catch {
        lastReason = "marker_invalid"
      }
    } else {
      lastReason = "marker_missing"
    }
    const now = options.now()
    if (now >= deadline) break
    await options.sleep(Math.min(intervalMs, deadline - now))
  }
  throw new GateError(lastReason === "marker_missing" ? "timeout" : lastReason)
}

// cloud/scripts/executor-isolation-gate-runtime.ts
var unsafeEnvironmentKeys = [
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
var unsafeEnvironment = () =>
  unsafeEnvironmentKeys.filter((key) => (process.env[key]?.length ?? 0) > 0)
var main = async () => {
  const unsafe = unsafeEnvironment()
  if (unsafe.length > 0) {
    throw new GateError("unsafe_environment")
  }
  const identity = currentGateIdentity({
    readLink: (path) => import_node_fs.readlinkSync(path, "utf8"),
    readText: (path) => import_node_fs.readFileSync(path, "utf8"),
  })
  const markerPath =
    process.env["CHAD_ISOLATION_MARKER"] ?? "/run/chad-isolation/ready.json"
  const timeoutText = process.env["CHAD_ISOLATION_TIMEOUT_MS"] ?? "30000"
  const timeoutMs = Number(timeoutText)
  await waitForGuard({
    markerPath,
    timeoutMs: Number.isFinite(timeoutMs) ? timeoutMs : 30000,
    intervalMs: 100,
    readMarker: (path) => import_node_fs.readFileSync(path, "utf8"),
    identity,
    now: () => Date.now(),
    sleep: (durationMs) =>
      new Promise((resolve) => setTimeout(resolve, durationMs)),
  })
  const command =
    process.argv.length > 2
      ? process.argv.slice(2)
      : ["/usr/local/bin/chad", "serve"]
  const child = import_node_child_process.spawn(
    command[0] ?? "/usr/local/bin/chad",
    command.slice(1),
    {
      env: process.env,
      stdio: "inherit",
    },
  )
  const onTerm = () => {
    if (!child.killed) child.kill("SIGTERM")
  }
  const onInt = () => {
    if (!child.killed) child.kill("SIGINT")
  }
  const onHup = () => {
    if (!child.killed) child.kill("SIGHUP")
  }
  process.on("SIGTERM", onTerm)
  process.on("SIGINT", onInt)
  process.on("SIGHUP", onHup)
  const code = await new Promise((resolve) => {
    child.once("error", () => resolve(1))
    child.once("close", (exitCode) => resolve(exitCode))
  })
  process.off("SIGTERM", onTerm)
  process.off("SIGINT", onInt)
  process.off("SIGHUP", onHup)
  if (code !== 0) process.exitCode = code ?? 1
}
var invokedDirectly =
  typeof process !== "undefined" &&
  process.argv[1] !== undefined &&
  (process.argv[1].endsWith("executor-isolation-gate-runtime.ts") ||
    process.argv[1].endsWith("executor-isolation-gate.js") ||
    process.argv[1].endsWith("/gate.js"))
if (invokedDirectly) {
  main().catch((error) => {
    const reason =
      error instanceof GateError ? error.reason : "identity_mismatch"
    console.error(`executor isolation gate refused startup: ${reason}`)
    process.exitCode = 1
  })
}
