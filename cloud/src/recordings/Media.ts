import { Clock, Context, Effect, Layer, Schema } from "effect"
import { and, asc, eq, gt, sql } from "drizzle-orm"
import { drizzle } from "drizzle-orm/d1"
import { D1Binding } from "../storage/D1.ts"
import * as M from "./Model.ts"
import * as T from "./schema.ts"

export class RecordingBucket extends Context.Service<
  RecordingBucket,
  R2Bucket
>()("chad/cloud/recordings/RecordingBucket") {}

export const Upload = Schema.Struct({
  id: M.RecordingId,
  sha256: M.Digest,
  bytes: Schema.Int.check(
    Schema.isGreaterThanOrEqualTo(1),
    Schema.isLessThanOrEqualTo(M.maxRecordingBytes),
  ),
  kind: M.RecordingKind,
  createdAt: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  linkedID: Schema.optionalKey(
    Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
  ),
  contentType: Schema.Literals(["audio/wav", "audio/mp4"]),
})
export type Upload = typeof Upload.Type

const Row = Schema.Struct({
  id: M.RecordingId,
  sha256: M.Digest,
  bytes: Upload.fields.bytes,
  kind: M.RecordingKind,
  createdAt: Upload.fields.createdAt,
  linkedID: Schema.NullOr(Schema.String),
  contentType: Upload.fields.contentType,
  state: Schema.Literals(["uploading", "committed", "deleted"]),
  backedUpAt: Schema.NullOr(Schema.Number),
})
type Row = typeof Row.Type

const decodeRow = Schema.decodeUnknownEffect(Row)
const failure = () => new M.RecordingError({ reason: "unavailable" })
const platform = <A>(run: () => Promise<A>) =>
  Effect.tryPromise({ try: run, catch: failure })
const key = (id: string) => `originals/${id}`
const receipt = (row: Row) => ({
  id: row.id,
  sha256: row.sha256,
  bytes: row.bytes,
  backedUpAt: row.backedUpAt,
})
const metadata = (row: Row) => ({
  ...receipt(row),
  kind: row.kind,
  createdAt: row.createdAt,
  linkedID: row.linkedID,
  contentType: row.contentType,
})

const putOriginal = async (
  bucket: R2Bucket,
  input: Upload,
  body: ReadableStream<Uint8Array>,
) => {
  const fixed = new FixedLengthStream(input.bytes)
  const controller = new AbortController()
  const copying = body.pipeTo(fixed.writable, { signal: controller.signal })
  const copied = Promise.allSettled([copying])
  try {
    const object = await bucket.put(key(input.id), fixed.readable, {
      onlyIf: { etagDoesNotMatch: "*" },
      sha256: input.sha256,
      httpMetadata: { contentType: input.contentType },
      customMetadata: { sha256: input.sha256 },
    })
    if (object === null) controller.abort()
    const [completion] = await copied
    if (object !== null && completion?.status === "rejected")
      throw completion.reason
    return object
  } catch (error) {
    controller.abort()
    await copied
    throw error
  }
}

export class RecordingMedia extends Context.Service<
  RecordingMedia,
  {
    readonly upload: (
      input: Upload,
      body: ReadableStream<Uint8Array>,
    ) => Effect.Effect<typeof M.UploadReceipt.Type, M.RecordingError>
    readonly list: (
      after: string,
      limit: number,
    ) => Effect.Effect<
      {
        readonly recordings: ReadonlyArray<ReturnType<typeof metadata>>
        readonly next: string | null
      },
      M.RecordingError
    >
    readonly get: (
      id: string,
    ) => Effect.Effect<ReturnType<typeof metadata>, M.RecordingError>
    readonly content: (
      id: string,
      range?: Headers,
    ) => Effect.Effect<R2ObjectBody, M.RecordingError>
    readonly remove: (id: string) => Effect.Effect<void, M.RecordingError>
  }
>()("chad/cloud/recordings/RecordingMedia") {
  static readonly layer = Layer.effect(
    RecordingMedia,
    Effect.gen(function* () {
      const database = drizzle(yield* D1Binding)
      const bucket = yield* RecordingBucket
      const read = Effect.fn("RecordingMedia.read")(function* (id: string) {
        const rows = yield* platform(() =>
          database
            .select()
            .from(T.recordings)
            .where(eq(T.recordings.id, id))
            .limit(1)
            .all(),
        )
        const raw = rows[0]
        if (raw === undefined)
          return yield* new M.RecordingError({ reason: "not_found" })
        return yield* decodeRow(raw).pipe(Effect.mapError(failure))
      })
      const verify = Effect.fn("RecordingMedia.verify")(function* (row: Row) {
        const object = yield* platform(() => bucket.head(key(row.id)))
        if (
          object === null ||
          object.size !== row.bytes ||
          object.customMetadata?.sha256 !== row.sha256 ||
          object.httpMetadata?.contentType !== row.contentType
        )
          return yield* failure()
        return object
      })
      const committed = Effect.fn("RecordingMedia.committed")(function* (
        id: string,
      ) {
        const row = yield* read(id)
        if (row.state !== "committed")
          return yield* new M.RecordingError({ reason: "not_found" })
        if (row.backedUpAt === null) return yield* failure()
        yield* verify(row)
        return row
      })
      return RecordingMedia.of({
        upload: Effect.fn("RecordingMedia.upload")(function* (
          input: Upload,
          body: ReadableStream<Uint8Array>,
        ) {
          if (
            (input.kind === "memo") !== (input.contentType === "audio/mp4") ||
            (input.kind === "append" && input.linkedID === undefined) ||
            (input.kind === "memo" && input.linkedID !== undefined)
          )
            return yield* new M.RecordingError({ reason: "invalid" })
          yield* platform(() =>
            database
              .insert(T.recordings)
              .values({
                id: input.id,
                sha256: input.sha256,
                bytes: input.bytes,
                kind: input.kind,
                createdAt: input.createdAt,
                linkedID: input.linkedID ?? null,
                contentType: input.contentType,
                state: "uploading",
              })
              .onConflictDoNothing({ target: T.recordings.id })
              .run(),
          )
          const row = yield* read(input.id)
          if (
            row.state === "deleted" ||
            row.sha256 !== input.sha256 ||
            row.bytes !== input.bytes ||
            row.kind !== input.kind ||
            row.createdAt !== input.createdAt ||
            row.linkedID !== (input.linkedID ?? null) ||
            row.contentType !== input.contentType
          )
            return yield* new M.RecordingError({ reason: "conflict" })
          if (row.state !== "committed") {
            const object = yield* platform(() =>
              putOriginal(bucket, input, body),
            )
            if (object !== null && object.size !== input.bytes)
              return yield* failure()
            yield* verify(row)
            const now = yield* Clock.currentTimeMillis
            yield* platform(() =>
              database
                .update(T.recordings)
                .set({
                  state: "committed",
                  backedUpAt: sql`coalesce(${T.recordings.backedUpAt}, ${now})`,
                })
                .where(
                  and(
                    eq(T.recordings.id, input.id),
                    eq(T.recordings.state, "uploading"),
                    eq(T.recordings.sha256, input.sha256),
                    eq(T.recordings.bytes, input.bytes),
                  ),
                )
                .run(),
            )
          }
          const saved = yield* read(input.id)
          if (saved.state === "deleted") {
            yield* platform(() => bucket.delete(key(input.id)))
            return yield* new M.RecordingError({ reason: "conflict" })
          }
          yield* verify(saved)
          return yield* Schema.decodeUnknownEffect(M.UploadReceipt)(
            receipt(saved),
          ).pipe(Effect.mapError(failure))
        }),
        list: Effect.fn("RecordingMedia.list")(function* (
          after: string,
          limit: number,
        ) {
          const result = yield* platform(() =>
            database
              .select()
              .from(T.recordings)
              .where(
                and(
                  eq(T.recordings.state, "committed"),
                  gt(T.recordings.id, after),
                ),
              )
              .orderBy(asc(T.recordings.id))
              .limit(limit + 1)
              .all(),
          )
          const rows = yield* Effect.forEach(result, (raw) =>
            decodeRow(raw).pipe(Effect.mapError(failure)),
          )
          const page = rows.slice(0, limit)
          return {
            recordings: page.map(metadata),
            next: rows.length > limit ? (page.at(-1)?.id ?? null) : null,
          }
        }),
        get: Effect.fn("RecordingMedia.get")(function* (id: string) {
          return metadata(yield* committed(id))
        }),
        content: Effect.fn("RecordingMedia.content")(function* (
          id: string,
          range?: Headers,
        ) {
          yield* committed(id)
          const object = yield* platform(() =>
            bucket.get(key(id), range === undefined ? undefined : { range }),
          )
          if (object === null) return yield* failure()
          return object
        }),
        remove: Effect.fn("RecordingMedia.remove")(function* (id: string) {
          yield* read(id)
          yield* platform(() =>
            database
              .update(T.recordings)
              .set({ state: "deleted" })
              .where(eq(T.recordings.id, id))
              .run(),
          )
          yield* platform(() => bucket.delete(key(id)))
        }),
      })
    }),
  )
}
