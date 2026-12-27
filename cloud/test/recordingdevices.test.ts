import { applyD1Migrations } from "cloudflare:test"
import { env } from "cloudflare:workers"
import { Effect, Layer, Redacted, Schema } from "effect"
import { beforeEach, expect, it } from "vitest"
import { CredentialCrypto } from "../src/auth/Authentication.ts"
import { CredentialCryptoLive } from "../src/auth/Crypto.ts"
import { Devices, DevicesRuntime } from "../src/recordings/Devices.ts"
import { PairResponse } from "../src/recordings/Model.ts"
import { makePairHandler } from "../src/recordings/PairHttp.ts"
import { D1Binding } from "../src/storage/D1.ts"

let now = 1_800_000_000_000
const token = Redacted.make("A".repeat(43))
const wrong = Redacted.make("B".repeat(43))
const layer = Devices.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      Layer.succeed(D1Binding, env.RECORDINGS_DB),
      CredentialCryptoLive,
      Layer.succeed(DevicesRuntime, {
        now: Effect.sync(() => now),
        id: Effect.sync(() => crypto.randomUUID()),
      }),
    ),
  ),
)

beforeEach(async () => {
  now = 1_800_000_000_000
  await applyD1Migrations(env.RECORDINGS_DB, env.TEST_RECORDING_MIGRATIONS)
})

it("requires the paired secret and only authenticates after approval", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const devices = yield* Devices
      const hashing = yield* CredentialCrypto
      const hash = yield* hashing.hash(token)
      const pair = yield* devices.begin({
        tokenHash: hash,
        deviceName: "Phone",
      })
      expect(pair.expiresAt).toBe(now + 600_000)
      expect(yield* devices.status(pair.id, token)).toEqual({
        state: "pending",
      })
      expect((yield* Effect.flip(devices.status(pair.id, wrong))).reason).toBe(
        "unauthorized",
      )
      expect(
        (yield* Effect.flip(devices.authenticate(pair.id, token))).reason,
      ).toBe("unauthorized")
      expect(yield* devices.pairingDetail(pair.id)).toEqual({
        id: pair.id,
        deviceName: "Phone",
        state: "pending",
        expiresAt: pair.expiresAt,
      })
      yield* devices.approve(pair.id)
      yield* devices.authenticate(pair.id, token)
      expect(yield* devices.status(pair.id, token)).toEqual({
        state: "approved",
      })
      yield* devices.revoke(pair.id, token)
      expect(yield* devices.status(pair.id, token)).toEqual({
        state: "revoked",
      })
      expect(
        (yield* Effect.flip(devices.authenticate(pair.id, token))).reason,
      ).toBe("unauthorized")
    }).pipe(Effect.provide(Layer.merge(layer, CredentialCryptoLive))),
  )
})

it("reports expired pending pairs and rejects late approval", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const devices = yield* Devices
      const hashing = yield* CredentialCrypto
      const pair = yield* devices.begin({
        tokenHash: yield* hashing.hash(token),
        deviceName: "Phone",
      })
      now = pair.expiresAt
      expect(yield* devices.status(pair.id, token)).toEqual({
        state: "expired",
      })
      expect((yield* Effect.flip(devices.approve(pair.id))).reason).toBe(
        "conflict",
      )
      expect((yield* Effect.flip(devices.status(pair.id, wrong))).reason).toBe(
        "unauthorized",
      )
    }).pipe(Effect.provide(Layer.merge(layer, CredentialCryptoLive))),
  )
})

it("bounds concurrent pairing attempts globally and keeps the pending cap", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const devices = yield* Devices
      const attempt = (index: number) =>
        devices
          .begin({
            tokenHash: index.toString(16).padStart(64, "0"),
            deviceName: "Phone",
          })
          .pipe(
            Effect.match({
              onFailure: (error) => error.reason,
              onSuccess: () => "ok",
            }),
          )
      const first = yield* Effect.all(
        Array.from({ length: 12 }, (_, i) => attempt(i)),
        { concurrency: "unbounded" },
      )
      expect(first.filter((value) => value === "ok")).toHaveLength(10)
      now += 60_000
      const second = yield* Effect.all(
        Array.from({ length: 10 }, (_, i) => attempt(i + 12)),
        { concurrency: "unbounded" },
      )
      expect(second.filter((value) => value === "ok")).toHaveLength(10)
      now += 60_000
      expect(yield* attempt(30)).toBe("rate_limited")
    }).pipe(Effect.provide(layer)),
  )
})

it("does not clear approved grants when pruning old pending pairs", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const devices = yield* Devices
      const hashing = yield* CredentialCrypto
      const pair = yield* devices.begin({
        tokenHash: yield* hashing.hash(token),
        deviceName: "Phone",
      })
      yield* devices.approve(pair.id)
      now += 26 * 60 * 60 * 1000
      yield* devices.begin({ tokenHash: "f".repeat(64), deviceName: "Other" })
      yield* devices.authenticate(pair.id, token)
    }).pipe(Effect.provide(Layer.merge(layer, CredentialCryptoLive))),
  )
})

it("enforces bounded JSON and matching device headers on native routes", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const hashing = yield* CredentialCrypto
      const hash = yield* hashing.hash(token)
      const handler = yield* makePairHandler()
      const request = new Request("https://audio.example/v1/pair", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ tokenHash: hash, deviceName: "Phone" }),
      })
      const response = yield* handler(request)
      expect(response?.status).toBe(201)
      if (response === undefined) throw new Error("Expected recording response")
      const body = yield* Effect.promise(() => response.json())
      const pair = Schema.decodeUnknownSync(PairResponse)(body)
      const status = (bearer: string, deviceID: string) =>
        new Request(`https://audio.example/v1/pair/${pair.id}/status`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${bearer}`,
            "x-chad-recording-device": deviceID,
          },
        })
      expect((yield* handler(status("B".repeat(43), pair.id)))?.status).toBe(
        401,
      )
      expect(
        (yield* handler(status("A".repeat(43), crypto.randomUUID())))?.status,
      ).toBe(401)
      expect((yield* handler(status("A".repeat(43), pair.id)))?.status).toBe(
        200,
      )
      const oversized = new Request("https://audio.example/v1/pair", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "x".repeat(4097),
      })
      expect((yield* handler(oversized))?.status).toBe(413)
    }).pipe(Effect.provide(Layer.merge(layer, CredentialCryptoLive))),
  )
})
