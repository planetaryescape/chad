import { SELF } from "cloudflare:test"
import { env } from "cloudflare:workers"
import { expect, it } from "vitest"
import worker from "../src/worker.ts"

const origin = "https://chad.example"
const owner = "test-owner-token-not-a-real-credential"
const bindings = {
  DB: env.DB,
  OWNER_API_TOKEN: owner,
  DASHBOARD_ORIGIN: origin,
  CLUSTER_POOL: SELF,
  CLUSTER_GATEWAY_TOKEN: "entities-proof",
}
const send = (path: string, body: unknown, token: string, clientId?: string) =>
  worker.fetch(
    new Request(`${origin}${path}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        origin,
        "content-type": "application/json",
        ...(clientId === undefined ? {} : { "x-chad-client-id": clientId }),
      },
      body: JSON.stringify(body),
    }),
    bindings,
  )
const connection = async () => {
  const token = "synthetic-phone-proof-" + crypto.randomUUID()
  const bytes = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token)),
  )
  const fields = {
    clientId: "phone-" + crypto.randomUUID(),
    name: "<script>Phone</script>",
    credentialHash: Array.from(bytes, (byte) =>
      byte.toString(16).padStart(2, "0"),
    ).join(""),
    approvalExpiresAt: String(Date.now() + 590_000),
  }
  const review = (authorization = `Bearer ${owner}`, query = fields) =>
    worker.fetch(
      new Request(`${origin}/workspace/connect?${new URLSearchParams(query)}`, {
        headers: { authorization },
      }),
      bindings,
    )
  const approve = (
    overrides = {},
    requestOrigin = origin,
    decision = "approve",
  ) =>
    worker.fetch(
      new Request(`${origin}/workspace/connect`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${owner}`,
          origin: requestOrigin,
          "content-type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({ ...fields, decision, ...overrides }),
      }),
      bindings,
    )
  return { token, fields, review, approve }
}

it("connects an owner-approved phone with only Workspace access and survives a lost approval response without reviving revoked access", async () => {
  const phone = await connection()
  const { clientId } = phone.fields
  const read = () => send("/api/catalog/get", {}, phone.token, clientId)
  expect((await read()).status).toBe(401)
  expect((await phone.review("Bearer wrong-owner")).status).toBe(401)
  const review = await phone.review()
  expect(review.status).toBe(200)
  expect(review.headers.get("referrer-policy")).toBe("same-origin")
  expect(review.headers.get("cache-control")).toContain("no-store")
  expect(review.headers.get("content-security-policy")).toContain(
    "frame-ancestors 'none'",
  )
  const html = await review.text()
  expect(html).toContain("&lt;script&gt;Phone&lt;/script&gt;")
  expect(html).not.toContain(phone.token)
  expect(html).not.toContain(owner)
  expect((await read()).status).toBe(401)
  expect((await phone.approve({}, "https://attacker.example")).status).toBe(403)
  expect((await phone.approve({ grants: "Admin" })).status).toBe(400)
  expect((await read()).status).toBe(401)
  const approved = await Promise.all([phone.approve(), phone.approve()])
  expect(approved.map((response) => response.status)).toEqual([200, 200])
  expect(await approved[0]?.text()).toContain(
    `chad://workspace-connected?client=${clientId}`,
  )
  expect((await read()).status).toBe(200)
  expect(
    (
      await send(
        "/api/clients/list",
        { after: null, limit: 100 },
        phone.token,
        clientId,
      )
    ).status,
  ).toBe(403)
  expect(
    (
      await send(
        "/api/machines/list",
        { after: null, limit: 100 },
        phone.token,
        clientId,
      )
    ).status,
  ).toBe(403)
  const stored = await env.DB.prepare(
    "SELECT credential_hash, grants, revision FROM client_credentials WHERE client_id = ?",
  )
    .bind(clientId)
    .first()
  expect(stored).toEqual({
    credential_hash: phone.fields.credentialHash,
    grants: '[{"_tag":"Workspace"}]',
    revision: 1,
  })
  expect((await phone.approve({ credentialHash: "a".repeat(64) })).status).toBe(
    409,
  )
  expect((await read()).status).toBe(200)
  expect(
    (
      await send(
        "/api/clients/revoke",
        { clientId, expectedRevision: 1 },
        owner,
      )
    ).status,
  ).toBe(200)
  expect((await phone.approve()).status).toBe(409)
  expect((await read()).status).toBe(401)
})

it("does not grant access on denial, invalid deadlines, credential rotation replay or anonymous approval", async () => {
  const phone = await connection()
  const { clientId } = phone.fields
  expect((await phone.approve({}, origin, "deny")).status).toBe(200)
  expect(
    (await send("/api/catalog/get", {}, phone.token, clientId)).status,
  ).toBe(401)
  expect(
    (await phone.approve({ approvalExpiresAt: String(Date.now() - 1) })).status,
  ).toBe(410)
  expect(
    (await phone.approve({ approvalExpiresAt: String(Date.now() + 900_000) }))
      .status,
  ).toBe(410)
  expect(
    (
      await worker.fetch(
        new Request(`${origin}/workspace/connect`, {
          method: "POST",
          headers: {
            origin,
            "content-type": "application/x-www-form-urlencoded",
          },
          body: new URLSearchParams({ ...phone.fields, decision: "approve" }),
        }),
        bindings,
      )
    ).status,
  ).toBe(401)
  expect((await phone.approve()).status).toBe(200)
  const rotated = await send(
    "/api/clients/rotate",
    { clientId, expectedRevision: 1 },
    owner,
  )
  expect(rotated.status).toBe(200)
  expect((await phone.approve()).status).toBe(409)
  expect(
    (await send("/api/catalog/get", {}, phone.token, clientId)).status,
  ).toBe(401)
})
