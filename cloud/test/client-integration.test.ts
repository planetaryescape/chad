import { env } from "cloudflare:workers"
import { SELF } from "cloudflare:test"
import { Effect, Schema } from "effect"
import { expect, it } from "vitest"
import type { ClientGrant } from "../src/auth/ClientCredentials.ts"
import { WorkerPair } from "../src/auth/WorkerPairing.ts"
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

it("limits connector clients to intake, resume state and delivery for their assigned connections", async () => {
  const connectorId = P.MachineId.make("hetzner-connector")
  const executorId = P.MachineId.make("desktop-executor")
  await register(connectorId)
  const executorCredential = await register(executorId)
  const executor = { machineId: executorId, token: executorCredential.token }
  const owner = { token: ownerToken }
  const address = { workspaceId: "workspace", connectionId: "discord" }
  const connectionOwner = { workspaceId: address.workspaceId, connectorId }
  for (const connection of [
    address,
    { ...address, workspaceId: "other-workspace" },
    { ...address, connectionId: "other-discord" },
  ]) {
    expect(
      (
        await send(
          "/api/connections/configure",
          {
            ...connection,
            connectorId,
            targetMachineId: executorId,
            producerMachineIds: connection === address ? [executorId] : [],
            actorIds: ["owner"],
            expectedRevision: 0,
          },
          owner,
        )
      ).status,
    ).toBe(200)
  }
  const issued = await send(
    "/api/clients/issue",
    {
      clientId: "hetzner-discord",
      name: "Hetzner Discord",
      grants: [
        { _tag: "Connector", ...connectionOwner, connectionIds: ["discord"] },
        {
          _tag: "Connector",
          workspaceId: address.workspaceId,
          connectorId: executorId,
          connectionIds: ["other-discord"],
        },
      ],
      expiresAt: expiresAt(),
    },
    owner,
  )
  expect(issued.status, await issued.clone().text()).toBe(200)
  const credential = await decode(issued, IssuedCredential)
  const connector = {
    clientId: "hetzner-discord",
    token: credential.credential,
  }
  const policy = await send("/api/connections/policy", address, connector)
  expect(policy.status, await policy.clone().text()).toBe(200)
  expect(await policy.json()).toMatchObject({
    ...address,
    actorIds: ["owner"],
    revision: 1,
  })
  for (const input of [
    { ...address, workspaceId: "other-workspace" },
    { ...address, connectionId: "other-discord" },
  ])
    expect(
      (await send("/api/connections/policy", input, connector)).status,
    ).toBe(403)
  expect(
    (await send("/api/connections/policy", address, executor)).status,
  ).toBe(403)
  const incoming = {
    ...address,
    actorId: "owner",
    threadId: "thread",
    messageId: "message",
    text: "Run on the desktop",
  }
  const admitted = await send("/api/connections/ingest", incoming, connector)
  expect(admitted.status).toBe(200)
  expect(
    await (await send("/api/connections/ingest", incoming, connector)).json(),
  ).toEqual(await admitted.json())
  for (const input of [
    { ...incoming, workspaceId: "other-workspace" },
    { ...incoming, connectionId: "other-discord" },
    { ...incoming, actorId: "stranger" },
  ])
    expect(
      (await send("/api/connections/ingest", input, connector)).status,
    ).toBe(403)

  const resumeAddress = {
    owner: connectionOwner,
    connectionId: "discord",
    shardId: "key-value-store",
  }
  const resume = { _tag: "Json", content: { sequence: 17 } }
  expect(
    (
      await send(
        "/api/persistence/connections/update",
        { ...resumeAddress, expectedRevision: 0, resume },
        connector,
      )
    ).status,
  ).toBe(200)
  const readResume = await send(
    "/api/persistence/connections/get",
    resumeAddress,
    connector,
  )
  expect(await readResume.json()).toMatchObject({ revision: 1, resume })
  for (const input of [
    { ...resumeAddress, connectionId: "other-discord" },
    {
      ...resumeAddress,
      owner: { ...connectionOwner, workspaceId: "other-workspace" },
    },
    {
      ...resumeAddress,
      owner: { ...connectionOwner, connectorId: executorId },
    },
    { ...resumeAddress, shardId: "timer-target/private" },
  ])
    expect(
      (await send("/api/persistence/connections/get", input, connector)).status,
    ).toBe(403)

  const scope = {
    _tag: "Machine",
    workspaceId: "workspace",
    machineId: executorId,
  }
  const noticeAddress = {
    owner: connectionOwner,
    scope,
    connectionId: "discord",
    key: "answer",
  }
  const intent = {
    owner: connectionOwner,
    scope,
    key: "answer",
    mode: "Raise",
    text: "Persisted answer",
    target: { connectionId: "discord", threadId: "thread", direct: true },
  }
  const producer = {
    _tag: "Producer",
    workspaceId: "workspace",
    machineId: executorId,
  }
  const producerIntent = { ...intent, owner: producer }
  expect(
    (
      await send(
        "/api/persistence/notices/record-intent",
        producerIntent,
        executor,
      )
    ).status,
  ).toBe(200)
  for (const body of [
    { ...producerIntent, owner: { ...producer, machineId: connectorId } },
    { ...producerIntent, scope: { ...scope, machineId: connectorId } },
    {
      ...producerIntent,
      scope: { _tag: "Workspace", workspaceId: "workspace" },
    },
    {
      ...producerIntent,
      owner: { ...producer, workspaceId: "other-workspace" },
    },
    {
      ...producerIntent,
      target: { ...intent.target, connectionId: "other-discord" },
    },
  ])
    expect(
      (await send("/api/persistence/notices/record-intent", body, executor))
        .status,
    ).toBe(403)
  expect(
    (
      await send(
        "/api/persistence/notices/get",
        { ...noticeAddress, owner: producer },
        executor,
      )
    ).status,
  ).toBe(200)
  const pending = await send(
    "/api/persistence/notices/list",
    {
      owner: connectionOwner,
      scope,
      connectionId: "discord",
      phase: "Pending",
      limit: 10,
    },
    connector,
  )
  expect(pending.status).toBe(200)
  expect(await pending.json()).toMatchObject({
    items: [{ key: "answer", delivery: { _tag: "Pending" } }],
  })
  const deliveryList = {
    owner: connectionOwner,
    connectionId: "discord",
    phase: "Pending",
    limit: 10,
  }
  expect(
    await (
      await send("/api/persistence/notices/deliveries", deliveryList, connector)
    ).json(),
  ).toMatchObject({ items: [{ scope, key: "answer" }], next: null })
  expect(
    (
      await send(
        "/api/persistence/notices/deliveries",
        { ...deliveryList, connectionId: "other-discord" },
        connector,
      )
    ).status,
  ).toBe(403)
  const reservation = {
    ...noticeAddress,
    generation: 1,
    expectedRevision: 1,
    reservationId: "delivery-attempt",
  }
  expect(
    (await send("/api/persistence/notices/reserve", reservation, executor))
      .status,
  ).toBe(403)
  const reserved = await send(
    "/api/persistence/notices/reserve",
    reservation,
    connector,
  )
  expect(reserved.status).toBe(200)
  expect(await reserved.json()).toMatchObject({
    _tag: "Granted",
    dispatch: { text: "Persisted answer" },
  })
  expect(
    await (
      await send("/api/persistence/notices/reserve", reservation, connector)
    ).json(),
  ).toMatchObject({ _tag: "AlreadyReserved" })
  expect(
    (
      await send(
        "/api/persistence/notices/acknowledge",
        {
          ...noticeAddress,
          generation: 1,
          reservationId: "delivery-attempt",
          result: "Unknown",
        },
        connector,
      )
    ).status,
  ).toBe(200)
  const crossConnection = { ...noticeAddress, connectionId: "other-discord" }
  expect(
    (await send("/api/persistence/notices/get", crossConnection, connector))
      .status,
  ).toBe(403)

  const preserved = await send(
    "/api/connections/configure",
    {
      ...address,
      connectorId,
      actorIds: ["owner"],
      expectedRevision: 1,
    },
    owner,
  )
  expect(await preserved.json()).toMatchObject({
    producerMachineIds: [executorId],
    revision: 2,
  })
  expect(
    (
      await send(
        "/api/persistence/notices/clear",
        { ...noticeAddress, owner: producer },
        executor,
      )
    ).status,
  ).toBe(200)
  expect(
    (
      await send(
        "/api/connections/configure",
        {
          ...address,
          connectorId,
          actorIds: ["owner"],
          producerMachineIds: [],
          expectedRevision: 2,
        },
        owner,
      )
    ).status,
  ).toBe(200)
  expect(
    (
      await send(
        "/api/persistence/notices/record-intent",
        producerIntent,
        executor,
      )
    ).status,
  ).toBe(403)

  for (const [path, body] of [
    [
      "/api/connections/configure",
      { ...address, connectorId, actorIds: ["owner"], expectedRevision: 1 },
    ],
    [
      "/api/persistence/connections/designate",
      { owner: connectionOwner, connectionId: "discord" },
    ],
    [
      "/api/persistence/connections/list",
      { owner: connectionOwner, connectionId: "discord", limit: 10 },
    ],
    ["/api/persistence/notices/record-intent", { ...intent, key: "forged" }],
    ["/api/persistence/notices/clear", noticeAddress],
    [
      "/api/persistence/notices/resolve",
      {
        ...noticeAddress,
        generation: 1,
        reservationId: "delivery-attempt",
        result: "NotDelivered",
        evidence: "manual-evidence",
      },
    ],
    [
      "/api/persistence/plugins/get",
      { scope, plugin: "private", key: "secret" },
    ],
    [
      "/api/sessions/create",
      {
        sessionId: "connector-denied",
        threadId: "denied",
        machineId: executorId,
      },
    ],
    ["/api/machines/list", { after: null, limit: 10 }],
  ] as const)
    expect((await send(path, body, connector)).status, path).toBe(403)
  expect((await get("/api/todos?limit=10", connector)).status).toBe(403)
  expect((await get("/api/notes?limit=10", connector)).status).toBe(403)
  expect(
    (
      await send(
        "/api/execution/work",
        { incarnationId: "process", after: null, limit: 10 },
        connector,
      )
    ).status,
  ).toBe(401)
  expect(
    (
      await send(
        "/api/clients/revoke",
        { clientId: connector.clientId, expectedRevision: 1 },
        owner,
      )
    ).status,
  ).toBe(200)
  expect(
    (await send("/api/connections/ingest", incoming, connector)).status,
  ).toBe(401)
  expect(
    (await send("/api/persistence/notices/get", noticeAddress, connector))
      .status,
  ).toBe(401)
  expect(
    await (
      await send("/api/persistence/notices/get", noticeAddress, owner)
    ).json(),
  ).toMatchObject({ delivery: { _tag: "Observed", result: "Unknown" } })
})

it("binds intake, resume and delivery to a connector tenure without duplicating messages when an identity returns", async () => {
  const firstMachine = await register("connector-a")
  await register("connector-b")
  await register("executor")
  const owner = { token: ownerToken }
  const original = {
    workspaceId: "workspace",
    connectorId: P.MachineId.make("connector-a"),
  }
  const grant = {
    _tag: "Connector",
    ...original,
    connectionIds: ["discord"],
  } as const
  const issued = await issue("tenure-original", [grant])
  const old = { clientId: "tenure-original", token: issued.credential }
  expect(
    (
      await send(
        "/api/connections/configure",
        {
          ...original,
          connectionId: "discord",
          targetMachineId: "executor",
          producerMachineIds: ["executor"],
          actorIds: ["owner"],
          expectedRevision: 0,
        },
        owner,
      )
    ).status,
  ).toBe(200)
  const resume = {
    _tag: "Json",
    content: { sessionId: "preserved", sequence: 42 },
  }
  const address = {
    owner: original,
    connectionId: "discord",
    shardId: "key-value-store",
  }
  expect(
    (
      await send(
        "/api/persistence/connections/update",
        { ...address, expectedRevision: 0, resume },
        old,
      )
    ).status,
  ).toBe(200)
  const notice = {
    owner: original,
    scope: { _tag: "Workspace", workspaceId: "workspace" },
    key: "persisted-reply",
    target: { connectionId: "discord", threadId: "thread", direct: true },
    text: "Keep this reply",
    mode: "Raise",
  }
  expect(
    (await send("/api/persistence/notices/record-intent", notice, owner))
      .status,
  ).toBe(200)
  const message = {
    workspaceId: original.workspaceId,
    connectionId: "discord",
    actorId: "owner",
    threadId: "preserved-thread",
    messageId: "before-handover",
    text: "Preserve the original conversation",
  }
  const accepted = await send("/api/connections/ingest", message, old)
  expect(accepted.status, await accepted.clone().text()).toBe(200)
  const receipt = await accepted.json()
  const target = {
    workspaceId: message.workspaceId,
    connectionId: message.connectionId,
    threadId: message.threadId,
    actorId: message.actorId,
  }
  const command = {
    ...target,
    eventId: "claimed-before-handover",
    command: "safe",
  }
  const claimed = await send("/api/connections/commands/claim", command, old)
  expect(claimed.status, await claimed.clone().text()).toBe(200)
  expect(await claimed.json()).toEqual({ claimed: true })
  let previousConnectorId = "connector-a"
  let policyRevision = 1
  for (const [connectorId, ownershipGeneration] of [
    ["connector-b", 2],
    ["connector-a", 3],
  ] as const) {
    const transfer = {
      workspaceId: original.workspaceId,
      connectionId: "discord",
      operationId: `transfer-${ownershipGeneration}`,
      expectedConnectorId: previousConnectorId,
      expectedOwnershipGeneration: ownershipGeneration - 1,
      expectedPolicyRevision: policyRevision,
      connectorId,
      previousConnectorStopped: true,
    }
    for (const invalid of [
      { ...transfer, previousConnectorStopped: false },
      { ...transfer, connectorId: previousConnectorId },
    ])
      expect(
        (await send("/api/connections/transfer", invalid, owner)).status,
      ).toBe(400)
    expect(
      (
        await send(
          "/api/connections/transfer",
          { ...transfer, connectorId: "missing" },
          owner,
        )
      ).status,
    ).toBe(409)
    const currentOwner = {
      ...original,
      connectorId: previousConnectorId,
      ownershipGeneration: ownershipGeneration - 1,
    }
    const uncertain = {
      owner: currentOwner,
      scope: notice.scope,
      connectionId: "discord",
      key: `uncertain-${ownershipGeneration}`,
    }
    expect(
      (
        await send(
          "/api/persistence/notices/record-intent",
          {
            ...notice,
            owner: currentOwner,
            key: uncertain.key,
          },
          owner,
        )
      ).status,
    ).toBe(200)
    expect(
      (
        await send(
          "/api/persistence/notices/reserve",
          {
            ...uncertain,
            generation: 1,
            expectedRevision: 1,
            reservationId: uncertain.key,
          },
          owner,
        )
      ).status,
    ).toBe(200)
    expect(
      (await send("/api/connections/transfer", transfer, owner)).status,
    ).toBe(409)
    expect(
      (
        await send(
          "/api/persistence/notices/acknowledge",
          {
            ...uncertain,
            generation: 1,
            reservationId: uncertain.key,
            result: "Unknown",
          },
          owner,
        )
      ).status,
    ).toBe(200)
    expect(
      (await send("/api/connections/transfer", transfer, old)).status,
    ).toBe(401)
    expect(
      (
        await send(
          "/api/connections/transfer",
          {
            ...transfer,
            expectedPolicyRevision: policyRevision + 1,
          },
          owner,
        )
      ).status,
    ).toBe(409)
    const contenders = [
      transfer,
      { ...transfer, operationId: `competing-${ownershipGeneration}` },
    ]
    const results = await Promise.all(
      contenders.map((input) =>
        send("/api/connections/transfer", input, owner),
      ),
    )
    expect(results.map((result) => result.status).toSorted()).toEqual([
      200, 409,
    ])
    const winner = results.findIndex((result) => result.status === 200)
    const winningInput = contenders[winner]
    const winningResponse = results[winner]
    if (winningInput === undefined || winningResponse === undefined)
      throw new Error("Missing successful transfer")
    const transferred: unknown = await winningResponse.json()
    expect(transferred).toMatchObject({
      connectorId,
      ownershipGeneration,
      policyRevision,
    })
    const repeated = await send(
      "/api/connections/transfer",
      winningInput,
      owner,
    )
    expect(repeated.status).toBe(200)
    expect(await repeated.json()).toEqual(transferred)
    expect(
      (
        await send(
          "/api/connections/transfer",
          { ...winningInput, connectorId: "missing" },
          owner,
        )
      ).status,
    ).toBe(409)
    expect(
      (
        await send(
          "/api/connections/configure",
          {
            ...original,
            connectorId,
            ownershipGeneration,
            connectionId: "discord",
            targetMachineId: "executor",
            producerMachineIds: ["executor"],
            actorIds: ["owner"],
            expectedRevision: policyRevision,
          },
          owner,
        )
      ).status,
    ).toBe(200)
    policyRevision++
    previousConnectorId = connectorId
    const current = { ...original, connectorId, ownershipGeneration }
    const retained = await send(
      "/api/persistence/notices/get",
      {
        ...uncertain,
        owner: current,
      },
      owner,
    )
    expect(retained.status).toBe(200)
    expect(await retained.json()).toMatchObject({
      delivery: { _tag: "Observed", result: "Unknown" },
    })
    expect((await send("/api/connections/ingest", message, old)).status).toBe(
      403,
    )
    for (const [path, input] of [
      ["current", target],
      ["commands/claim", command],
      [
        "policy",
        { workspaceId: target.workspaceId, connectionId: target.connectionId },
      ],
    ] as const)
      expect((await send(`/api/connections/${path}`, input, old)).status).toBe(
        403,
      )
    expect(
      (
        await send("/api/connections/ingest", message, {
          machineId: "connector-a",
          token: firstMachine.token,
        })
      ).status,
    ).toBe(403)
    for (const actor of [original, current])
      expect(
        (
          await send(
            "/api/persistence/connections/get",
            { ...address, owner: actor },
            old,
          )
        ).status,
      ).toBe(403)
    expect(
      (
        await send(
          "/api/persistence/connections/get",
          { ...address, owner: current },
          { machineId: "connector-a", token: firstMachine.token },
        )
      ).status,
    ).toBe(403)
    expect(
      (
        await send(
          "/api/persistence/notices/record-intent",
          {
            ...notice,
            owner: {
              _tag: "Producer",
              workspaceId: "workspace",
              machineId: "connector-a",
            },
            scope: {
              _tag: "Machine",
              workspaceId: "workspace",
              machineId: "connector-a",
            },
          },
          { machineId: "connector-a", token: firstMachine.token },
        )
      ).status,
    ).toBe(403)
    const deliveries = {
      owner: current,
      connectionId: "discord",
      phase: "Pending",
      limit: 10,
    }
    expect(
      (await send("/api/persistence/notices/deliveries", deliveries, old))
        .status,
    ).toBe(403)
    const clientId = `tenure-${ownershipGeneration}`
    const fresh = await issue(clientId, [
      {
        ...grant,
        connectorId: P.MachineId.make(connectorId),
        ownershipGeneration,
      },
    ])
    const credential = { clientId, token: fresh.credential }
    const policy = await send(
      "/api/connections/policy",
      {
        workspaceId: target.workspaceId,
        connectionId: target.connectionId,
      },
      credential,
    )
    expect(policy.status, await policy.clone().text()).toBe(200)
    expect(await policy.json()).toMatchObject({ actorIds: ["owner"] })
    const currentSession = await send(
      "/api/connections/current",
      target,
      credential,
    )
    expect(currentSession.status, await currentSession.clone().text()).toBe(200)
    expect(await currentSession.json()).toMatchObject({
      session: { machineId: "executor" },
    })
    const replayedCommand = await send(
      "/api/connections/commands/claim",
      command,
      credential,
    )
    expect(replayedCommand.status, await replayedCommand.clone().text()).toBe(
      200,
    )
    expect(await replayedCommand.json()).toEqual({ claimed: false })
    const nextCommand = {
      ...command,
      eventId: `claimed-after-${ownershipGeneration}`,
    }
    const newClaim = await send(
      "/api/connections/commands/claim",
      nextCommand,
      credential,
    )
    expect(newClaim.status, await newClaim.clone().text()).toBe(200)
    expect(await newClaim.json()).toEqual({ claimed: true })
    expect(
      (
        await send(
          "/api/connections/commands/claim",
          { ...nextCommand, command: "model" },
          credential,
        )
      ).status,
    ).toBe(409)
    for (const invalid of [
      { ...target, actorId: "stranger" },
      { ...target, workspaceId: "other-workspace" },
      { ...target, connectionId: "other-discord" },
    ]) {
      expect(
        (await send("/api/connections/current", invalid, credential)).status,
      ).toBe(403)
      expect(
        (
          await send(
            "/api/connections/commands/claim",
            { ...command, ...invalid },
            credential,
          )
        ).status,
      ).toBe(403)
    }
    for (const path of [
      "/api/connections/commands/continue-secret",
      "/api/connections/commands/claim-reset",
      "/api/execution/resets/list",
    ])
      expect((await send(path, {}, credential)).status).toBe(403)
    const ambiguousId = `ambiguous-${ownershipGeneration}`
    const ambiguous = await issue(ambiguousId, [
      grant,
      {
        ...grant,
        connectorId: P.MachineId.make(connectorId),
        ownershipGeneration,
      },
    ])
    for (const [path, input] of [
      ["/api/connections/commands/claim", nextCommand],
      ["/api/connections/current", target],
      ["/api/connections/ingest", message],
    ] as const)
      expect(
        (
          await send(path, input, {
            clientId: ambiguousId,
            token: ambiguous.credential,
          })
        ).status,
      ).toBe(403)
    const replay = await send("/api/connections/ingest", message, credential)
    expect(replay.status, await replay.clone().text()).toBe(200)
    expect(await replay.json()).toEqual(receipt)
    const next = await send(
      "/api/connections/ingest",
      {
        ...message,
        messageId: `after-${ownershipGeneration}`,
      },
      credential,
    )
    expect(next.status, await next.clone().text()).toBe(200)
    expect(await next.json()).toMatchObject({ _tag: "Admitted" })
    const read = await send(
      "/api/persistence/connections/get",
      { ...address, owner: current },
      credential,
    )
    expect(read.status, await read.clone().text()).toBe(200)
    expect(await read.json()).toMatchObject({ resume, revision: 1 })
    const pending = await send(
      "/api/persistence/notices/deliveries",
      deliveries,
      credential,
    )
    expect(pending.status).toBe(200)
    expect(await pending.json()).toMatchObject({
      items: [
        { key: notice.key, text: notice.text, delivery: { _tag: "Pending" } },
      ],
    })
    expect(
      (await send("/api/persistence/connections/get", address, credential))
        .status,
    ).toBe(403)
  }
  expect(
    await env.DB.prepare(
      "SELECT COUNT(*) AS count FROM execution_requests",
    ).first("count"),
  ).toBe(3)
  expect(
    await env.DB.prepare("SELECT machine_id FROM execution_sessions").first(
      "machine_id",
    ),
  ).toBe("executor")
})

it("pairs a worker with owner-selected capabilities without delivering an owner key or losing collection on retry", async () => {
  const id = "aaaabbbb-1111-4111-8111-111111111111"
  const machineId = "paired-executor"
  const token = "worker-owned-secret-fixture-".repeat(2)
  const hash = [
    ...new Uint8Array(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token)),
    ),
  ]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("")
  const input = {
    id,
    machineId,
    name: "My second executor",
    capabilities: ["calendar", "browser"],
    credentialHash: hash,
  }
  const begin = await send("/api/workers/pair/begin", input)
  expect(begin.status, await begin.clone().text()).toBe(200)
  const pair = await decode(begin, WorkerPair)
  expect(pair).toMatchObject({
    state: "Pending",
    revision: 1,
    code: "AAAABBBB",
    approvedCapabilities: [],
  })
  expect(JSON.stringify(pair)).not.toContain(hash)
  expect((await send("/api/workers/pair/begin", input)).status).toBe(200)
  expect(
    (await send("/api/workers/pair/begin", { ...input, name: "Different" }))
      .status,
  ).toBe(409)
  const status = () => send("/api/workers/pair/status", { id }, { token })
  const identity = {
    machineId,
    incarnationId: "pairing-fixture",
    protocolVersion: 1,
  }
  expect(
    (await send("/api/machines/connect", identity, { machineId, token }))
      .status,
  ).toBe(401)
  expect(
    (await send("/api/workers/pair/status", { id }, { token: "wrong" })).status,
  ).toBe(401)
  expect((await decode(await status(), WorkerPair)).state).toBe("Pending")
  const owner = { token: ownerToken, origin }
  const decision = {
    id,
    expectedRevision: pair.revision,
    capabilities: ["calendar"],
  }
  expect(
    (await send("/api/workers/pair/review", { code: pair.code })).status,
  ).toBe(401)
  expect(
    (
      await send("/api/workers/pair/approve", decision, {
        token: ownerToken,
        origin: "https://wrong.example",
      })
    ).status,
  ).toBe(403)
  const client = await issue("pairing-workspace", [{ _tag: "Workspace" }])
  expect(
    (
      await send("/api/workers/pair/approve", decision, {
        clientId: "pairing-workspace",
        token: client.credential,
        origin,
      })
    ).status,
  ).toBe(401)
  expect(
    (
      await send(
        "/api/workers/pair/approve",
        { ...decision, capabilities: ["unrequested"] },
        owner,
      )
    ).status,
  ).toBe(400)
  expect(
    (
      await send(
        "/api/workers/pair/approve",
        { ...decision, expectedRevision: 9 },
        owner,
      )
    ).status,
  ).toBe(409)
  const approved = await send("/api/workers/pair/approve", decision, owner)
  expect(approved.status).toBe(200)
  expect((await decode(approved, WorkerPair)).state).toBe("Approved")
  expect(
    (await send("/api/workers/pair/approve", decision, owner)).status,
  ).toBe(200)
  expect(
    (await send("/api/workers/pair/deny", { id, expectedRevision: 1 }, owner))
      .status,
  ).toBe(409)
  expect(
    (await send("/api/machines/connect", identity, { machineId, token }))
      .status,
  ).toBe(401)
  const collectors = await Promise.all([status(), status()])
  for (const collected of collectors) {
    expect(collected.status, await collected.clone().text()).toBe(200)
    expect((await decode(collected, WorkerPair)).state).toBe("Collected")
  }
  expect((await decode(await status(), WorkerPair)).state).toBe("Collected")
  expect(
    (await send("/api/workers/pair/approve", decision, owner)).status,
  ).toBe(200)
  const listed = await decode(
    await send(
      "/api/machines/list",
      { after: null, limit: 100 },
      { token: ownerToken },
    ),
    MachineList,
  )
  expect(listed.machines).toHaveLength(1)
  expect(listed.machines[0]).toMatchObject({
    machineId,
    capabilities: ["calendar"],
    readyCapabilities: [],
    incarnationId: null,
    presence: "ContactLost",
  })
  expect(
    (await send("/api/machines/connect", identity, { machineId, token }))
      .status,
  ).toBe(200)
  expect(
    (await send("/api/machines/revoke", { machineId }, { token: ownerToken }))
      .status,
  ).toBe(200)
  await status()
  expect(
    (await send("/api/machines/connect", identity, { machineId, token }))
      .status,
  ).toBe(401)
})

it("enrolls a reviewed connector tenure without executor access and revokes it through the machine inventory", async () => {
  const id = "aabbccdd-1111-4111-8111-111111111111"
  const machineId = P.MachineId.make("paired-connector")
  const token = "connector-owned-secret-fixture-".repeat(2)
  const credentialHash = Array.from(
    new Uint8Array(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token)),
    ),
    (byte) => byte.toString(16).padStart(2, "0"),
  ).join("")
  const connector = {
    workspaceId: "workspace",
    connectionId: "discord",
    ownershipGeneration: 1,
  }
  const address = {
    workspaceId: connector.workspaceId,
    connectionId: connector.connectionId,
  }
  const input = {
    id,
    machineId,
    name: "Hetzner connector",
    capabilities: [],
    credentialHash,
    connector,
  }
  const clientId = `connector-${id}`
  const client = { clientId, token }
  const owner = { token: ownerToken, origin }
  const status = () => send("/api/workers/pair/status", { id }, { token })
  const policy = () => send("/api/connections/policy", address, client)
  const decision = { id, expectedRevision: 1, capabilities: [], connector }
  const pair = await decode(
    await send("/api/workers/pair/begin", input),
    WorkerPair,
  )
  expect(pair).toMatchObject({ connector, state: "Pending" })
  expect(JSON.stringify(pair)).not.toContain(credentialHash)
  expect(JSON.stringify(pair)).not.toContain(token)
  expect((await policy()).status).toBe(401)
  expect((await decode(await status(), WorkerPair)).state).toBe("Pending")
  for (const changed of [
    { ...connector, workspaceId: "other" },
    { ...connector, connectionId: "other" },
    { ...connector, ownershipGeneration: 2 },
  ]) {
    expect(
      (await send("/api/workers/pair/begin", { ...input, connector: changed }))
        .status,
    ).toBe(409)
    expect(
      (
        await send(
          "/api/workers/pair/approve",
          { ...decision, connector: changed },
          owner,
        )
      ).status,
    ).toBe(400)
  }
  const { connector: _, ...executorInput } = input
  expect((await send("/api/workers/pair/begin", executorInput)).status).toBe(
    409,
  )
  expect(
    (
      await send("/api/workers/pair/begin", {
        ...input,
        capabilities: ["browser"],
      })
    ).status,
  ).toBe(400)
  expect(
    (
      await send(
        "/api/workers/pair/approve",
        { id, expectedRevision: 1, capabilities: [] },
        owner,
      )
    ).status,
  ).toBe(400)
  expect(
    (
      await send(
        "/api/workers/pair/approve",
        { ...decision, capabilities: ["browser"] },
        owner,
      )
    ).status,
  ).toBe(400)
  const review = await send(
    "/api/workers/pair/review",
    { code: pair.code },
    owner,
  )
  expect(await decode(review, WorkerPair)).toEqual(pair)
  expect(
    (await send("/api/workers/pair/approve", decision, owner)).status,
  ).toBe(200)
  expect((await policy()).status).toBe(401)
  for (const collected of await Promise.all([status(), status()])) {
    expect(collected.status, await collected.clone().text()).toBe(200)
    expect(await decode(collected, WorkerPair)).toMatchObject({
      state: "Collected",
      clientId,
      connector,
      revision: 3,
    })
  }
  const installed = await env.DB.prepare(
    "SELECT * FROM client_credentials WHERE client_id = ?",
  )
    .bind(clientId)
    .first()
  expect(installed).toMatchObject({
    credential_hash: credentialHash,
    revision: 1,
    revoked: 0,
  })
  expect(installed?.expires_at).toBe(
    Number(installed?.created_at) + 365 * 86400000,
  )
  expect(JSON.parse(String(installed?.grants))).toEqual([
    {
      _tag: "Connector",
      workspaceId: connector.workspaceId,
      connectorId: machineId,
      connectionIds: [connector.connectionId],
      ownershipGeneration: 1,
    },
  ])
  expect(
    (
      await env.DB.prepare(
        "SELECT COUNT(*) AS n FROM execution_machines",
      ).first()
    )?.n,
  ).toBe(1)
  // Collection grants the reviewed identity; it neither configures nor owns a connection.
  expect(
    (
      await env.DB.prepare(
        "SELECT COUNT(*) AS n FROM connection_policies",
      ).first()
    )?.n,
  ).toBe(0)
  expect(
    (
      await env.DB.prepare(
        "SELECT COUNT(*) AS n FROM persistence_connection_owners",
      ).first()
    )?.n,
  ).toBe(0)
  expect((await policy()).status).toBe(404)
  await register("z-executor")
  expect(
    (
      await send(
        "/api/connections/configure",
        {
          ...connector,
          connectorId: machineId,
          targetMachineId: "z-executor",
          producerMachineIds: ["z-executor"],
          actorIds: ["owner"],
          expectedRevision: 0,
        },
        owner,
      )
    ).status,
  ).toBe(200)
  await env.DB.prepare(
    "UPDATE execution_machines SET last_seen_at = 0 WHERE machine_id = ?",
  )
    .bind(machineId)
    .run()
  expect((await policy()).status).toBe(200)
  const list = await decode(
    await send("/api/machines/list", { after: null, limit: 100 }, owner),
    MachineList,
  )
  expect(list.machines[0]).toMatchObject({
    machineId,
    role: "Connector",
    presence: "Connected",
    capabilities: [],
    readyCapabilities: [],
    incarnationId: null,
  })
  expect(list.machines[1]).toMatchObject({
    machineId: "z-executor",
    role: "Executor",
  })
  expect(list.machines[0]?.lastSeenAt).toBeGreaterThan(0)
  for (const target of [
    { ...address, workspaceId: "other" },
    { ...address, connectionId: "other" },
  ])
    expect((await send("/api/connections/policy", target, client)).status).toBe(
      403,
    )
  expect(
    (await send("/api/connections/policy", address, { token })).status,
  ).toBe(403)
  expect(
    (
      await send("/api/connections/policy", address, {
        clientId: "wrong",
        token,
      })
    ).status,
  ).toBe(401)
  for (const credentials of [{ machineId, token }, client])
    expect(
      (
        await send(
          "/api/machines/connect",
          { machineId, incarnationId: "forbidden", protocolVersion: 1 },
          credentials,
        )
      ).status,
    ).toBe(401)
  expect((await get("/api/todos?limit=10", client)).status).toBe(403)
  expect(
    (await send("/api/machines/list", { after: null, limit: 10 }, client))
      .status,
  ).toBe(403)
  expect(
    (await send("/api/machines/revoke", { machineId }, client)).status,
  ).toBe(403)
  expect(
    (
      await send(
        "/api/connections/configure",
        {
          ...connector,
          connectorId: machineId,
          actorIds: [],
          expectedRevision: 1,
        },
        client,
      )
    ).status,
  ).toBe(403)

  // A later tenure of the same machine must not make this credential current again.
  await register("next-connector")
  for (const [previous, next, generation] of [
    [machineId, "next-connector", 1],
    ["next-connector", machineId, 2],
  ] as const)
    expect(
      (
        await send(
          "/api/connections/transfer",
          {
            ...address,
            operationId: `enrollment-transfer-${generation}`,
            expectedConnectorId: previous,
            expectedOwnershipGeneration: generation,
            expectedPolicyRevision: 1,
            connectorId: next,
            previousConnectorStopped: true,
          },
          owner,
        )
      ).status,
    ).toBe(200)
  expect((await policy()).status).toBe(403)
  await status()
  expect(
    await env.DB.prepare("SELECT * FROM client_credentials WHERE client_id = ?")
      .bind(clientId)
      .first(),
  ).toEqual(installed)

  const other = await issue("unrelated-connector", [
    {
      _tag: "Connector",
      workspaceId: "workspace",
      connectorId: P.MachineId.make("next-connector"),
      connectionIds: ["other"],
    },
  ])
  const mixed = await issue("mixed-client", [
    { _tag: "Workspace" },
    {
      _tag: "Connector",
      workspaceId: "workspace",
      connectorId: machineId,
      connectionIds: ["discord"],
    },
  ])
  await env.DB.prepare(
    "CREATE TRIGGER reject_connector_revoke BEFORE UPDATE ON client_credentials WHEN NEW.revoked = 1 BEGIN SELECT RAISE(ABORT, 'fixture revocation failure'); END",
  ).run()
  expect(
    (await send("/api/machines/revoke", { machineId }, owner)).status,
  ).toBe(503)
  expect(
    (
      await env.DB.prepare(
        "SELECT revoked FROM execution_machines WHERE machine_id = ?",
      )
        .bind(machineId)
        .first()
    )?.revoked,
  ).toBe(0)
  expect(
    (
      await env.DB.prepare(
        "SELECT revoked FROM client_credentials WHERE client_id = ?",
      )
        .bind(clientId)
        .first()
    )?.revoked,
  ).toBe(0)
  await env.DB.prepare("DROP TRIGGER reject_connector_revoke").run()
  expect(
    (await send("/api/machines/revoke", { machineId }, owner)).status,
  ).toBe(200)
  expect(
    (
      await env.DB.prepare(
        "SELECT revoked FROM client_credentials WHERE client_id = ?",
      )
        .bind(clientId)
        .first()
    )?.revoked,
  ).toBe(1)
  const revoked = await env.DB.prepare(
    "SELECT * FROM client_credentials WHERE client_id = ?",
  )
    .bind(clientId)
    .first()
  expect((await decode(await status(), WorkerPair)).state).toBe("Collected")
  expect(
    (await send("/api/workers/pair/approve", decision, owner)).status,
  ).toBe(200)
  expect((await send("/api/workers/pair/begin", input)).status).toBe(200)
  expect(
    await env.DB.prepare("SELECT * FROM client_credentials WHERE client_id = ?")
      .bind(clientId)
      .first(),
  ).toEqual(revoked)
  expect((await policy()).status).toBe(401)
  expect(
    (
      await get("/api/todos?limit=10", {
        clientId: "mixed-client",
        token: mixed.credential,
      })
    ).status,
  ).toBe(200)
  expect(
    (
      await env.DB.prepare(
        "SELECT revoked FROM client_credentials WHERE client_id = ?",
      )
        .bind(other.metadata.clientId)
        .first()
    )?.revoked,
  ).toBe(0)
})

it("bounds pairing intake and prevents expired or denied requests from registering a worker", async () => {
  const hash = "a".repeat(64)
  const make = (n: number) => ({
    id: `${n.toString(16).padStart(8, "0")}-1111-4111-8111-111111111111`,
    machineId: `pair-${n}`,
    name: "Executor",
    capabilities: [],
    credentialHash: hash,
  })
  const owner = { token: ownerToken, origin }
  const first = await decode(
    await send("/api/workers/pair/begin", make(1)),
    WorkerPair,
  )
  expect(
    (
      await send(
        "/api/workers/pair/deny",
        { id: first.id, expectedRevision: 1 },
        owner,
      )
    ).status,
  ).toBe(200)
  expect(
    (
      await send(
        "/api/workers/pair/deny",
        { id: first.id, expectedRevision: 1 },
        owner,
      )
    ).status,
  ).toBe(200)
  expect(
    (
      await send(
        "/api/workers/pair/approve",
        { id: first.id, expectedRevision: 1, capabilities: [] },
        owner,
      )
    ).status,
  ).toBe(409)
  const expired = await decode(
    await send("/api/workers/pair/begin", make(2)),
    WorkerPair,
  )
  await env.DB.prepare("UPDATE worker_pairs SET expires_at = ? WHERE id = ?")
    .bind(Date.now() - 1, expired.id)
    .run()
  expect(
    (
      await decode(
        await send("/api/workers/pair/review", { code: expired.code }, owner),
        WorkerPair,
      )
    ).state,
  ).toBe("Expired")
  expect(
    (
      await send(
        "/api/workers/pair/approve",
        { id: expired.id, expectedRevision: 1, capabilities: [] },
        owner,
      )
    ).status,
  ).toBe(409)
  for (let n = 3; n <= 10; n++)
    expect((await send("/api/workers/pair/begin", make(n))).status).toBe(200)
  expect((await send("/api/workers/pair/begin", make(11))).status).toBe(429)
  // A lost begin response remains recoverable even after the intake rate fills.
  expect((await send("/api/workers/pair/begin", make(3))).status).toBe(200)
  const listed = await decode(
    await send(
      "/api/machines/list",
      { after: null, limit: 100 },
      { token: ownerToken },
    ),
    MachineList,
  )
  expect(listed.machines).toEqual([])
})

it("never overwrites an existing machine or collects an expired approval", async () => {
  const machineId = "existing-executor"
  const existing = await register(machineId)
  const token = "new-worker-proof"
  const hash = [
    ...new Uint8Array(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token)),
    ),
  ]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("")
  const owner = { token: ownerToken, origin }
  const connector = {
    workspaceId: "workspace",
    connectionId: "discord",
    ownershipGeneration: 1,
  }
  const collisionId = "ddddcccc-1111-4111-8111-111111111111"
  const expiredId = "eeeeaaaa-1111-4111-8111-111111111111"
  const existingClient = await issue(`connector-${collisionId}`, [
    { _tag: "Workspace" },
  ])
  for (const [id, target, expire, scope] of [
    ["ccccdddd-1111-4111-8111-111111111111", machineId, false, {}],
    ["eeefffff-1111-4111-8111-111111111111", "expired-approval", true, {}],
    ["ccccaaaa-1111-4111-8111-111111111111", machineId, false, { connector }],
    [collisionId, "client-collision", false, { connector }],
    [expiredId, "expired-connector", true, { connector }],
  ] as const) {
    expect(
      (
        await send("/api/workers/pair/begin", {
          id,
          machineId: target,
          name: "Replacement",
          capabilities: [],
          credentialHash: hash,
          ...scope,
        })
      ).status,
    ).toBe(200)
    expect(
      (
        await send(
          "/api/workers/pair/approve",
          { id, expectedRevision: 1, capabilities: [], ...scope },
          owner,
        )
      ).status,
    ).toBe(200)
    if (expire)
      await env.DB.prepare(
        "UPDATE worker_pairs SET expires_at = ? WHERE id = ?",
      )
        .bind(Date.now() - 86400001, id)
        .run()
    const collection = await send("/api/workers/pair/status", { id }, { token })
    if (expire)
      expect((await decode(collection, WorkerPair)).state).toBe("Expired")
    else expect(collection.status).toBe(409)
  }
  // Intake cleanup must not discard a connector request's begin identity.
  expect(
    (
      await send("/api/workers/pair/begin", {
        id: "abcdabcd-1111-4111-8111-111111111111",
        machineId: "cleanup-trigger",
        name: "Cleanup",
        capabilities: [],
        credentialHash: hash,
      })
    ).status,
  ).toBe(200)
  const expiredInput = {
    id: expiredId,
    machineId: "expired-connector",
    name: "Replacement",
    capabilities: [],
    credentialHash: hash,
    connector,
  }
  const expired = await decode(
    await send("/api/workers/pair/begin", expiredInput),
    WorkerPair,
  )
  expect(expired).toMatchObject({ state: "Expired", connector, revision: 2 })
  expect(
    (
      await send("/api/workers/pair/begin", {
        ...expiredInput,
        connector: { ...connector, ownershipGeneration: 2 },
      })
    ).status,
  ).toBe(409)
  expect(
    (
      await get("/api/todos?limit=10", {
        clientId: existingClient.metadata.clientId,
        token: existingClient.credential,
      })
    ).status,
  ).toBe(200)
  expect(
    (
      await env.DB.prepare(
        "SELECT COUNT(*) AS n FROM client_credentials",
      ).first()
    )?.n,
  ).toBe(1)
  const listed = await decode(
    await send("/api/machines/list", { after: null, limit: 100 }, owner),
    MachineList,
  )
  expect(listed.machines).toHaveLength(1)
  expect(listed.machines[0]).toMatchObject({
    machineId,
    capabilities: ["fixture"],
  })
  expect(
    (
      await send(
        "/api/machines/connect",
        { machineId, incarnationId: "existing-process", protocolVersion: 1 },
        { machineId, token: existing.token },
      )
    ).status,
  ).toBe(200)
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

  for (const [targetMachineId, status] of [
    [machineB, 403],
    [machineA, 200],
  ] as const) {
    expect(
      (
        await send(
          "/api/connections/configure",
          {
            workspaceId: "workspace-a",
            connectionId: "discord-a",
            connectorId: machineA,
            targetMachineId,
            actorIds: ["owner"],
            expectedRevision: 0,
          },
          client("amp-admin", adminToken),
        )
      ).status,
    ).toBe(status)
  }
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
