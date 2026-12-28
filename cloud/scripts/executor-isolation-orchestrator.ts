import { spawnSync } from "node:child_process"
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { join } from "node:path"
import { connect } from "node:tls"
import {
  assertSafeEnvironment,
  encodeEnvFile,
  parseInspectEnv,
  type EnvEntry,
} from "./executor-isolation-env.ts"
import { isolation } from "./executor-isolation-policy.ts"

const originalName = "chad-desktop-20261129"
const gateSource =
  "/home/guidefari/source/oss/chad/cloud/scripts/executor-isolation-gate.js"

export interface ContainerSnapshot {
  readonly id: string
  readonly name: string
  readonly image: string
  readonly user: string
  readonly workdir: string
  readonly hostname: string
  readonly running: boolean
  readonly networkMode: string
  readonly ipcMode: string
  readonly pidMode: string
  readonly binds: ReadonlyArray<string>
  readonly ports: Readonly<Record<string, unknown>>
  readonly ulimits: ReadonlyArray<{
    readonly Name: string
    readonly Soft: number
    readonly Hard: number
  }>
  readonly idMappings: unknown
  readonly capAdd: ReadonlyArray<string>
  readonly capDrop: ReadonlyArray<string>
  readonly securityOpt: ReadonlyArray<string>
  readonly autoRemove: boolean
  readonly restartPolicy: string
  readonly privileged: boolean
  readonly env: ReadonlyArray<EnvEntry>
}

const run = (program: string, args: ReadonlyArray<string>, input?: string) =>
  spawnSync(program, args, {
    input,
    encoding: "utf8",
    timeout: 30_000,
    maxBuffer: 4 * 1024 * 1024,
  })

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const parseJson = (text: string, reason: string): unknown => {
  try {
    const value: unknown = JSON.parse(text)
    return value
  } catch {
    throw new Error(reason)
  }
}

const inspect = (containerId: string) => {
  const envRaw = inspectField("{{json .Config.Env}}", containerId)
  const ports = inspectField("{{json .HostConfig.PortBindings}}", containerId)
  const binds = inspectField("{{json .HostConfig.Binds}}", containerId)
  const ulimits = inspectField("{{json .HostConfig.Ulimits}}", containerId)
  const idMappings = inspectField(
    "{{json .HostConfig.IDMappings}}",
    containerId,
  )
  const capAdd = inspectField("{{json .HostConfig.CapAdd}}", containerId)
  const capDrop = inspectField("{{json .HostConfig.CapDrop}}", containerId)
  const securityOpt = inspectField(
    "{{json .HostConfig.SecurityOpt}}",
    containerId,
  )
  const envValues = parseJson(envRaw, "environment unavailable")
  if (
    !Array.isArray(envValues) ||
    !envValues.every((v) => typeof v === "string")
  ) {
    throw new Error("environment malformed")
  }
  const parsedBinds = parseJson(binds, "mounts unavailable")
  if (
    !Array.isArray(parsedBinds) ||
    !parsedBinds.every((v) => typeof v === "string")
  ) {
    throw new Error("mounts malformed")
  }
  const parsedPorts = parseJson(ports, "ports unavailable")
  if (!isRecord(parsedPorts)) {
    throw new Error("ports malformed")
  }
  const parsedUlimits = parseJson(ulimits, "ulimits unavailable")
  if (!Array.isArray(parsedUlimits)) throw new Error("ulimits malformed")
  const parsedCapAdd = parseJson(capAdd, "capabilities unavailable")
  const parsedCapDrop = parseJson(capDrop, "capabilities unavailable")
  const parsedSecurity = parseJson(securityOpt, "security options unavailable")
  if (
    !Array.isArray(parsedCapAdd) ||
    !Array.isArray(parsedCapDrop) ||
    !Array.isArray(parsedSecurity)
  ) {
    throw new Error("security options malformed")
  }
  const idMappingsValue = parseJson(idMappings, "identity mappings unavailable")
  const name = inspectField("{{.Name}}", containerId).replace(/^\//, "")
  const state = inspectField(
    "{{.Id}} {{.Image}} {{.State.Running}} {{.Config.User}} {{.Config.WorkingDir}} {{.Config.Hostname}} {{.HostConfig.NetworkMode}} {{.HostConfig.IpcMode}} {{.HostConfig.PidMode}} {{.HostConfig.AutoRemove}} {{.HostConfig.RestartPolicy.Name}} {{.HostConfig.Privileged}}",
    containerId,
  ).split(" ")
  const [
    id,
    image,
    running,
    user,
    workdir,
    hostname,
    networkMode,
    ipcMode,
    pidMode,
    autoRemove,
    restartPolicy,
    privileged,
  ] = state
  if (
    id === undefined ||
    image === undefined ||
    running === undefined ||
    user === undefined ||
    workdir === undefined ||
    hostname === undefined ||
    networkMode === undefined ||
    ipcMode === undefined ||
    pidMode === undefined ||
    autoRemove === undefined ||
    restartPolicy === undefined ||
    privileged === undefined
  ) {
    throw new Error("container state malformed")
  }
  return {
    id,
    name,
    image,
    user,
    workdir,
    hostname,
    running: running === "true",
    networkMode,
    ipcMode,
    pidMode,
    binds: parsedBinds,
    ports: parsedPorts,
    ulimits: parsedUlimits.map((item) => {
      if (!isRecord(item) || typeof item["Name"] !== "string") {
        throw new Error("ulimit malformed")
      }
      return {
        Name: item["Name"],
        Soft: Number(item["Soft"]),
        Hard: Number(item["Hard"]),
      }
    }),
    idMappings: idMappingsValue,
    capAdd: parsedCapAdd,
    capDrop: parsedCapDrop,
    securityOpt: parsedSecurity,
    autoRemove: autoRemove === "true",
    restartPolicy,
    privileged: privileged === "true",
    env: parseInspectEnv(envValues),
  } satisfies ContainerSnapshot
}

function inspectField(format: string, containerId: string) {
  const result = run("podman", ["inspect", "--format", format, containerId])
  if (result.error !== undefined || result.status !== 0) {
    throw new Error("inspect failed")
  }
  return result.stdout.trim()
}

const portArgs = (ports: Readonly<Record<string, unknown>>) => {
  const args: Array<string> = []
  for (const [containerPort, bindings] of Object.entries(ports)) {
    if (!Array.isArray(bindings)) throw new Error("ports malformed")
    for (const binding of bindings) {
      if (!isRecord(binding)) {
        throw new Error("port binding malformed")
      }
      const hostIp =
        typeof binding["HostIp"] === "string" ? binding["HostIp"] : ""
      const hostPort =
        typeof binding["HostPort"] === "string" ? binding["HostPort"] : ""
      if (hostPort.length === 0) throw new Error("port binding malformed")
      args.push(
        "--publish",
        `${hostIp.length > 0 ? `${hostIp}:` : ""}${hostPort}:${containerPort}`,
      )
    }
  }
  return args
}

export const createCandidateArgs = (options: {
  readonly original: ContainerSnapshot
  readonly name: string
  readonly hostDir: string
}) => {
  if (
    options.hostDir.length === 0 ||
    options.hostDir.includes(":") ||
    options.hostDir.includes(",")
  ) {
    throw new Error("invalid host gate mount")
  }
  const envFile = encodeEnvFile(options.original.env, [
    {
      key: "CHAD_CLOUD_URL",
      value: `${isolation.cloudOrigin}:${isolation.relay.port}`,
    },
    { key: "CHAD_ISOLATION_MARKER", value: isolation.markerPath },
    { key: "CHAD_ISOLATION_TIMEOUT_MS", value: "30000" },
  ])
  const args = [
    "create",
    "--name",
    options.name,
    "--entrypoint",
    "/usr/bin/tini",
    "--user",
    options.original.user,
    "--workdir",
    options.original.workdir,
    "--hostname",
    options.original.hostname,
    "--network",
    options.original.networkMode,
    "--ipc",
    options.original.ipcMode,
    "--pid",
    options.original.pidMode,
    "--userns",
    "keep-id",
    "--security-opt",
    "no-new-privileges:true",
    "--cap-drop",
    "ALL",
    "--env-file",
    "/dev/stdin",
    ...options.original.binds.flatMap((bind) => ["--volume", bind]),
    "--volume",
    `${options.hostDir}:/run/chad-isolation:ro`,
    ...portArgs(options.original.ports),
    ...options.original.ulimits.flatMap((limit) => [
      "--ulimit",
      `${limit.Name}=${limit.Soft}:${limit.Hard}`,
    ]),
    options.original.image,
    "--",
    "/usr/local/bin/node",
    "/run/chad-isolation/gate.js",
    "/usr/local/bin/chad",
    "serve",
  ]
  return { args, envFile }
}

export const verifyCandidate = (
  original: ContainerSnapshot,
  candidate: ContainerSnapshot,
  hostDir: string,
) => {
  const expectedBinds = [...original.binds, `${hostDir}:/run/chad-isolation:ro`]
  if (
    candidate.id === original.id ||
    candidate.image !== original.image ||
    candidate.user !== original.user ||
    candidate.workdir !== original.workdir ||
    candidate.hostname !== original.hostname ||
    candidate.networkMode !== original.networkMode ||
    candidate.ipcMode !== original.ipcMode ||
    candidate.pidMode !== original.pidMode ||
    candidate.running ||
    candidate.autoRemove ||
    candidate.restartPolicy !== original.restartPolicy ||
    candidate.privileged ||
    candidate.binds.length !== expectedBinds.length ||
    expectedBinds.some((bind) => !candidate.binds.includes(bind)) ||
    JSON.stringify(candidate.ports) !== JSON.stringify(original.ports) ||
    JSON.stringify(candidate.idMappings) !==
      JSON.stringify(original.idMappings) ||
    JSON.stringify(candidate.capAdd) !== JSON.stringify(original.capAdd) ||
    !candidate.capDrop.includes("ALL") ||
    !candidate.securityOpt.includes("no-new-privileges:true")
  ) {
    throw new Error("candidate identity or security verification failed")
  }
}

export const stageIsolationHost = (hostDir: string) => {
  if (
    hostDir === "/data" ||
    hostDir.startsWith("/data/") ||
    hostDir.startsWith("/home/guidefari/source/")
  ) {
    throw new Error(
      "gate host path must be outside writable project and volume",
    )
  }
  mkdirSync(hostDir, { recursive: true, mode: 0o755 })
  const allowed = new Set([
    "gate.js",
    "ready.json",
    ".gate.next",
    ".ready.next",
  ])
  const entries = readdirSync(hostDir)
  const unexpected = entries.filter((entry) => !allowed.has(entry))
  if (unexpected.length > 0) {
    throw new Error(
      "gate host directory contains unexpected entries and cannot be mounted",
    )
  }
  const gateTemp = join(hostDir, ".gate.next")
  const readyTemp = join(hostDir, ".ready.next")
  rmSync(gateTemp, { force: true })
  rmSync(readyTemp, { force: true })
  writeFileSync(gateTemp, readFileSync(gateSource, "utf8"), {
    encoding: "utf8",
    mode: 0o444,
  })
  writeFileSync(readyTemp, "{}", {
    encoding: "utf8",
    mode: 0o444,
  })
  renameSync(gateTemp, join(hostDir, "gate.js"))
  renameSync(readyTemp, join(hostDir, "ready.json"))
  return join(hostDir, "ready.json")
}

const relayReachable = () =>
  new Promise<boolean>((resolve) => {
    const socket = connect({
      host: isolation.relay.host,
      port: isolation.relay.port,
      servername: "chad.local.pxp.sh",
      rejectUnauthorized: true,
    })
    const done = (ok: boolean) => {
      socket.destroy()
      resolve(ok)
    }
    socket.setTimeout(3000, () => done(false))
    socket.once("secureConnect", () => done(true))
    socket.once("error", () => done(false))
  })

export const handover = async (options: {
  readonly originalId: string
  readonly backupName: string
  readonly hostDir: string
  readonly candidateName?: string
}) => {
  const candidateName = options.candidateName ?? originalName
  const original = inspect(options.originalId)
  if (original.name !== originalName) {
    throw new Error("original container name mismatch")
  }
  if (original.running) {
    throw new Error("original container must be stopped before handover")
  }
  try {
    inspect(options.backupName)
    throw new Error("backup container name already exists")
  } catch (error) {
    if (
      error instanceof Error &&
      error.message === "backup container name already exists"
    ) {
      throw error
    }
  }
  if (!(await relayReachable())) {
    throw new Error("relay TLS endpoint is not ready")
  }
  const markerPath = stageIsolationHost(options.hostDir)
  assertSafeEnvironment({ entries: original.env })
  const { args, envFile } = createCandidateArgs({
    original,
    name: candidateName,
    hostDir: options.hostDir,
  })
  const rename = run("podman", ["rename", original.id, options.backupName])
  if (rename.error !== undefined || rename.status !== 0) {
    throw new Error("original container rename failed")
  }
  const created = run("podman", args, envFile)
  if (created.error !== undefined || created.status !== 0) {
    run("podman", ["rename", original.id, originalName])
    throw new Error("candidate container create failed")
  }
  const candidateId = created.stdout.trim()
  const candidate = inspect(candidateId)
  verifyCandidate(original, candidate, options.hostDir)
  return { candidateId, backupName: options.backupName, markerPath }
}

const invokedDirectly =
  typeof process !== "undefined" &&
  process.argv[1] !== undefined &&
  process.argv[1].endsWith("executor-isolation-orchestrator.ts")

if (invokedDirectly) {
  const args = process.argv.slice(2)
  const option = (name: string) => {
    const index = args.indexOf(name)
    return index === -1 ? undefined : args[index + 1]
  }
  if (args[0] !== "handover") {
    console.error(
      "usage: executor-isolation-orchestrator.ts handover --original-id <id> --backup-name <name> --host-dir <path>",
    )
    process.exitCode = 2
  } else {
    const originalId = option("--original-id")
    const backupName = option("--backup-name")
    const hostDir = option("--host-dir")
    if (
      originalId === undefined ||
      backupName === undefined ||
      hostDir === undefined
    ) {
      console.error("missing handover arguments")
      process.exitCode = 2
    } else {
      handover({ originalId, backupName, hostDir }).then(
        (result) => console.log(JSON.stringify(result)),
        () => {
          console.error("executor isolation handover failed")
          process.exitCode = 1
        },
      )
    }
  }
}
