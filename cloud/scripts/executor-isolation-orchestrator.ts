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
  readonly createCommand: ReadonlyArray<string>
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
  const createCommandRaw = inspectField(
    "{{json .Config.CreateCommand}}",
    containerId,
  )
  const createCommandValue = parseJson(
    createCommandRaw,
    "create command unavailable",
  )
  if (
    !Array.isArray(createCommandValue) ||
    !createCommandValue.every((value) => typeof value === "string")
  ) {
    throw new Error("create command malformed")
  }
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
    createCommand: createCommandValue,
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

const normalizedDropAllCapabilities = [
  "CAP_CHOWN",
  "CAP_DAC_OVERRIDE",
  "CAP_FOWNER",
  "CAP_FSETID",
  "CAP_KILL",
  "CAP_NET_BIND_SERVICE",
  "CAP_SETFCAP",
  "CAP_SETGID",
  "CAP_SETPCAP",
  "CAP_SETUID",
  "CAP_SYS_CHROOT",
]

const flagValues = (
  command: ReadonlyArray<string>,
  flag: string,
): ReadonlyArray<string> => {
  const values: Array<string> = []
  for (let index = 0; index < command.length; index++) {
    const token = command[index]
    if (token === flag) {
      const value = command[index + 1]
      if (value !== undefined && !value.startsWith("-")) values.push(value)
    } else if (token !== undefined && token.startsWith(`${flag}=`)) {
      const value = token.slice(flag.length + 1)
      if (value.length > 0) values.push(value)
    }
  }
  return values
}

const acceptedNoNewPrivileges = (value: string) =>
  value === "no-new-privileges" || value === "no-new-privileges:true"

const hasForbiddenFlag = (command: ReadonlyArray<string>, flag: string) =>
  command.some((token) => token === flag || token.startsWith(`${flag}=`))

const verifyRecordedSecurity = (command: ReadonlyArray<string>) => {
  if (hasForbiddenFlag(command, "--cap-add")) {
    throw new Error("candidate recorded an unexpected capability override")
  }
  if (hasForbiddenFlag(command, "--privileged")) {
    throw new Error("candidate recorded privileged mode")
  }
  if (
    hasForbiddenFlag(command, "--env") ||
    command.some((token) => token === "-e")
  ) {
    throw new Error("candidate recorded inline environment values")
  }
  const capDrops = flagValues(command, "--cap-drop")
  if (capDrops.length !== 1 || capDrops[0] !== "ALL") {
    throw new Error("candidate recorded capability drop-all is missing")
  }
  const envFiles = flagValues(command, "--env-file")
  if (envFiles.length !== 1 || envFiles[0] !== "/dev/stdin") {
    throw new Error("candidate recorded env-file stdin is missing")
  }
  const securityOptions = flagValues(command, "--security-opt")
  if (
    securityOptions.length !== 1 ||
    securityOptions[0] === undefined ||
    !acceptedNoNewPrivileges(securityOptions[0])
  ) {
    throw new Error(
      "candidate recorded security option is not no-new-privileges",
    )
  }
}

const verifyNormalizedDropAll = (capDrop: ReadonlyArray<string>) => {
  const unique = new Set(capDrop)
  if (
    capDrop.length === 0 ||
    unique.size !== capDrop.length ||
    !capDrop.every((cap) => /^CAP_[A-Z0-9_]+$/.test(cap))
  ) {
    throw new Error(
      "candidate normalized capability drop metadata is ambiguous",
    )
  }
  if (!normalizedDropAllCapabilities.every((cap) => unique.has(cap))) {
    throw new Error(
      "candidate normalized capability drop metadata is incomplete",
    )
  }
}

const matchesIsolationBind = (bind: string, hostDir: string) => {
  const parts = bind.split(":")
  if (parts.length !== 3) return false
  const [source, destination, options] = parts
  if (source !== hostDir || destination !== "/run/chad-isolation") return false
  const values = options?.split(",") ?? []
  return values.includes("ro") && !values.includes("rw")
}

export const verifyCandidate = (
  original: ContainerSnapshot,
  candidate: ContainerSnapshot,
  hostDir: string,
) => {
  const isolationBinds = candidate.binds.filter((bind) =>
    matchesIsolationBind(bind, hostDir),
  )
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
    original.privileged ||
    candidate.binds.length !== original.binds.length + 1 ||
    original.binds.some((bind) => !candidate.binds.includes(bind)) ||
    isolationBinds.length !== 1 ||
    JSON.stringify(candidate.ports) !== JSON.stringify(original.ports) ||
    JSON.stringify(candidate.idMappings) !==
      JSON.stringify(original.idMappings) ||
    candidate.capAdd.length !== 0 ||
    original.capAdd.length !== 0 ||
    !candidate.capDrop.includes("CAP_CHOWN") ||
    candidate.securityOpt.length !== 1 ||
    candidate.securityOpt[0] === undefined ||
    !acceptedNoNewPrivileges(candidate.securityOpt[0])
  ) {
    throw new Error("candidate identity or security verification failed")
  }
  verifyNormalizedDropAll(candidate.capDrop)
  verifyRecordedSecurity(candidate.createCommand)
}

export const verifyExistingCandidate = (options: {
  readonly originalId: string
  readonly candidateId: string
  readonly originalName: string
  readonly candidateName: string
  readonly hostDir: string
}) => {
  const original = inspect(options.originalId)
  if (original.name !== options.originalName) {
    throw new Error("original container name mismatch")
  }
  const candidate = inspect(options.candidateId)
  if (candidate.name !== options.candidateName) {
    throw new Error("candidate container name mismatch")
  }
  verifyCandidate(original, candidate, options.hostDir)
  return {
    verified: true,
    originalId: original.id,
    originalName: original.name,
    candidateId: candidate.id,
    candidateName: candidate.name,
    markerPath: join(options.hostDir, "ready.json"),
    gateMount: `${options.hostDir}:/run/chad-isolation:ro`,
    image: candidate.image,
    hostname: candidate.hostname,
    user: candidate.user,
    workdir: candidate.workdir,
    networkMode: candidate.networkMode,
    ipcMode: candidate.ipcMode,
    pidMode: candidate.pidMode,
    binds: candidate.binds,
    ports: candidate.ports,
    ulimits: candidate.ulimits,
    idMappings: candidate.idMappings,
    capAdd: candidate.capAdd,
    capDrop: candidate.capDrop,
    securityOpt: candidate.securityOpt,
    autoRemove: candidate.autoRemove,
    restartPolicy: candidate.restartPolicy,
    privileged: candidate.privileged,
    recorded: {
      capDropAll: true,
      envFileStdin: true,
      noNewPrivileges: true,
      capAddAbsent: true,
    },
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
  const action = args[0]
  if (action === "handover") {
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
  } else if (action === "verify-existing") {
    const originalId = option("--original-id")
    const candidateId = option("--candidate-id")
    const originalName = option("--original-name")
    const candidateName = option("--candidate-name")
    const hostDir = option("--host-dir")
    if (
      originalId === undefined ||
      candidateId === undefined ||
      originalName === undefined ||
      candidateName === undefined ||
      hostDir === undefined
    ) {
      console.error(
        "usage: executor-isolation-orchestrator.ts verify-existing --original-id <id> --candidate-id <id> --original-name <name> --candidate-name <name> --host-dir <path>",
      )
      process.exitCode = 2
    } else {
      try {
        const result = verifyExistingCandidate({
          originalId,
          candidateId,
          originalName,
          candidateName,
          hostDir,
        })
        console.log(JSON.stringify(result))
      } catch {
        console.error("executor isolation verification failed")
        process.exitCode = 1
      }
    }
  } else {
    console.error(
      "usage: executor-isolation-orchestrator.ts <handover|verify-existing> ...",
    )
    process.exitCode = 2
  }
}
