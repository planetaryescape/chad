import { spawnSync } from "node:child_process"
import {
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import {
  makeGuardMarker,
  parseBootId,
  pid1StartTicksFromStat,
  type GateIdentity,
} from "./executor-isolation-gate.ts"
import {
  renderIpv4Firewall,
  renderIpv6Firewall,
  verifyIpv4FirewallText,
  verifyIpv6FirewallText,
} from "./executor-isolation-policy.ts"

const iptables = "/run/current-system/sw/bin/iptables"
const iptablesRestore = "/run/current-system/sw/bin/iptables-restore"
const ip6tables = "/run/current-system/sw/bin/ip6tables"
const ip6tablesRestore = "/run/current-system/sw/bin/ip6tables-restore"

const command = (
  program: string,
  args: ReadonlyArray<string>,
  input?: string,
) =>
  spawnSync(program, args, {
    input,
    encoding: "utf8",
    timeout: 15_000,
    maxBuffer: 256 * 1024,
  })

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const namespaceInode = (path: string) => {
  const link = readlinkSync(path, "utf8")
  const match = link.match(/^net:\[([0-9]+)\]$/)
  if (match?.[1] === undefined) {
    throw new Error("network namespace identity unavailable")
  }
  return match[1]
}

export const hostIdentity = (pid: number): GateIdentity => {
  const netnsInode = namespaceInode(`/proc/${pid}/ns/net`)
  const hostNetnsInode = namespaceInode("/proc/self/ns/net")
  if (netnsInode === hostNetnsInode) {
    throw new Error("refusing host or shared network namespace")
  }
  const ticks = pid1StartTicksFromStat(
    readFileSync(`/proc/${pid}/stat`, "utf8"),
  )
  if (ticks === undefined) {
    throw new Error("container init process identity unavailable")
  }
  const bootId = parseBootId(
    readFileSync("/proc/sys/kernel/random/boot_id", "utf8"),
  )
  return { netnsInode, pid1StartTicks: ticks, bootId }
}

const runInContainerNetns = (
  pid: number,
  expectedNetnsInode: string,
  hostNetnsInode: string,
  program: string,
  args: ReadonlyArray<string> = [],
  input?: string,
) => {
  const check = [
    "set -eu",
    "current=$(/run/current-system/sw/bin/readlink /proc/self/ns/net)",
    `test "$current" = "net:[${expectedNetnsInode}]"`,
    `test "$current" != "net:[${hostNetnsInode}]"`,
    'exec "$@"',
  ].join("\n")
  const result = command(
    "podman",
    [
      "unshare",
      "nsenter",
      "-t",
      String(pid),
      "-n",
      "/run/current-system/sw/bin/sh",
      "-c",
      check,
      "chad-isolation-guard",
      program,
      ...args,
    ],
    input,
  )
  if (result.error !== undefined || result.status !== 0) {
    throw new Error("container namespace command failed")
  }
  return result.stdout
}

export const applyContainerFirewall = (
  pid: number,
  expectedNetnsInode: string,
  hostNetnsInode: string,
  beforeCommand?: () => void,
) => {
  const run = (
    program: string,
    args: ReadonlyArray<string> = [],
    input?: string,
  ) => {
    beforeCommand?.()
    return runInContainerNetns(
      pid,
      expectedNetnsInode,
      hostNetnsInode,
      program,
      args,
      input,
    )
  }
  run(iptablesRestore, [], renderIpv4Firewall())
  run(ip6tablesRestore, [], renderIpv6Firewall())
  const v4 = run(iptables, ["-S"])
  const v6 = run(ip6tables, ["-S"])
  if (!verifyIpv4FirewallText(v4) || !verifyIpv6FirewallText(v6)) {
    throw new Error("container namespace firewall verification failed")
  }
}

export const isolationMountSource = (containerId: string) => {
  const result = command("podman", [
    "inspect",
    "--format",
    "{{json .Mounts}}",
    containerId,
  ])
  if (result.error !== undefined || result.status !== 0) {
    throw new Error("container mounts unavailable")
  }
  let value: unknown
  try {
    value = JSON.parse(result.stdout)
  } catch {
    throw new Error("container mounts malformed")
  }
  if (!Array.isArray(value)) throw new Error("container mounts malformed")
  const matches = value.filter(
    (mount): mount is Record<string, unknown> =>
      typeof mount === "object" &&
      mount !== null &&
      mount["Destination"] === "/run/chad-isolation",
  )
  if (matches.length === 0) return undefined
  if (matches.length !== 1) throw new Error("ambiguous isolation mount")
  const mount = matches[0]
  if (
    mount === undefined ||
    typeof mount["Source"] !== "string" ||
    mount["RW"] !== false
  ) {
    throw new Error("isolation mount must be read-only")
  }
  return mount["Source"]
}

export const verifyArmedGuard = (options: {
  readonly containerId: string
  readonly markerPath: string
}) => {
  const hostNetnsInode = namespaceInode("/proc/self/ns/net")
  const expected = snapshot(options.containerId)
  if (expected.identity.netnsInode === hostNetnsInode) {
    throw new Error("refusing host namespace")
  }
  verifyOnlyOwnedFreshNamespace(
    expected.pid,
    expected.identity.netnsInode,
    hostNetnsInode,
  )
  assertStable(options.containerId, expected)
  let text: string
  try {
    text = readFileSync(options.markerPath, "utf8")
  } catch {
    throw new Error("isolation marker unavailable")
  }
  let marker: unknown
  try {
    marker = JSON.parse(text)
  } catch {
    throw new Error("isolation marker malformed")
  }
  if (
    !isRecord(marker) ||
    marker["version"] !== 2 ||
    marker["netnsInode"] !== expected.identity.netnsInode ||
    marker["pid1StartTicks"] !== expected.identity.pid1StartTicks ||
    marker["bootId"] !== expected.identity.bootId
  ) {
    throw new Error("isolation marker identity mismatch")
  }
  return expected.identity
}

export const writeReadyMarker = (path: string, identity: GateIdentity) => {
  const temporary = `${path}.${process.pid}.next`
  rmSync(temporary, { force: true })
  writeFileSync(temporary, JSON.stringify(makeGuardMarker(identity)), {
    encoding: "utf8",
    mode: 0o444,
  })
  renameSync(temporary, path)
}

export const containerPid = (containerId: string) => {
  const result = command("podman", [
    "inspect",
    "--format",
    "{{.Id}} {{.State.Running}} {{.State.Pid}}",
    containerId,
  ])
  if (result.error !== undefined || result.status !== 0) {
    throw new Error("container state unavailable")
  }
  const [actualId, running, pidText] = result.stdout.trim().split(/\s+/)
  const pid = Number(pidText)
  if (
    actualId !== containerId ||
    running !== "true" ||
    !Number.isInteger(pid) ||
    pid <= 0
  ) {
    throw new Error("container identity changed or not running")
  }
  return pid
}

const snapshot = (containerId: string) => {
  const pid = containerPid(containerId)
  return { pid, identity: hostIdentity(pid) }
}

const assertStable = (
  containerId: string,
  expected: ReturnType<typeof snapshot>,
) => {
  const current = snapshot(containerId)
  if (
    current.pid !== expected.pid ||
    current.identity.netnsInode !== expected.identity.netnsInode ||
    current.identity.pid1StartTicks !== expected.identity.pid1StartTicks ||
    current.identity.bootId !== expected.identity.bootId
  ) {
    throw new Error("container identity changed during firewall arming")
  }
  return current
}

export const verifyOnlyOwnedFreshNamespace = (
  pid: number,
  expectedNetnsInode: string,
  hostNetnsInode: string,
) => {
  const before = hostIdentity(pid)
  if (before.netnsInode !== expectedNetnsInode) {
    throw new Error("container netns changed before verification")
  }
  const v4 = runInContainerNetns(
    pid,
    expectedNetnsInode,
    hostNetnsInode,
    iptables,
    ["-S"],
  )
  const v6 = runInContainerNetns(
    pid,
    expectedNetnsInode,
    hostNetnsInode,
    ip6tables,
    ["-S"],
  )
  if (!verifyIpv4FirewallText(v4) || !verifyIpv6FirewallText(v6)) {
    throw new Error("container namespace firewall verification failed")
  }
  const after = hostIdentity(pid)
  if (
    before.netnsInode !== after.netnsInode ||
    before.pid1StartTicks !== after.pid1StartTicks ||
    before.bootId !== after.bootId
  ) {
    throw new Error("container identity changed during verification")
  }
}

export const armContainerGuard = (options: {
  readonly containerId: string
  readonly markerPath: string
}) => {
  const hostNetnsInode = namespaceInode("/proc/self/ns/net")
  const expected = snapshot(options.containerId)
  if (expected.identity.netnsInode === hostNetnsInode) {
    throw new Error("refusing host namespace")
  }
  assertStable(options.containerId, expected)
  applyContainerFirewall(
    expected.pid,
    expected.identity.netnsInode,
    hostNetnsInode,
    () => assertStable(options.containerId, expected),
  )
  const stable = assertStable(options.containerId, expected)
  verifyOnlyOwnedFreshNamespace(
    stable.pid,
    stable.identity.netnsInode,
    hostNetnsInode,
  )
  assertStable(options.containerId, expected)
  writeReadyMarker(options.markerPath, stable.identity)
  return stable.identity
}

const option = (args: ReadonlyArray<string>, name: string) => {
  const index = args.indexOf(name)
  return index === -1 ? undefined : args[index + 1]
}

const invokedDirectly =
  typeof process !== "undefined" &&
  process.argv[1] !== undefined &&
  process.argv[1].endsWith("executor-isolation-host.ts")

if (invokedDirectly) {
  const args = process.argv.slice(2)
  const action = args[0]
  const containerId = option(args, "--container-id")
  const markerPath = option(args, "--marker-path")
  if (
    action !== "arm" ||
    containerId === undefined ||
    markerPath === undefined
  ) {
    console.error(
      "usage: executor-isolation-host.ts arm --container-id <id> --marker-path <path>",
    )
    process.exitCode = 2
  } else {
    try {
      armContainerGuard({ containerId, markerPath })
      console.log("executor isolation guard armed")
    } catch {
      console.error("executor isolation guard failed")
      process.exitCode = 1
    }
  }
}
