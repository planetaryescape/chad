import { expect, it } from "vitest"
import {
  currentGateIdentity,
  GateError,
  makeGuardMarker,
  markerMatches,
  parseGuardMarker,
  pid1StartTicksFromStat,
  waitForGuard,
  type GateIdentity,
} from "../scripts/executor-isolation-gate.ts"
import {
  blockedIpv4,
  blockedIpv6,
  evaluateEgress,
  isolation,
  renderIpv4Firewall,
  renderIpv4Summary,
  renderIpv6Firewall,
  renderIpv6Summary,
  verifyIpv4FirewallText,
  verifyIpv6FirewallText,
} from "../scripts/executor-isolation-policy.ts"
import { decideRelayRequest } from "../scripts/executor-isolation-relay.ts"

it("allows public internet and loopback but denies private/Tailscale/host destinations except relay and DNS", () => {
  expect(
    evaluateEgress({
      family: "ipv4",
      address: "1.1.1.1",
      port: 443,
      protocol: "tcp",
    }),
  ).toBe("allow-public")
  expect(
    evaluateEgress({
      family: "ipv6",
      address: "2606:4700:4700::1111",
      port: 443,
      protocol: "tcp",
    }),
  ).toBe("allow-public")
  expect(
    evaluateEgress({
      family: "ipv4",
      address: "127.0.0.1",
      port: 7720,
      protocol: "tcp",
    }),
  ).toBe("allow-loopback")
  expect(
    evaluateEgress({
      family: "ipv6",
      address: "::1",
      port: 7720,
      protocol: "tcp",
    }),
  ).toBe("allow-loopback")
  expect(
    evaluateEgress({
      family: "ipv4",
      address: isolation.relay.host,
      port: isolation.relay.port,
      protocol: "tcp",
    }),
  ).toBe("allow-relay")
  expect(
    evaluateEgress({
      family: "ipv4",
      address: isolation.relay.host,
      port: 443,
      protocol: "tcp",
    }),
  ).toBe("deny-private")
  for (const address of [
    "100.64.0.1",
    "100.110.29.82",
    "10.0.0.1",
    "172.16.0.1",
    "192.168.1.1",
    "169.254.1.2",
    "0.1.2.3",
  ]) {
    expect(
      evaluateEgress({
        family: "ipv4",
        address,
        port: 443,
        protocol: "tcp",
      }),
    ).toBe("deny-private")
  }
  for (const address of ["fd7a:115c:a1e0::1", "fc00::1", "fe80::1"]) {
    expect(
      evaluateEgress({
        family: "ipv6",
        address,
        port: 443,
        protocol: "tcp",
      }),
    ).toBe("deny-private")
  }
  expect(
    evaluateEgress({
      family: "ipv4",
      address: isolation.dnsForwarder.host,
      port: isolation.dnsForwarder.port,
      protocol: "udp",
    }),
  ).toBe("allow-dns")
  expect(
    evaluateEgress({
      family: "ipv4",
      address: isolation.dnsForwarder.host,
      port: 443,
      protocol: "tcp",
    }),
  ).toBe("deny-private")
  expect(
    evaluateEgress({
      family: "ipv4",
      address: "10.0.0.1",
      port: 443,
      protocol: "tcp",
      established: true,
    }),
  ).toBe("allow-established")
  expect(
    evaluateEgress({
      family: "ipv4",
      address: "not-an-ip",
      port: 443,
    }),
  ).toBe("deny-private")
  const v4 = renderIpv4Summary()
  const v6 = renderIpv6Summary()
  expect(verifyIpv4FirewallText(v4)).toBe(true)
  expect(verifyIpv6FirewallText(v6)).toBe(true)
  expect(
    verifyIpv4FirewallText(
      `-A OUTPUT -j ACCEPT\n-A OUTPUT -j CHAD_EGRESS\n${v4}`,
    ),
  ).toBe(false)
  expect(
    verifyIpv4FirewallText(`-A CHAD_EGRESS -d 1.1.1.1/32 -j ACCEPT\n${v4}`),
  ).toBe(false)
  expect(renderIpv4Firewall()).toContain(
    "-A CHAD_EGRESS -d 100.64.0.0/10 -j DROP",
  )
  expect(renderIpv6Firewall()).toContain(
    "-A CHAD_EGRESS -d fd7a:115c:a1e0::/48 -j DROP",
  )
  expect(v4).not.toContain("-j DROP\n-A CHAD_EGRESS -d 1.1.1.1")
  expect(v4).toContain("-A CHAD_EGRESS -d 100.64.0.0/10 -j DROP")
  expect(v6).toContain("-A CHAD_EGRESS -d fd7a:115c:a1e0::/48 -j DROP")
  expect(blockedIpv4).toContain("100.64.0.0/10")
  expect(blockedIpv6).toContain("fc00::/7")
  expect(verifyIpv4FirewallText("")).toBe(false)
})

it("rejects stale namespace or PID1 start-time markers and bounds gate waiting", async () => {
  const bootId = "0f0b4d59-2c5f-4a83-8d5e-27f5f9c2a1b3"
  const otherBootId = "4d7a2f65-1b9c-4e30-9f10-6a8c3e2d1b04"
  const identity: GateIdentity = {
    netnsInode: "4026532793",
    pid1StartTicks: "4095116",
    bootId,
  }
  const marker = makeGuardMarker(identity)
  expect(markerMatches(marker, identity)).toBe(true)
  expect(markerMatches({ ...marker, netnsInode: "4026532794" }, identity)).toBe(
    false,
  )
  expect(
    markerMatches({ ...marker, pid1StartTicks: "4095117" }, identity),
  ).toBe(false)
  expect(markerMatches({ ...marker, bootId: otherBootId }, identity)).toBe(
    false,
  )
  expect(
    pid1StartTicksFromStat(
      `1 (tini) S ${Array.from({ length: 18 }, (_, i) => i + 1).join(" ")} 4095116`,
    ),
  ).toBe("4095116")
  expect(pid1StartTicksFromStat("malformed")).toBeUndefined()
  expect(parseGuardMarker(JSON.stringify(marker))).toEqual(marker)
  expect(() =>
    parseGuardMarker(JSON.stringify({ ...marker, extra: "unexpected" })),
  ).toThrow(GateError)
  for (const legacy of [
    { ...marker, version: 1 },
    {
      version: 1,
      netnsInode: marker.netnsInode,
      pid1StartTicks: marker.pid1StartTicks,
    },
    { ...marker, bootId: "not-a-boot-id" },
  ]) {
    expect(() => parseGuardMarker(JSON.stringify(legacy))).toThrow(GateError)
  }
  let staleBootNow = 0
  await expect(
    waitForGuard({
      markerPath: "/run/chad-isolation/ready.json",
      timeoutMs: 100,
      intervalMs: 100,
      readMarker: () => JSON.stringify({ ...marker, bootId: otherBootId }),
      identity,
      now: () => staleBootNow,
      sleep: async (duration) => {
        staleBootNow += duration
      },
    }),
  ).rejects.toMatchObject({ reason: "identity_mismatch" })

  const stale = JSON.stringify({
    ...marker,
    netnsInode: "4026532794",
  })
  let now = 0
  let sleeps = 0
  await expect(
    waitForGuard({
      markerPath: "/run/chad-isolation/ready.json",
      timeoutMs: 400,
      intervalMs: 100,
      readMarker: () => stale,
      identity,
      now: () => now,
      sleep: async (duration) => {
        sleeps++
        now += duration
      },
    }),
  ).rejects.toMatchObject({ reason: "identity_mismatch" })
  expect(sleeps).toBeLessThanOrEqual(5)

  let missingNow = 0
  await expect(
    waitForGuard({
      markerPath: "/run/chad-isolation/ready.json",
      timeoutMs: 200,
      intervalMs: 100,
      readMarker: () => {
        throw new GateError("marker_missing")
      },
      identity,
      now: () => missingNow,
      sleep: async (duration) => {
        missingNow += duration
      },
    }),
  ).rejects.toMatchObject({ reason: "timeout" })

  let freshReads = 0
  const fresh = await waitForGuard({
    markerPath: "/run/chad-isolation/ready.json",
    timeoutMs: 400,
    intervalMs: 100,
    readMarker: () => {
      freshReads++
      return JSON.stringify(freshReads < 2 ? { ...marker, version: 1 } : marker)
    },
    identity,
    now: () => 0,
    sleep: async () => undefined,
  })
  expect(fresh).toEqual(identity)
  expect(freshReads).toBe(2)

  const fromProc = currentGateIdentity({
    readLink: () => `net:[${identity.netnsInode}]`,
    readText: (path) =>
      path === "/proc/sys/kernel/random/boot_id"
        ? `${bootId}\n`
        : `1 (tini) S ${Array.from({ length: 18 }, (_, i) => i + 1).join(" ")} 4095116`,
  })
  expect(fromProc).toEqual(identity)
  expect(() =>
    currentGateIdentity({
      readLink: () => `net:[${identity.netnsInode}]`,
      readText: (path) =>
        path === "/proc/sys/kernel/random/boot_id"
          ? "invalid"
          : `1 (tini) S ${Array.from({ length: 18 }, (_, i) => i + 1).join(" ")} 4095116`,
    }),
  ).toThrow(GateError)
})

const decide = (
  path: string,
  init: {
    readonly method?: string
    readonly headers?: Record<string, string>
  } = {},
) => {
  const request = new Request(`https://chad.local.pxp.sh:18443${path}`, init)
  const url = new URL(request.url)
  return decideRelayRequest({
    method: request.method,
    url: `${url.pathname}${url.search}`,
    headers: Object.fromEntries(request.headers),
  })
}

it("relay permits only required native machine paths and rejects identity, browser, Host and path escape injections", () => {
  const auth = { authorization: "Bearer machine-fixture" }
  const allowed = decide("/api/execution/claim", {
    method: "POST",
    headers: {
      ...auth,
      "content-type": "application/json",
      "x-chad-machine-id": "nix-desktop",
      "x-chad-execution": '{"sessionId":"s"}',
      "x-ignored": "drop-me",
    },
  })
  expect(allowed).toMatchObject({
    allow: true,
    method: "POST",
    target: "https://chad.local.pxp.sh/api/execution/claim",
    headers: {
      authorization: "Bearer machine-fixture",
      "x-chad-machine-id": "nix-desktop",
      host: "chad.local.pxp.sh",
      "x-chad-execution": '{"sessionId":"s"}',
    },
  })
  if (allowed.allow) {
    expect(allowed.headers["x-ignored"]).toBeUndefined()
  }
  const list = decide("/api/todos?limit=10&state=open", {
    headers: auth,
  })
  expect(list).toMatchObject({
    allow: true,
    method: "GET",
    target: "https://chad.local.pxp.sh/api/todos?limit=10&state=open",
    headers: { "x-chad-machine-id": "nix-desktop" },
  })
  for (const path of [
    "/api/persistence/plugins/get",
    "/api/persistence/plugins/put-chunk",
    "/api/persistence/notices/list",
    "/api/persistence/notices/acknowledge",
    "/api/persistence/connections/get",
    "/api/timers/save",
    "/api/cron/save",
    "/api/admin/machine/status",
    "/api/connections/ingest",
  ]) {
    const decision = decide(path, {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
    })
    expect(decision.allow, path).toBe(true)
  }
  for (const path of [
    "/api/admin/machines/status",
    "/api/clients/list",
    "/api/sessions/create",
    "/api/machines/register",
    "/api/machines/list",
    "/api/machines/revoke",
    "/api/import/plan",
    "/api/connections/configure",
    "/api/persistence/notices/resolve",
    "/api/persistence/connections/designate",
    "/api/persistence/archive/export",
    "/mcp",
    "/",
  ]) {
    expect(
      decide(path, {
        method: "POST",
        headers: { ...auth, "content-type": "application/json" },
      }).allow,
      path,
    ).toBe(false)
  }
  for (const path of [
    "http://evil.example/api/todos",
    "//evil.example/api/todos",
    "/api/todos/../api/sessions/create",
    "/api/todos%2f..%2fapi/sessions/create",
    "/api/todos\\..\\api\\sessions\\create",
    `/api/todos?limit=${"a".repeat(9000)}`,
  ]) {
    const request = decideRelayRequest({
      method: "GET",
      url: path,
      headers: auth,
    })
    expect(request.allow, path).toBe(false)
  }
  for (const headers of [
    { authorization: "Basic fixture" },
    {},
    { authorization: "Bearer " },
  ]) {
    expect(decide("/api/todos", { headers }).allow).toBe(false)
  }
  for (const forbidden of [
    { "x-chad-client-id": "amp" },
    { "cf-access-jwt-assertion": "jwt" },
    { "cf-access-client-id": "id" },
    { cookie: "session=x" },
    { origin: "https://evil.example" },
    { "x-forwarded-host": "evil.example" },
    { forwarded: "host=evil.example" },
  ]) {
    const decision = decide("/api/todos", {
      headers: { ...auth, ...forbidden },
    })
    expect(decision.allow, JSON.stringify(forbidden)).toBe(false)
  }
  expect(
    decide("/api/todos", {
      headers: { ...auth, "x-chad-machine-id": "other-machine" },
    }).allow,
  ).toBe(false)
  expect(
    decide("/api/todos", {
      method: "POST",
      headers: auth,
    }).allow,
  ).toBe(false)
  expect(
    decide("/api/todos", {
      method: "POST",
      headers: {
        ...auth,
        "content-type": "application/json",
        "content-length": String(isolation.maxBodyBytes + 1),
      },
    }).allow,
  ).toBe(false)
  expect(
    decide("/api/execution/claim", {
      method: "GET",
      headers: auth,
    }).allow,
  ).toBe(false)
  expect(
    decide("/api/machines/connect", {
      method: "POST",
      headers: {
        ...auth,
        "content-type": "application/json",
        "content-length": String(isolation.maxBodyBytes),
      },
    }).allow,
  ).toBe(true)
})
