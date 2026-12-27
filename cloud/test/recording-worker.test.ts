import { applyD1Migrations } from "cloudflare:test"
import { env } from "cloudflare:workers"
import { Schema } from "effect"
import { beforeEach, expect, it } from "vitest"
import {
  PairResponse,
  PairStatus,
  UploadReceipt,
} from "../src/recordings/Model.ts"
import worker from "../src/recordings/worker.ts"

const workerEnv = {
  DB: env.RECORDINGS_DB,
  BUCKET: env.RECORDING_BUCKET,
  OWNER_API_TOKEN: "test-owner-token-not-a-real-credential",
}
const token = "A".repeat(43)
const otherToken = "B".repeat(43)
const audio = new TextEncoder().encode("private audio original")
const digest = async (data: Uint8Array) =>
  Array.from(
    new Uint8Array(
      await crypto.subtle.digest("SHA-256", Uint8Array.from(data)),
    ),
  )
    .map((value) => value.toString(16).padStart(2, "0"))
    .join("")
const request = (path: string, init?: RequestInit) =>
  worker.fetch(
    new Request(`https://recordings.example${path}`, init),
    workerEnv,
  )
const deviceHeaders = (id: string, secret = token) => ({
  authorization: `Bearer ${secret}`,
  "x-chad-recording-device": id,
})
const privateResponse = (response: Response) => {
  expect(response.headers.get("cache-control")).toContain("no-store")
}
const pair = async () => {
  const response = await request("/v1/pair", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      tokenHash: await digest(new TextEncoder().encode(token)),
      deviceName: "Phone",
    }),
  })
  expect(response.status).toBe(201)
  privateResponse(response)
  return Schema.decodeUnknownSync(PairResponse)(await response.json())
}
const approve = (id: string, bearer = workerEnv.OWNER_API_TOKEN) =>
  request(`/admin/pair/${id}/approve`, {
    method: "POST",
    headers: { authorization: `Bearer ${bearer}` },
  })
const upload = (
  deviceID: string,
  id: string,
  sha256: string,
  data: Uint8Array,
  declaredBytes = data.byteLength,
) =>
  request(`/v1/recordings/${id}`, {
    method: "PUT",
    headers: {
      ...deviceHeaders(deviceID),
      "content-type": "audio/mp4",
      "content-length": String(declaredBytes),
      "x-chad-recording-sha256": sha256,
      "x-chad-recording-kind": "memo",
      "x-chad-recording-created-at": "1800000000000",
    },
    body: Uint8Array.from(data),
  })

beforeEach(async () => {
  await applyD1Migrations(env.RECORDINGS_DB, env.TEST_RECORDING_MIGRATIONS)
})

it("rejects unauthenticated recording and admin requests and oversized pairing input", async () => {
  const id = crypto.randomUUID()
  for (const { path, method } of [
    { path: "/v1/recordings", method: "GET" },
    { path: `/v1/recordings/${id}`, method: "PUT" },
    { path: `/v1/recordings/${id}/content`, method: "GET" },
    { path: `/admin/pair/${id}`, method: "GET" },
    { path: `/admin/pair/${id}/approve`, method: "POST" },
  ]) {
    const response = await request(path, { method })
    expect(response.status).toBe(401)
    privateResponse(response)
  }
  const oversized = await request("/v1/pair", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "x".repeat(4097),
  })
  expect(oversized.status).toBe(413)
})

it("pairs only through owner approval and restricts recording access to the approved device", async () => {
  const { id: deviceID } = await pair()
  const status = () =>
    request(`/v1/pair/${deviceID}/status`, {
      method: "POST",
      headers: deviceHeaders(deviceID),
    })
  expect(
    Schema.decodeUnknownSync(PairStatus)(await (await status()).json()),
  ).toEqual({
    state: "pending",
  })
  expect((await approve(deviceID, token)).status).toBe(401)
  expect(
    (
      await request(`/admin/pair/${deviceID}`, {
        headers: deviceHeaders(deviceID),
      })
    ).status,
  ).toBe(401)
  expect(
    (await request("/v1/tasks", { headers: deviceHeaders(deviceID) })).status,
  ).toBe(404)
  expect(
    (await request("/v1/recordings", { headers: deviceHeaders(deviceID) }))
      .status,
  ).toBe(401)
  const detail = await request(`/admin/pair/${deviceID}`, {
    headers: { authorization: `Bearer ${workerEnv.OWNER_API_TOKEN}` },
  })
  expect(detail.status).toBe(200)
  privateResponse(detail)
  expect(await detail.json()).toMatchObject({
    id: deviceID,
    deviceName: "Phone",
    state: "pending",
  })
  const approval = await approve(deviceID)
  expect(approval.status).toBe(200)
  privateResponse(approval)
  expect(
    Schema.decodeUnknownSync(PairStatus)(await (await status()).json()),
  ).toEqual({
    state: "approved",
  })
  const recordingID = crypto.randomUUID()
  const sha256 = await digest(audio)
  const saved = await upload(deviceID, recordingID, sha256, audio)
  expect(saved.status).toBe(200)
  privateResponse(saved)
  const receipt = Schema.decodeUnknownSync(UploadReceipt)(await saved.json())
  expect(receipt).toMatchObject({
    id: recordingID,
    sha256,
    bytes: audio.byteLength,
  })
  const list = await request("/v1/recordings", {
    headers: deviceHeaders(deviceID),
  })
  expect(list.status).toBe(200)
  privateResponse(list)
  expect(await list.json()).toMatchObject({ recordings: [{ id: recordingID }] })
  for (const headers of [
    deviceHeaders(deviceID, otherToken),
    deviceHeaders(crypto.randomUUID()),
  ]) {
    expect(
      (await request(`/v1/recordings/${recordingID}/content`, { headers }))
        .status,
    ).toBe(401)
  }
  const different = Uint8Array.from(audio, (byte) => byte ^ 1)
  expect(
    (await upload(deviceID, recordingID, await digest(different), different))
      .status,
  ).toBe(409)
  const replay = await upload(deviceID, recordingID, sha256, different)
  expect(Schema.decodeUnknownSync(UploadReceipt)(await replay.json())).toEqual(
    receipt,
  )
  const content = await request(`/v1/recordings/${recordingID}/content`, {
    headers: deviceHeaders(deviceID),
  })
  expect(content.status).toBe(200)
  privateResponse(content)
  expect(new Uint8Array(await content.arrayBuffer())).toEqual(audio)
  expect(
    (
      await request(`/v1/recordings/${recordingID}`, {
        method: "DELETE",
        headers: deviceHeaders(deviceID),
      })
    ).status,
  ).toBe(403)
  expect(
    (
      await request(`/v1/recordings/${recordingID}/content`, {
        headers: deviceHeaders(deviceID),
      })
    ).status,
  ).toBe(200)
  expect(
    (
      await request("/v1/device", {
        method: "DELETE",
        headers: deviceHeaders(deviceID),
      })
    ).status,
  ).toBe(200)
  expect(
    (await request("/v1/recordings", { headers: deviceHeaders(deviceID) }))
      .status,
  ).toBe(401)
  expect(
    (
      await request(`/v1/recordings/${recordingID}/content`, {
        headers: deviceHeaders(deviceID),
      })
    ).status,
  ).toBe(401)
})

it("rejects size limits and checksum mismatch without committing recordings", async () => {
  const { id: deviceID } = await pair()
  expect((await approve(deviceID)).status).toBe(200)
  const largeID = crypto.randomUUID()
  expect(
    (
      await upload(
        deviceID,
        largeID,
        await digest(audio),
        audio,
        64 * 1024 * 1024 + 1,
      )
    ).status,
  ).toBe(413)
  const checksumID = crypto.randomUUID()
  const wrongHash = await digest(new TextEncoder().encode("not the source"))
  const response = await upload(deviceID, checksumID, wrongHash, audio)
  expect(response.ok).toBe(false)
  expect(
    (
      await request(`/v1/recordings/${checksumID}`, {
        headers: deviceHeaders(deviceID),
      })
    ).status,
  ).toBe(404)
  expect(await env.RECORDING_BUCKET.head(`originals/${checksumID}`)).toBeNull()
  expect(await env.RECORDING_BUCKET.head(`originals/${largeID}`)).toBeNull()
})

it("revokes access to both the list and existing audio", async () => {
  const { id: deviceID } = await pair()
  expect((await approve(deviceID)).status).toBe(200)
  const id = crypto.randomUUID()
  expect((await upload(deviceID, id, await digest(audio), audio)).status).toBe(
    200,
  )
  expect(
    (
      await request("/v1/device", {
        method: "DELETE",
        headers: deviceHeaders(deviceID),
      })
    ).status,
  ).toBe(200)
  expect(
    (await request("/v1/recordings", { headers: deviceHeaders(deviceID) }))
      .status,
  ).toBe(401)
  expect(
    (
      await request(`/v1/recordings/${id}/content`, {
        headers: deviceHeaders(deviceID),
      })
    ).status,
  ).toBe(401)
})
