import { env } from "cloudflare:workers"
import { Effect, Layer, Redacted, Schema } from "effect"
import { TestClock } from "effect/testing"
import { expect, it } from "vitest"
import {
  AuthenticationError,
  CredentialCrypto,
} from "../src/auth/Authentication.ts"
import { allows } from "../src/auth/ClientAuthorization.ts"
import {
  ClientAuthentication,
  ClientCredentialRecord,
  ClientCredentialStore,
  ClientCredentials,
  ClientId,
  ClientPrincipal,
  type ClientGrant,
} from "../src/auth/ClientCredentials.ts"
import {
  ClientCredentialStoreLive,
  ClientCredentialsLive,
} from "../src/auth/ClientCredentialsD1.ts"
import { CredentialCryptoLive } from "../src/auth/Crypto.ts"
import { MachineId } from "../src/execution/Protocol.ts"
import { D1Binding } from "../src/storage/D1.ts"

it("verifies a dedicated client credential and enforces expiry, revocation and current grants independently", async () => {
  const clientId = ClientId.make("amp-local")
  const unknownId = ClientId.make("unknown-client")
  const unavailableId = ClientId.make("store-down")
  const records = new Map<string, ClientCredentialRecord>()
  const store = Layer.succeed(ClientCredentials, {
    find: (candidate) =>
      candidate === unavailableId
        ? Effect.fail(new AuthenticationError({ reason: "unavailable" }))
        : Effect.sync(() => records.get(candidate)),
  })
  const authLayer = ClientAuthentication.layer.pipe(
    Layer.provide(Layer.merge(CredentialCryptoLive, store)),
  )

  await Effect.runPromise(
    Effect.gen(function* () {
      const crypto = yield* CredentialCrypto
      const issued = yield* crypto.issue
      const grants: ReadonlyArray<ClientGrant> = [
        { _tag: "Workspace" },
        {
          _tag: "Executor",
          machineIds: [MachineId.make("desktop-a")],
        },
        {
          _tag: "Admin",
          machineIds: [MachineId.make("desktop-a")],
        },
      ]
      const record = yield* Schema.decodeUnknownEffect(ClientCredentialRecord)({
        clientId,
        name: "Amp local",
        credentialHash: issued.hash,
        grants,
        revoked: false,
        expiresAt: 10_000,
      })
      records.set(clientId, record)
      yield* TestClock.setTime(1_000)
      const auth = yield* ClientAuthentication

      const principal = yield* auth.verify({
        clientId,
        bearer: issued.token,
      })
      expect(principal).toEqual({
        _tag: "Client",
        clientId,
        grants,
      })
      expect(JSON.stringify(principal)).not.toContain(
        Redacted.value(issued.token),
      )
      expect(JSON.stringify(principal)).not.toContain(issued.hash)

      for (const failed of [
        yield* Effect.flip(
          auth.verify({ clientId, bearer: Redacted.make("wrong-token") }),
        ),
        yield* Effect.flip(auth.verify({ clientId, bearer: undefined })),
        yield* Effect.flip(
          auth.verify({ clientId: unknownId, bearer: issued.token }),
        ),
      ]) {
        expect(failed.reason).toBe("unauthenticated")
      }

      records.set(clientId, { ...record, revoked: true })
      expect(
        (yield* Effect.flip(auth.verify({ clientId, bearer: issued.token })))
          .reason,
      ).toBe("unauthenticated")
      expect(allows(principal, { _tag: "Workspace" })).toBe(true)

      records.set(clientId, {
        ...record,
        grants: [{ _tag: "Workspace" }],
      })
      expect(
        (yield* auth.verify({ clientId, bearer: issued.token })).grants,
      ).toEqual([{ _tag: "Workspace" }])

      records.set(clientId, record)
      yield* TestClock.setTime(9_999)
      yield* auth.verify({ clientId, bearer: issued.token })
      yield* TestClock.setTime(10_000)
      expect(
        (yield* Effect.flip(auth.verify({ clientId, bearer: issued.token })))
          .reason,
      ).toBe("unauthenticated")

      expect(
        (yield* Effect.flip(
          auth.verify({ clientId: unavailableId, bearer: issued.token }),
        )).reason,
      ).toBe("unavailable")
    }).pipe(
      Effect.provide(
        Layer.mergeAll(TestClock.layer(), CredentialCryptoLive, authLayer),
      ),
    ),
  )
})

it("authorizes client capability bundles without implying other bundles or other machines", async () => {
  const clientId = ClientId.make("amp-local")
  const machineA = MachineId.make("desktop-a")
  const machineB = MachineId.make("desktop-b")
  const decode = (grants: ReadonlyArray<ClientGrant>) =>
    Schema.decodeUnknownEffect(ClientPrincipal)({
      _tag: "Client",
      clientId,
      grants,
    })

  await Effect.runPromise(
    Effect.gen(function* () {
      const all = yield* decode([
        { _tag: "Workspace" },
        { _tag: "Executor", machineIds: [machineA] },
        { _tag: "Admin", machineIds: [machineA] },
      ])
      expect(allows(all, { _tag: "Workspace" })).toBe(true)
      expect(allows(all, { _tag: "Executor", machineId: machineA })).toBe(true)
      expect(allows(all, { _tag: "Executor", machineId: machineB })).toBe(false)
      expect(allows(all, { _tag: "Admin", machineId: machineA })).toBe(true)
      expect(allows(all, { _tag: "Admin", machineId: machineB })).toBe(false)

      const workspaceOnly = yield* decode([{ _tag: "Workspace" }])
      expect(allows(workspaceOnly, { _tag: "Workspace" })).toBe(true)
      expect(
        allows(workspaceOnly, { _tag: "Executor", machineId: machineA }),
      ).toBe(false)
      expect(
        allows(workspaceOnly, { _tag: "Admin", machineId: machineA }),
      ).toBe(false)

      const adminOnly = yield* decode([
        { _tag: "Admin", machineIds: [machineA] },
      ])
      expect(allows(adminOnly, { _tag: "Workspace" })).toBe(false)
      expect(allows(adminOnly, { _tag: "Executor", machineId: machineA })).toBe(
        false,
      )
      expect(allows(adminOnly, { _tag: "Admin", machineId: machineA })).toBe(
        true,
      )

      const connection = {
        _tag: "Connector" as const,
        workspaceId: "workspace",
        connectorId: machineA,
        connectionId: "discord",
      }
      const connectorOnly = yield* decode([
        {
          _tag: "Connector",
          workspaceId: connection.workspaceId,
          connectorId: machineA,
          connectionIds: [connection.connectionId],
        },
      ])
      expect(allows(connectorOnly, connection)).toBe(true)
      expect(
        allows(connectorOnly, { ...connection, ownershipGeneration: 3 }),
      ).toBe(false)
      const newTenure = yield* decode([
        {
          _tag: "Connector",
          workspaceId: connection.workspaceId,
          connectorId: machineA,
          connectionIds: [connection.connectionId],
          ownershipGeneration: 3,
        },
      ])
      expect(allows(newTenure, { ...connection, ownershipGeneration: 3 })).toBe(
        true,
      )
      expect(allows(newTenure, connection)).toBe(false)
      for (const capability of [
        { ...connection, workspaceId: "other-workspace" },
        { ...connection, connectorId: machineB },
        { ...connection, connectionId: "other-discord" },
        { _tag: "Workspace" as const },
        { _tag: "Executor" as const, machineId: machineA },
        { _tag: "Admin" as const, machineId: machineA },
      ])
        expect(allows(connectorOnly, capability)).toBe(false)
      expect(allows(all, connection)).toBe(false)

      expect(
        Schema.decodeUnknownResult(ClientCredentialRecord)({
          clientId,
          name: "Invalid",
          credentialHash: "not-a-hash",
          grants: [],
          revoked: false,
          expiresAt: 10_000,
        })._tag,
      ).toBe("Failure")
    }),
  )
})

it("persists client credential lifecycle with revisions and nonsecret metadata through D1", async () => {
  const clientId = ClientId.make("amp-local")
  const otherId = ClientId.make("amp-other")
  const missingId = ClientId.make("missing-client")
  const expiringId = ClientId.make("amp-expiring")
  const machineA = MachineId.make("desktop-a")
  const database = Layer.succeed(D1Binding, env.DB)
  const base = Layer.mergeAll(database, CredentialCryptoLive, TestClock.layer())
  const credentialsLayer = ClientCredentialsLive.pipe(Layer.provide(database))
  const services = Layer.mergeAll(
    base,
    credentialsLayer,
    ClientCredentialStoreLive.pipe(Layer.provide(base)),
    ClientAuthentication.layer.pipe(
      Layer.provide(Layer.merge(CredentialCryptoLive, credentialsLayer)),
    ),
  )

  await Effect.runPromise(
    Effect.gen(function* () {
      const store = yield* ClientCredentialStore
      const auth = yield* ClientAuthentication
      yield* TestClock.setTime(1_000)
      const grants: ReadonlyArray<ClientGrant> = [
        { _tag: "Workspace" },
        { _tag: "Executor", machineIds: [machineA] },
        { _tag: "Admin", machineIds: [machineA] },
      ]
      const issued = yield* store.issue({
        clientId,
        name: "Amp local",
        grants,
        expiresAt: 10_000,
      })
      const token = Redacted.value(issued.credential)
      expect(token.length).toBeGreaterThanOrEqual(32)
      expect(issued.metadata).toEqual({
        clientId,
        name: "Amp local",
        grants,
        revoked: false,
        revokedAt: null,
        expiresAt: 10_000,
        revision: 1,
        createdAt: 1_000,
        updatedAt: 1_000,
      })
      const stored = yield* Effect.promise(() =>
        env.DB.prepare(
          "SELECT credential_hash, grants FROM client_credentials WHERE client_id = ?",
        )
          .bind(clientId)
          .first(),
      )
      expect(stored?.credential_hash).toMatch(/^[0-9a-f]{64}$/)
      expect(stored?.credential_hash).not.toBe(token)
      expect(JSON.stringify(issued.metadata)).not.toContain(token)
      expect(JSON.stringify(issued.metadata)).not.toContain(
        String(stored?.credential_hash),
      )
      expect(
        yield* auth.verify({ clientId, bearer: issued.credential }),
      ).toMatchObject({ _tag: "Client", clientId, grants })

      expect(
        (yield* Effect.flip(
          store.issue({
            clientId,
            name: "Duplicate",
            grants,
            expiresAt: 20_000,
          }),
        )).reason,
      ).toBe("conflict")
      expect(
        (yield* Effect.flip(
          store.issue({
            clientId: otherId,
            name: "Already expired",
            grants: [{ _tag: "Workspace" }],
            expiresAt: 1_000,
          }),
        )).reason,
      ).toBe("invalid_input")

      const other = yield* store.issue({
        clientId: otherId,
        name: "Other",
        grants: [{ _tag: "Workspace" }],
        expiresAt: 20_000,
      })
      const page1 = yield* store.list({ after: null, limit: 1 })
      expect(page1.items.map((item) => item.clientId)).toEqual([clientId])
      expect(page1.next).toBe(clientId)
      const page2 = yield* store.list({ after: page1.next, limit: 1 })
      expect(page2.items.map((item) => item.clientId)).toEqual([otherId])
      expect(page2.next).toBeNull()
      const listed = yield* store.list({ after: null, limit: 10 })
      const listedJson = JSON.stringify(listed)
      expect(listedJson).not.toContain(token)
      expect(listedJson).not.toContain(Redacted.value(other.credential))
      expect(listedJson).not.toContain("credentialHash")
      expect(listedJson).not.toContain(String(stored?.credential_hash))

      const updatedGrants: ReadonlyArray<ClientGrant> = [
        { _tag: "Workspace" },
        { _tag: "Admin", machineIds: [machineA] },
      ]
      const updated = yield* store.update({
        clientId,
        expectedRevision: 1,
        grants: updatedGrants,
        expiresAt: 12_000,
      })
      expect(updated).toMatchObject({
        grants: updatedGrants,
        expiresAt: 12_000,
        revision: 2,
        updatedAt: 1_000,
      })
      expect(
        (yield* Effect.flip(
          store.update({
            clientId,
            expectedRevision: 1,
            grants,
            expiresAt: 12_000,
          }),
        )).reason,
      ).toBe("conflict")
      expect(
        (yield* auth.verify({ clientId, bearer: issued.credential })).grants,
      ).toEqual(updatedGrants)

      expect(
        (yield* Effect.flip(store.rotate({ clientId, expectedRevision: 1 })))
          .reason,
      ).toBe("conflict")
      yield* auth.verify({ clientId, bearer: issued.credential })
      const rotated = yield* store.rotate({ clientId, expectedRevision: 2 })
      expect(rotated.metadata.revision).toBe(3)
      expect(Redacted.value(rotated.credential)).not.toBe(token)
      expect(JSON.stringify(rotated.metadata)).not.toContain(
        Redacted.value(rotated.credential),
      )
      expect(
        (yield* Effect.flip(
          auth.verify({ clientId, bearer: issued.credential }),
        )).reason,
      ).toBe("unauthenticated")
      yield* auth.verify({ clientId, bearer: rotated.credential })

      expect(
        (yield* Effect.flip(store.revoke({ clientId, expectedRevision: 2 })))
          .reason,
      ).toBe("conflict")
      const revoked = yield* store.revoke({ clientId, expectedRevision: 3 })
      expect(revoked).toMatchObject({
        revoked: true,
        revokedAt: 1_000,
        revision: 4,
        updatedAt: 1_000,
      })
      expect(
        (yield* Effect.flip(
          auth.verify({ clientId, bearer: rotated.credential }),
        )).reason,
      ).toBe("unauthenticated")
      for (const change of [
        yield* Effect.flip(
          store.update({
            clientId,
            expectedRevision: 4,
            grants,
            expiresAt: 20_000,
          }),
        ),
        yield* Effect.flip(store.rotate({ clientId, expectedRevision: 4 })),
        yield* Effect.flip(store.revoke({ clientId, expectedRevision: 4 })),
      ]) {
        expect(change.reason).toBe("conflict")
      }
      expect(
        (yield* Effect.flip(
          store.revoke({ clientId: missingId, expectedRevision: 1 }),
        )).reason,
      ).toBe("not_found")

      const expiring = yield* store.issue({
        clientId: expiringId,
        name: "Expiring",
        grants: [{ _tag: "Workspace" }],
        expiresAt: 5_000,
      })
      yield* TestClock.setTime(4_999)
      yield* auth.verify({ clientId: expiringId, bearer: expiring.credential })
      yield* TestClock.setTime(5_000)
      expect(
        (yield* Effect.flip(
          auth.verify({ clientId: expiringId, bearer: expiring.credential }),
        )).reason,
      ).toBe("unauthenticated")
      const expiringMetadata = (yield* store.list({
        after: null,
        limit: 10,
      })).items.find((item) => item.clientId === expiringId)
      expect(expiringMetadata).toMatchObject({
        revoked: false,
        revokedAt: null,
        expiresAt: 5_000,
      })
    }).pipe(Effect.provide(services)),
  )
})
