import { env } from "cloudflare:workers"
import { SELF } from "cloudflare:test"
import { Effect, Schema } from "effect"
import { expect, it } from "vitest"
import type { ClientGrant } from "../src/auth/ClientCredentials.ts"
import * as P from "../src/execution/Protocol.ts"
import worker from "../src/worker.ts"

const ownerToken = "client-integration-owner-fixture-".repeat(2)
const origin = "https://dashboard.example.com"
const bindings = {
  DB: env.DB,
  OWNER_API_TOKEN: ownerToken,
  DASHBOARD_ORIGIN: origin,
  CLUSTER_POOL: SELF,
  CLUSTER_GATEWAY_TOKEN: "entities-proof",
}
const expiresAt = () => Date.now() + 3_600_000
const IssuedCredential = Schema.Struct({
  credential: Schema.String,
  metadata: Schema.Struct({
    clientId: Schema.String,
    revoked: Schema.Boolean,
    revision: Schema.Number,
    revokedAt: Schema.NullOr(Schema.Number),
  }),
})
const RegisteredMachine = Schema.Struct({ token: Schema.String })
const UpdatedClient = Schema.Struct({ revision: Schema.Number })
const RotatedCredential = Schema.Struct({
  credential: Schema.String,
  metadata: Schema.Struct({ revision: Schema.Number }),
})
const MachineList = Schema.Struct({
  machines: Schema.Array(P.Machine),
})
const decode = async <A>(
  response: Response,
  schema: Schema.ConstraintDecoder<A>,
) => {
  const body: unknown = await response.json()
  return Effect.runPromise(Schema.decodeUnknownEffect(schema)(body))
}
const send = (
  path: string,
  body: unknown,
  options: {
    readonly token?: string
    readonly clientId?: string
    readonly machineId?: string
    readonly access?: string
    readonly origin?: string
  } = {},
) =>
  worker.fetch(
    new Request(`https://cloud.example.com${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(options.token === undefined
          ? {}
          : { authorization: `Bearer ${options.token}` }),
        ...(options.clientId === undefined
          ? {}
          : { "x-chad-client-id": options.clientId }),
        ...(options.machineId === undefined
          ? {}
          : { "x-chad-machine-id": options.machineId }),
        ...(options.access === undefined
          ? {}
          : { "cf-access-jwt-assertion": options.access }),
        ...(options.origin === undefined ? {} : { origin: options.origin }),
      },
      body: JSON.stringify(body),
    }),
    bindings,
  )
const get = (
  path: string,
  options: { readonly token?: string; readonly clientId?: string } = {},
) =>
  worker.fetch(
    new Request(`https://cloud.example.com${path}`, {
      headers: {
        ...(options.token === undefined
          ? {}
          : { authorization: `Bearer ${options.token}` }),
        ...(options.clientId === undefined
          ? {}
          : { "x-chad-client-id": options.clientId }),
      },
    }),
    bindings,
  )
const issue = async (clientId: string, grants: ReadonlyArray<ClientGrant>) => {
  const response = await send(
    "/api/clients/issue",
    {
      clientId,
      name: clientId,
      grants,
      expiresAt: expiresAt(),
    },
    { token: ownerToken },
  )
  expect(response.status, await response.clone().text()).toBe(200)
  const issued = await decode(response, IssuedCredential)
  expect(issued.credential.length).toBeGreaterThanOrEqual(32)
  return issued
}
const register = async (machineId: string) => {
  const response = await send(
    "/api/machines/register",
    {
      machineId,
      name: machineId,
      capabilities: ["fixture"],
    },
    { token: ownerToken },
  )
  expect(response.status, await response.clone().text()).toBe(200)
  return decode(response, RegisteredMachine)
}
it("keeps owner-only client lifecycle nonsecret except one-time provisioning and rejects ambiguous credentials", async () => {
  const issued = await issue("amp-lifecycle", [{ _tag: "Workspace" }])
  const before = await send(
    "/api/clients/list",
    { after: null, limit: 10 },
    { clientId: "amp-lifecycle", token: issued.credential },
  )
  expect(before.status).toBe(403)
  const listed = await send(
    "/api/clients/list",
    { after: null, limit: 10 },
    { token: ownerToken },
  )
  expect(listed.status).toBe(200)
  const listedText = await listed.clone().text()
  expect(listedText).toContain("amp-lifecycle")
  expect(listedText).not.toContain(issued.credential)
  expect(listedText).not.toContain("credentialHash")

  const workspacePath = "/api/todos?limit=10"
  expect(
    (
      await get(workspacePath, {
        clientId: "amp-lifecycle",
        token: issued.credential,
      })
    ).status,
  ).toBe(200)
  expect(
    (
      await get(workspacePath, {
        clientId: "amp-lifecycle",
        token: issued.credential,
      })
    ).status,
  ).toBe(200)
  const supplementary = await worker.fetch(
    new Request(`https://cloud.example.com${workspacePath}`, {
      headers: {
        authorization: `Bearer ${issued.credential}`,
        "x-chad-client-id": "amp-lifecycle",
        "cf-access-jwt-assertion": "supplementary-edge-assertion",
      },
    }),
    bindings,
  )
  expect(supplementary.status).toBe(200)
  expect(
    (
      await worker.fetch(
        new Request(`https://cloud.example.com${workspacePath}`, {
          headers: {
            authorization: `Bearer ${issued.credential}`,
            "x-chad-client-id": "amp-lifecycle",
            "cf-access-jwt-assertion": "not-a-valid-edge-assertion",
          },
        }),
        bindings,
      )
    ).status,
  ).toBe(200)

  for (const rejected of [
    await get(workspacePath, { token: issued.credential }),
    await get(workspacePath, {
      clientId: "amp-lifecycle",
      token: ownerToken,
    }),
    await send(
      "/api/todos",
      {
        id: "mixed",
        title: "Mixed",
        description: "",
        project: null,
        priority: 1,
      },
      {
        clientId: "amp-lifecycle",
        token: issued.credential,
        machineId: "desktop-a",
      },
    ),
    await worker.fetch(
      new Request(`https://cloud.example.com${workspacePath}`, {
        headers: {
          authorization: `Bearer wrong-client-token`,
          "x-chad-client-id": "amp-lifecycle",
          "cf-access-jwt-assertion": "would-be-dashboard-access",
        },
      }),
      bindings,
    ),
    await worker.fetch(
      new Request("https://cloud.example.com/api/activity", {
        headers: {
          authorization: `Bearer ${issued.credential}`,
          "x-chad-client-id": "amp-lifecycle",
          "cf-access-jwt-assertion": "supplementary-edge-assertion",
        },
      }),
      bindings,
    ),
  ]) {
    expect(rejected.status).toBe(401)
  }

  const updated = await send(
    "/api/clients/update",
    {
      clientId: "amp-lifecycle",
      expectedRevision: 1,
      grants: [{ _tag: "Workspace" }],
      expiresAt: expiresAt(),
    },
    { token: ownerToken },
  )
  expect(updated.status).toBe(200)
  expect((await decode(updated, UpdatedClient)).revision).toBe(2)
  const rotated = await send(
    "/api/clients/rotate",
    { clientId: "amp-lifecycle", expectedRevision: 2 },
    { token: ownerToken },
  )
  expect(rotated.status).toBe(200)
  const rotatedBody = await decode(rotated, RotatedCredential)
  expect(rotatedBody.credential).not.toBe(issued.credential)
  expect(
    (
      await get(workspacePath, {
        clientId: "amp-lifecycle",
        token: issued.credential,
      })
    ).status,
  ).toBe(401)
  expect(
    (
      await get(workspacePath, {
        clientId: "amp-lifecycle",
        token: rotatedBody.credential,
      })
    ).status,
  ).toBe(200)
  const revoked = await send(
    "/api/clients/revoke",
    { clientId: "amp-lifecycle", expectedRevision: 3 },
    { token: ownerToken },
  )
  expect(revoked.status).toBe(200)
  const revokedText = await revoked.clone().text()
  expect(revokedText).not.toContain(rotatedBody.credential)
  expect(revokedText).not.toContain("credentialHash")
  expect(
    (
      await get(workspacePath, {
        clientId: "amp-lifecycle",
        token: rotatedBody.credential,
      })
    ).status,
  ).toBe(401)
})

it("authorizes workspace, executor and admin clients only through explicit machine-bound capabilities", async () => {
  const machineA = P.MachineId.make("desktop-a")
  const machineB = P.MachineId.make("desktop-b")
  const tokenA = await register(machineA)
  await register(machineB)
  const workspace = await issue("amp-workspace", [{ _tag: "Workspace" }])
  const executor = await issue("amp-executor", [
    { _tag: "Executor", machineIds: [machineA] },
  ])
  const admin = await issue("amp-admin", [
    { _tag: "Admin", machineIds: [machineA] },
  ])
  const adminToken = admin.credential
  const client = (clientId: string, token: string) => ({ clientId, token })

  expect(
    (
      await get(
        "/api/todos?limit=10",
        client("amp-workspace", workspace.credential),
      )
    ).status,
  ).toBe(200)
  expect(
    (
      await send(
        "/api/sessions/create",
        { sessionId: "ws-denied", threadId: "thread-ws", machineId: machineA },
        client("amp-workspace", workspace.credential),
      )
    ).status,
  ).toBe(403)
  expect(
    (
      await send(
        "/api/cron/list",
        { workspaceId: "workspace-a", limit: 10 },
        client("amp-workspace", workspace.credential),
      )
    ).status,
  ).toBe(403)
  expect(
    (
      await send(
        "/api/timers/list",
        { after: null, limit: 16 },
        client("amp-workspace", workspace.credential),
      )
    ).status,
  ).toBe(403)
  expect(
    (await get("/api/todos?limit=10", client("amp-admin", adminToken))).status,
  ).toBe(403)

  expect(
    (
      await send(
        "/api/sessions/create",
        {
          sessionId: "session-a",
          threadId: "thread-a",
          machineId: machineA,
        },
        client("amp-executor", executor.credential),
      )
    ).status,
  ).toBe(200)
  expect(
    (
      await send(
        "/api/sessions/create",
        {
          sessionId: "session-b-denied",
          threadId: "thread-b",
          machineId: machineB,
        },
        client("amp-executor", executor.credential),
      )
    ).status,
  ).toBe(403)
  const owned = await send(
    "/api/sessions/create",
    { sessionId: "session-b", threadId: "thread-owned-b", machineId: machineB },
    { token: ownerToken },
  )
  expect(owned.status).toBe(200)
  expect(
    (
      await send(
        "/api/sessions/get",
        { sessionId: "session-a" },
        client("amp-executor", executor.credential),
      )
    ).status,
  ).toBe(200)
  expect(
    (
      await send(
        "/api/sessions/get",
        { sessionId: "session-b" },
        client("amp-executor", executor.credential),
      )
    ).status,
  ).toBe(403)
  expect(
    (
      await send(
        "/api/sessions/admit",
        {
          sessionId: "session-a",
          expectedMachineId: machineB,
          requestKey: "client-request-a",
          turnId: "client-turn-a",
          payload: { _tag: "Message", text: "Client admitted", source: "amp" },
        },
        client("amp-executor", executor.credential),
      )
    ).status,
  ).toBe(200)
  const ownerAdmit = await send(
    "/api/sessions/admit",
    {
      sessionId: "session-b",
      requestKey: "owner-request-b",
      turnId: "owner-turn-b",
      payload: { _tag: "Message", text: "Owner admitted", source: "owner" },
    },
    { token: ownerToken },
  )
  expect(ownerAdmit.status).toBe(200)
  expect(
    (
      await send(
        "/api/sessions/cancel-pending",
        { requestKey: "client-request-a" },
        client("amp-executor", executor.credential),
      )
    ).status,
  ).toBe(200)
  expect(
    (
      await send(
        "/api/sessions/cancel-pending",
        { requestKey: "owner-request-b" },
        client("amp-executor", executor.credential),
      )
    ).status,
  ).toBe(403)
  expect(
    (
      await send(
        "/api/sessions/active",
        { sessionId: "session-a" },
        client("amp-executor", executor.credential),
      )
    ).status,
  ).toBe(200)
  const sessionAResponse = await send(
    "/api/sessions/get",
    { sessionId: "session-a" },
    client("amp-executor", executor.credential),
  )
  expect(sessionAResponse.status).toBe(200)
  const sessionA = await decode(sessionAResponse, P.Session)
  expect(
    (
      await send(
        "/api/sessions/reset",
        {
          sessionId: "session-a",
          expectedMachineId: machineB,
          successorId: "session-a-successor",
          expectedRevision: sessionA.revision + 1,
          operationId: "guessed-reset-revision",
        },
        client("amp-executor", executor.credential),
      )
    ).status,
  ).toBe(409)
  expect(
    (
      await send(
        "/api/sessions/reassign",
        {
          sessionId: "session-a",
          expectedMachineId: machineB,
          machineId: machineA,
          expectedRevision: sessionA.revision + 1,
        },
        client("amp-executor", executor.credential),
      )
    ).status,
  ).toBe(409)
  const unchangedSession = await decode(
    await send(
      "/api/sessions/get",
      { sessionId: "session-a" },
      client("amp-executor", executor.credential),
    ),
    P.Session,
  )
  expect(unchangedSession).toEqual(sessionA)
  expect(
    (
      await send(
        "/api/execution/work",
        { incarnationId: "process", after: null, limit: 10 },
        client("amp-executor", executor.credential),
      )
    ).status,
  ).toBe(401)
  expect(
    (
      await send(
        "/api/machines/heartbeat",
        { machineId: machineA, incarnationId: "process" },
        client("amp-executor", executor.credential),
      )
    ).status,
  ).toBe(401)
  expect(
    (
      await send(
        "/api/machines/heartbeat",
        { machineId: machineA, incarnationId: "process" },
        {
          clientId: "amp-executor",
          token: executor.credential,
          machineId: machineA,
        },
      )
    ).status,
  ).toBe(401)

  expect(
    (
      await send(
        "/api/connections/configure",
        {
          workspaceId: "workspace-a",
          connectionId: "discord-a",
          connectorId: machineA,
          actorIds: ["owner"],
          expectedRevision: 0,
        },
        client("amp-admin", adminToken),
      )
    ).status,
  ).toBe(200)
  expect(
    (
      await send(
        "/api/connections/configure",
        {
          workspaceId: "workspace-b",
          connectionId: "discord-b",
          connectorId: machineB,
          actorIds: ["owner"],
          expectedRevision: 0,
        },
        client("amp-admin", adminToken),
      )
    ).status,
  ).toBe(403)
  expect(
    (
      await send(
        "/api/admin/machines/status",
        { machineId: machineA, timezone: "UTC" },
        client("amp-admin", adminToken),
      )
    ).status,
  ).toBe(200)
  expect(
    (
      await send(
        "/api/admin/machines/status",
        { machineId: machineB, timezone: "UTC" },
        client("amp-admin", adminToken),
      )
    ).status,
  ).toBe(403)
  const listed = await send(
    "/api/machines/list",
    { after: null, limit: 10 },
    client("amp-admin", adminToken),
  )
  expect(listed.status).toBe(200)
  const listedMachines = (await decode(listed, MachineList)).machines
  expect(listedMachines.map((machine) => machine.machineId)).toEqual([machineA])
  const machine = listedMachines[0]
  if (machine === undefined) throw new Error("Expected registered machine")
  const drainInput = {
    machineId: machineA,
    expectedRevision: machine.revision,
    draining: true,
  }
  for (const options of [
    client("amp-workspace", workspace.credential),
    client("amp-executor", executor.credential),
  ]) {
    expect(
      (await send("/api/machines/set-draining", drainInput, options)).status,
    ).toBe(403)
  }
  expect(
    (
      await send("/api/machines/set-draining", drainInput, {
        token: tokenA.token,
        machineId: machineA,
      })
    ).status,
  ).toBe(401)
  expect(
    (
      await send(
        "/api/machines/set-draining",
        { ...drainInput, machineId: machineB },
        client("amp-admin", adminToken),
      )
    ).status,
  ).toBe(403)
  const drained = await send(
    "/api/machines/set-draining",
    drainInput,
    client("amp-admin", adminToken),
  )
  expect(drained.status).toBe(200)
  const drainingMachine = await decode(drained, P.Machine)
  expect(drainingMachine.draining).toBe(true)
  expect(
    (
      await send(
        "/api/machines/set-draining",
        { ...drainInput, draining: false },
        client("amp-admin", adminToken),
      )
    ).status,
  ).toBe(409)
  const resumed = await send(
    "/api/machines/set-draining",
    {
      ...drainInput,
      draining: false,
      expectedRevision: drainingMachine.revision,
    },
    { token: ownerToken },
  )
  expect(resumed.status).toBe(200)
  expect((await decode(resumed, P.Machine)).draining).toBe(false)
  expect(
    (
      await send(
        "/api/machines/revoke",
        { machineId: machineB },
        client("amp-admin", adminToken),
      )
    ).status,
  ).toBe(403)
  expect(
    (
      await send(
        "/api/admin/machines/revoke",
        { machineId: machineB },
        client("amp-admin", adminToken),
      )
    ).status,
  ).toBe(403)
  expect(
    (
      await send(
        "/api/sessions/create",
        {
          sessionId: "admin-denied",
          threadId: "thread-admin",
          machineId: machineA,
        },
        client("amp-admin", adminToken),
      )
    ).status,
  ).toBe(403)
  expect(
    (
      await send(
        "/api/admin/machines/revoke",
        { machineId: machineA },
        client("amp-admin", adminToken),
      )
    ).status,
  ).toBe(200)
  expect(
    (
      await send(
        "/api/machines/set-draining",
        { ...drainInput, draining: false },
        client("amp-admin", adminToken),
      )
    ).status,
  ).toBe(403)
  expect(
    (
      await send(
        "/api/machines/heartbeat",
        {
          machineId: machineA,
          incarnationId: "fixture-incarnation",
        },
        { token: tokenA.token, machineId: machineA },
      )
    ).status,
  ).toBe(401)
})
