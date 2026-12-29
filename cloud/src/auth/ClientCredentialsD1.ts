import { and, asc, eq, gt } from "drizzle-orm"
import { drizzle } from "drizzle-orm/d1"
import { Clock, Effect, Layer, Schema } from "effect"
import { D1Binding } from "../storage/D1.ts"
import { AuthenticationError, CredentialCrypto } from "./Authentication.ts"
import {
  ClientCredentialError,
  ClientCredentialIssueInput,
  ClientCredentialListInput,
  ClientCredentialMetadata,
  ClientCredentialRecord,
  ClientCredentialRevisionInput,
  ClientCredentialStore,
  ClientCredentialUpdateInput,
  ClientCredentials,
  ClientGrants,
  WorkspaceConnectInput,
} from "./ClientCredentials.ts"
import { clientCredentials } from "./schema.ts"

const MetadataRow = Schema.Struct({
  ...ClientCredentialMetadata.fields,
  grants: Schema.fromJsonString(ClientGrants),
})
const RecordRow = Schema.Struct({
  ...ClientCredentialRecord.fields,
  grants: Schema.fromJsonString(ClientGrants),
})

const metadataColumns = {
  clientId: clientCredentials.clientId,
  name: clientCredentials.name,
  grants: clientCredentials.grants,
  revoked: clientCredentials.revoked,
  revokedAt: clientCredentials.revokedAt,
  expiresAt: clientCredentials.expiresAt,
  revision: clientCredentials.revision,
  createdAt: clientCredentials.createdAt,
  updatedAt: clientCredentials.updatedAt,
}

const recordColumns = {
  clientId: clientCredentials.clientId,
  name: clientCredentials.name,
  credentialHash: clientCredentials.credentialHash,
  grants: clientCredentials.grants,
  revoked: clientCredentials.revoked,
  expiresAt: clientCredentials.expiresAt,
}

const decodeMetadata = (row: unknown) =>
  Schema.decodeUnknownEffect(MetadataRow)(row).pipe(
    Effect.mapError(
      () => new ClientCredentialError({ reason: "corrupt_store" }),
    ),
  )

export const ClientCredentialsLive = Layer.effect(
  ClientCredentials,
  Effect.gen(function* () {
    const db = drizzle(yield* D1Binding)
    return ClientCredentials.of({
      find: Effect.fn("ClientCredentials.find")(function* (clientId) {
        const rows = yield* Effect.tryPromise({
          try: () =>
            db
              .select(recordColumns)
              .from(clientCredentials)
              .where(eq(clientCredentials.clientId, clientId))
              .limit(1),
          catch: () => new AuthenticationError({ reason: "unavailable" }),
        })
        const row = rows[0]
        if (row === undefined) return undefined
        return yield* Schema.decodeUnknownEffect(RecordRow)(row).pipe(
          Effect.mapError(
            () => new AuthenticationError({ reason: "unavailable" }),
          ),
        )
      }),
    })
  }),
)

export const ClientCredentialStoreLive = Layer.effect(
  ClientCredentialStore,
  Effect.gen(function* () {
    const db = drizzle(yield* D1Binding)
    const crypto = yield* CredentialCrypto
    const fail = (
      reason: ConstructorParameters<typeof ClientCredentialError>[0]["reason"],
    ) => new ClientCredentialError({ reason })
    const query = <A>(run: () => PromiseLike<A>) =>
      Effect.tryPromise({
        try: async () => await run(),
        catch: () => fail("unavailable"),
      })
    const decodeInput = <A>(
      schema: Schema.ConstraintDecoder<A>,
      value: unknown,
    ) =>
      Schema.decodeUnknownEffect(schema, { onExcessProperty: "error" })(
        value,
      ).pipe(Effect.mapError(() => fail("invalid_input")))
    const rejectMissing = (
      clientId: ClientCredentialMetadata["clientId"],
    ): Effect.Effect<never, ClientCredentialError> =>
      Effect.gen(function* () {
        const rows = yield* query(() =>
          db
            .select({ clientId: clientCredentials.clientId })
            .from(clientCredentials)
            .where(eq(clientCredentials.clientId, clientId))
            .limit(1),
        )
        return yield* Effect.fail(
          fail(rows.length === 0 ? "not_found" : "conflict"),
        )
      })

    return ClientCredentialStore.of({
      issue: Effect.fn("ClientCredentialStore.issue")(function* (raw) {
        const input = yield* decodeInput(ClientCredentialIssueInput, raw)
        const now = yield* Clock.currentTimeMillis
        if (input.expiresAt <= now) {
          return yield* Effect.fail(fail("invalid_input"))
        }
        const issued = yield* crypto.issue.pipe(
          Effect.mapError(() => fail("unavailable")),
        )
        const rows = yield* query(() =>
          db
            .insert(clientCredentials)
            .values({
              clientId: input.clientId,
              name: input.name,
              credentialHash: issued.hash,
              grants: JSON.stringify(input.grants),
              revoked: false,
              revokedAt: null,
              expiresAt: input.expiresAt,
              revision: 1,
              createdAt: now,
              updatedAt: now,
            })
            .onConflictDoNothing()
            .returning(metadataColumns),
        )
        const row = rows[0]
        if (row === undefined) {
          return yield* Effect.fail(fail("conflict"))
        }
        return {
          credential: issued.token,
          metadata: yield* decodeMetadata(row),
        }
      }),
      connectWorkspace: Effect.fn("ClientCredentialStore.connectWorkspace")(
        function* (raw) {
          const input = yield* decodeInput(WorkspaceConnectInput, raw)
          const now = yield* Clock.currentTimeMillis
          if (
            input.approvalExpiresAt <= now ||
            input.approvalExpiresAt > now + 600_000
          )
            return yield* fail("invalid_input")
          // Insert-only: replay cannot resurrect a revoked client, undo a
          // rotation, extend its lifetime or replace an existing credential.
          yield* query(() =>
            db
              .insert(clientCredentials)
              .values({
                clientId: input.clientId,
                name: input.name,
                credentialHash: input.credentialHash,
                grants: JSON.stringify([{ _tag: "Workspace" }]),
                revoked: false,
                revokedAt: null,
                expiresAt: now + 365 * 86_400_000,
                revision: 1,
                createdAt: now,
                updatedAt: now,
              })
              .onConflictDoNothing(),
          )
          const row = yield* query(() =>
            db
              .select()
              .from(clientCredentials)
              .where(eq(clientCredentials.clientId, input.clientId))
              .get(),
          )
          if (row === undefined) return yield* fail("unavailable")
          const metadata = yield* decodeMetadata(row)
          if (
            metadata.revoked ||
            metadata.revision !== 1 ||
            metadata.expiresAt <= now ||
            metadata.name !== input.name ||
            metadata.grants.length !== 1 ||
            metadata.grants[0]?._tag !== "Workspace" ||
            !crypto.matches(row.credentialHash, input.credentialHash)
          )
            return yield* fail("conflict")
          return metadata
        },
      ),
      list: Effect.fn("ClientCredentialStore.list")(function* (raw) {
        const input = yield* decodeInput(ClientCredentialListInput, raw)
        const rows = yield* query(() =>
          db
            .select(metadataColumns)
            .from(clientCredentials)
            .where(
              input.after === null
                ? undefined
                : gt(clientCredentials.clientId, input.after),
            )
            .orderBy(asc(clientCredentials.clientId))
            .limit(input.limit + 1),
        )
        const items = yield* Effect.forEach(rows.slice(0, input.limit), (row) =>
          decodeMetadata(row),
        )
        const last = items.at(-1)
        return {
          items,
          next:
            rows.length > input.limit && last !== undefined
              ? last.clientId
              : null,
        }
      }),
      update: Effect.fn("ClientCredentialStore.update")(function* (raw) {
        const input = yield* decodeInput(ClientCredentialUpdateInput, raw)
        const now = yield* Clock.currentTimeMillis
        if (input.expiresAt <= now) {
          return yield* Effect.fail(fail("invalid_input"))
        }
        const rows = yield* query(() =>
          db
            .update(clientCredentials)
            .set({
              grants: JSON.stringify(input.grants),
              expiresAt: input.expiresAt,
              revision: input.expectedRevision + 1,
              updatedAt: now,
            })
            .where(
              and(
                eq(clientCredentials.clientId, input.clientId),
                eq(clientCredentials.revision, input.expectedRevision),
                eq(clientCredentials.revoked, false),
              ),
            )
            .returning(metadataColumns),
        )
        const row = rows[0]
        if (row === undefined) return yield* rejectMissing(input.clientId)
        return yield* decodeMetadata(row)
      }),
      rotate: Effect.fn("ClientCredentialStore.rotate")(function* (raw) {
        const input = yield* decodeInput(ClientCredentialRevisionInput, raw)
        const issued = yield* crypto.issue.pipe(
          Effect.mapError(() => fail("unavailable")),
        )
        const now = yield* Clock.currentTimeMillis
        const rows = yield* query(() =>
          db
            .update(clientCredentials)
            .set({
              credentialHash: issued.hash,
              revision: input.expectedRevision + 1,
              updatedAt: now,
            })
            .where(
              and(
                eq(clientCredentials.clientId, input.clientId),
                eq(clientCredentials.revision, input.expectedRevision),
                eq(clientCredentials.revoked, false),
              ),
            )
            .returning(metadataColumns),
        )
        const row = rows[0]
        if (row === undefined) return yield* rejectMissing(input.clientId)
        return {
          credential: issued.token,
          metadata: yield* decodeMetadata(row),
        }
      }),
      revoke: Effect.fn("ClientCredentialStore.revoke")(function* (raw) {
        const input = yield* decodeInput(ClientCredentialRevisionInput, raw)
        const now = yield* Clock.currentTimeMillis
        const rows = yield* query(() =>
          db
            .update(clientCredentials)
            .set({
              revoked: true,
              revokedAt: now,
              revision: input.expectedRevision + 1,
              updatedAt: now,
            })
            .where(
              and(
                eq(clientCredentials.clientId, input.clientId),
                eq(clientCredentials.revision, input.expectedRevision),
                eq(clientCredentials.revoked, false),
              ),
            )
            .returning(metadataColumns),
        )
        const row = rows[0]
        if (row === undefined) return yield* rejectMissing(input.clientId)
        return yield* decodeMetadata(row)
      }),
    })
  }),
)
