import { and, eq, exists, gt, inArray, lt, sql } from "drizzle-orm"
import { drizzle } from "drizzle-orm/d1"
import { Context, Effect, Layer, Schema } from "effect"
import { D1Binding } from "../storage/D1.ts"
import * as M from "./Model.ts"
import {
  pluginChunks as chunks,
  pluginGenerations as generations,
  pluginRecords as records,
} from "./schema.ts"

const Namespace = Schema.Struct({ scope: M.Scope, plugin: M.Identifier })
export const Address = Schema.Struct({ ...Namespace.fields, key: M.Identifier })
export const Mutation = Schema.Struct({
  ...Address.fields,
  expectedRevision: M.Revision,
  value: Schema.NullOr(M.Payload),
  provenance: M.Provenance,
})
export const List = Schema.Struct({
  ...Namespace.fields,
  after: Schema.optionalKey(M.Identifier),
  limit: M.PageSize,
})
export const PluginRecord = Schema.Struct({
  key: M.Identifier,
  revision: M.StoredRevision,
  value: Schema.NullOr(M.Payload),
  provenance: M.Provenance,
})
export interface PluginRecord extends Schema.Schema.Type<typeof PluginRecord> {}

const Count = Schema.Int.check(
  Schema.isBetween({
    minimum: 1,
    maximum: M.MaxPluginValueBytes / M.PluginChunkBytes,
  }),
)
const ByteLength = Schema.Int.check(
  Schema.isBetween({ minimum: 1, maximum: M.MaxPluginValueBytes }),
)
const Digest = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/))
const Index = Schema.Int.check(
  Schema.isBetween({
    minimum: 0,
    maximum: M.MaxPluginValueBytes / M.PluginChunkBytes - 1,
  }),
)
export const Manifest = Schema.Struct({
  _tag: Schema.Literal("Chunked"),
  generation: M.Identifier,
  byteLength: ByteLength,
  chunkCount: Count,
  sha256: Digest,
})
export const PluginHead = Schema.Struct({
  ...PluginRecord.fields,
  value: Schema.NullOr(Schema.Union([M.Payload, Manifest])),
})
export interface PluginHead extends Schema.Schema.Type<typeof PluginHead> {}
export const Begin = Schema.Struct({
  ...Address.fields,
  generation: M.Identifier,
  expectedRevision: M.Revision,
  byteLength: ByteLength,
  chunkCount: Count,
  sha256: Digest,
  provenance: M.Provenance,
})
export const GenerationAddress = Schema.Struct({
  ...Address.fields,
  generation: M.Identifier,
})
export const PutChunk = Schema.Struct({
  ...GenerationAddress.fields,
  index: Index,
  data: M.Payload.members[1].fields.base64.check(
    Schema.isMaxLength(4 * Math.ceil(M.PluginChunkBytes / 3)),
  ),
})
export const ChunkPage = Schema.Struct({
  ...GenerationAddress.fields,
  after: Schema.optionalKey(Index),
  limit: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 8 })),
})
export const Chunk = Schema.Struct({ index: Index, data: PutChunk.fields.data })
const Generation = Schema.Struct({
  generation: M.Identifier,
  expectedRevision: M.Revision,
  byteLength: ByteLength,
  chunkCount: Count,
  sha256: Digest,
  provenance: M.Provenance,
  committed: Schema.Literals([0, 1]),
})

export class PluginStore extends Context.Service<
  PluginStore,
  {
    readonly get: (
      input: Schema.Schema.Type<typeof Address>,
    ) => Effect.Effect<PluginRecord | null, M.PersistenceError>
    readonly getHead: (
      input: Schema.Schema.Type<typeof Address>,
    ) => Effect.Effect<PluginHead | null, M.PersistenceError>
    readonly compareAndSet: (
      input: Schema.Schema.Type<typeof Mutation>,
    ) => Effect.Effect<PluginRecord, M.PersistenceError>
    readonly list: (input: Schema.Schema.Type<typeof List>) => Effect.Effect<
      {
        readonly items: ReadonlyArray<PluginRecord>
        readonly next: string | null
      },
      M.PersistenceError
    >
    readonly listHeads: (
      input: Schema.Schema.Type<typeof List>,
    ) => Effect.Effect<
      {
        readonly items: ReadonlyArray<PluginHead>
        readonly next: string | null
      },
      M.PersistenceError
    >
    readonly begin: (
      input: Schema.Schema.Type<typeof Begin>,
    ) => Effect.Effect<{ readonly generation: string }, M.PersistenceError>
    readonly putChunk: (
      input: Schema.Schema.Type<typeof PutChunk>,
    ) => Effect.Effect<void, M.PersistenceError>
    readonly commit: (
      input: Schema.Schema.Type<typeof GenerationAddress>,
    ) => Effect.Effect<PluginHead, M.PersistenceError>
    readonly chunks: (
      input: Schema.Schema.Type<typeof ChunkPage>,
    ) => Effect.Effect<
      {
        readonly items: ReadonlyArray<Schema.Schema.Type<typeof Chunk>>
        readonly next: number | null
      },
      M.PersistenceError
    >
  }
>()("chad/cloud/persistence/PluginStore") {}

const scopeColumns = (scope: M.Scope) => ({
  workspaceId: scope.workspaceId,
  scopeKind: scope._tag,
  scopeOwner: scope._tag === "Machine" ? scope.machineId : scope.workspaceId,
})
const namespace = (input: Schema.Schema.Type<typeof Namespace>) => {
  const scope = scopeColumns(input.scope)
  return and(
    eq(records.workspaceId, scope.workspaceId),
    eq(records.scopeKind, scope.scopeKind),
    eq(records.scopeOwner, scope.scopeOwner),
    eq(records.plugin, input.plugin),
  )
}
const parseRow = Effect.fn("PluginStore.parseRow")(function* (
  row: typeof records.$inferSelect,
) {
  const head = yield* M.decode(
    PluginHead,
    {
      key: row.key,
      revision: row.revision,
      value: yield* M.readJson(PluginHead.fields.value, row.value),
      provenance: yield* M.readJson(M.Provenance, row.provenance),
    },
    "corrupt_store",
  )
  if (
    head.value?._tag === "Chunked" &&
    (row.generation !== head.value.generation ||
      head.value.chunkCount !==
        Math.ceil(head.value.byteLength / M.PluginChunkBytes))
  )
    return yield* new M.PersistenceError({ reason: "corrupt_store" })
  return head
})

const sha256 = Effect.fn("PluginStore.sha256")(function* (bytes: Uint8Array) {
  const hash = yield* M.query(() =>
    crypto.subtle.digest("SHA-256", new Uint8Array(bytes)),
  )
  return Array.from(new Uint8Array(hash), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("")
})
const conflict = () => new M.PersistenceError({ reason: "conflict" })

export const layer = Layer.effect(
  PluginStore,
  Effect.gen(function* () {
    const db = drizzle(yield* D1Binding)
    const generationNamespace = (input: Schema.Schema.Type<typeof Address>) => {
      const scope = scopeColumns(input.scope)
      return and(
        eq(generations.workspaceId, scope.workspaceId),
        eq(generations.scopeKind, scope.scopeKind),
        eq(generations.scopeOwner, scope.scopeOwner),
        eq(generations.plugin, input.plugin),
        eq(generations.key, input.key),
      )
    }
    const generationWhere = (
      input: Schema.Schema.Type<typeof GenerationAddress>,
    ) =>
      and(
        generationNamespace(input),
        eq(generations.generation, input.generation),
      )
    const chunkNamespace = (input: Schema.Schema.Type<typeof Address>) => {
      const scope = scopeColumns(input.scope)
      return and(
        eq(chunks.workspaceId, scope.workspaceId),
        eq(chunks.scopeKind, scope.scopeKind),
        eq(chunks.scopeOwner, scope.scopeOwner),
        eq(chunks.plugin, input.plugin),
        eq(chunks.key, input.key),
      )
    }
    const chunkWhere = (input: Schema.Schema.Type<typeof GenerationAddress>) =>
      and(chunkNamespace(input), eq(chunks.generation, input.generation))
    const readGeneration = Effect.fn("PluginStore.readGeneration")(function* (
      input: Schema.Schema.Type<typeof GenerationAddress>,
    ) {
      const rows = yield* M.query(() =>
        db.select().from(generations).where(generationWhere(input)).limit(1),
      )
      const row = rows[0]
      if (row === undefined)
        return yield* new M.PersistenceError({ reason: "not_found" })
      const value = yield* M.decode(
        Generation,
        {
          generation: row.generation,
          expectedRevision: row.expectedRevision,
          byteLength: row.byteLength,
          chunkCount: row.chunkCount,
          sha256: row.sha256,
          committed: row.committed,
          provenance: yield* M.readJson(M.Provenance, row.provenance),
        },
        "corrupt_store",
      )
      if (value.chunkCount !== Math.ceil(value.byteLength / M.PluginChunkBytes))
        return yield* new M.PersistenceError({ reason: "corrupt_store" })
      return value
    })
    const getHead = Effect.fn("PluginStore.getHead")(function* (
      raw: Schema.Schema.Type<typeof Address>,
    ) {
      const input = yield* M.decode(Address, raw)
      const rows = yield* M.query(() =>
        db
          .select()
          .from(records)
          .where(and(namespace(input), eq(records.key, input.key)))
          .limit(1),
      )
      return rows[0] === undefined ? null : yield* parseRow(rows[0])
    })
    const begin = Effect.fn("PluginStore.begin")(function* (
      raw: Schema.Schema.Type<typeof Begin>,
    ) {
      const input = yield* M.decode(Begin, raw)
      if (input.chunkCount !== Math.ceil(input.byteLength / M.PluginChunkBytes))
        return yield* new M.PersistenceError({ reason: "invalid_input" })
      const known = yield* M.query(() =>
        db
          .select({ generation: generations.generation })
          .from(generations)
          .where(generationWhere(input))
          .limit(1),
      )
      if (known.length === 0) {
        const current = yield* getHead({
          scope: input.scope,
          plugin: input.plugin,
          key: input.key,
        })
        if ((current?.revision ?? 0) !== input.expectedRevision)
          return yield* conflict()
      }
      const provenance = yield* M.encode(input.provenance)
      const [, rows] = yield* M.query(() =>
        db.batch([
          db
            .insert(generations)
            .values({
              ...scopeColumns(input.scope),
              plugin: input.plugin,
              key: input.key,
              generation: input.generation,
              expectedRevision: input.expectedRevision,
              byteLength: input.byteLength,
              chunkCount: input.chunkCount,
              sha256: input.sha256,
              provenance,
            })
            .onConflictDoNothing(),
          db.select().from(generations).where(generationWhere(input)).limit(1),
        ]),
      )
      const row = rows[0]
      if (row === undefined)
        return yield* new M.PersistenceError({ reason: "corrupt_store" })
      if (
        row.expectedRevision !== input.expectedRevision ||
        row.byteLength !== input.byteLength ||
        row.chunkCount !== input.chunkCount ||
        row.sha256 !== input.sha256 ||
        row.provenance !== provenance
      )
        return yield* conflict()
      yield* readGeneration(input)
      return { generation: input.generation }
    })
    const putChunk = Effect.fn("PluginStore.putChunk")(function* (
      raw: Schema.Schema.Type<typeof PutChunk>,
    ) {
      const input = yield* M.decode(PutChunk, raw)
      const generation = yield* readGeneration(input)
      const bytes = yield* Schema.decodeEffect(Schema.Uint8ArrayFromBase64)(
        input.data,
      ).pipe(
        Effect.mapError(
          () => new M.PersistenceError({ reason: "invalid_input" }),
        ),
      )
      const expectedBytes = Math.min(
        M.PluginChunkBytes,
        generation.byteLength - input.index * M.PluginChunkBytes,
      )
      if (
        input.index >= generation.chunkCount ||
        bytes.length !== expectedBytes
      )
        return yield* new M.PersistenceError({ reason: "invalid_input" })
      const data = yield* Schema.encodeEffect(Schema.Uint8ArrayFromBase64)(
        bytes,
      ).pipe(
        Effect.mapError(
          () => new M.PersistenceError({ reason: "invalid_input" }),
        ),
      )
      const [, rows] = yield* M.query(() =>
        db.batch([
          db
            .insert(chunks)
            .select(
              db
                .select({
                  workspaceId: generations.workspaceId,
                  scopeKind: generations.scopeKind,
                  scopeOwner: generations.scopeOwner,
                  plugin: generations.plugin,
                  key: generations.key,
                  generation: generations.generation,
                  index: sql<number>`${input.index}`.as("chunk_index"),
                  data: sql<string>`${data}`.as("data"),
                })
                .from(generations)
                .where(generationWhere(input)),
            )
            .onConflictDoNothing(),
          db
            .select({ data: chunks.data })
            .from(chunks)
            .where(and(chunkWhere(input), eq(chunks.index, input.index)))
            .limit(1),
        ]),
      )
      if (rows[0]?.data !== data) return yield* conflict()
    })
    const chunkPage = Effect.fn("PluginStore.chunkPage")(function* (
      input: Schema.Schema.Type<typeof ChunkPage>,
    ) {
      const rows = yield* M.query(() =>
        db
          .select({ index: chunks.index, data: chunks.data })
          .from(chunks)
          .where(
            and(
              chunkWhere(input),
              input.after === undefined
                ? undefined
                : gt(chunks.index, input.after),
            ),
          )
          .orderBy(chunks.index)
          .limit(input.limit + 1),
      )
      const decoded = yield* M.decode(
        Schema.Array(Chunk),
        rows,
        "corrupt_store",
      )
      const items = decoded.slice(0, input.limit)
      const last = items.at(-1)
      return {
        items,
        next:
          decoded.length > input.limit && last !== undefined
            ? last.index
            : null,
      }
    })
    const readChunks = Effect.fn("PluginStore.chunks")(function* (
      raw: Schema.Schema.Type<typeof ChunkPage>,
    ) {
      const input = yield* M.decode(ChunkPage, raw)
      yield* readGeneration(input)
      return yield* chunkPage(input)
    })
    const readValue = Effect.fn("PluginStore.readValue")(function* (
      input: Schema.Schema.Type<typeof GenerationAddress>,
      generation: Schema.Schema.Type<typeof Generation>,
    ) {
      const bytes = new Uint8Array(generation.byteLength)
      let index = 0
      let after: number | undefined
      for (;;) {
        const page = yield* chunkPage({
          scope: input.scope,
          plugin: input.plugin,
          key: input.key,
          generation: input.generation,
          ...(after === undefined ? {} : { after }),
          limit: 8,
        })
        for (const item of page.items) {
          if (item.index !== index || index >= generation.chunkCount)
            return yield* new M.PersistenceError({ reason: "corrupt_store" })
          const chunk = yield* Schema.decodeEffect(Schema.Uint8ArrayFromBase64)(
            item.data,
          ).pipe(
            Effect.mapError(
              () => new M.PersistenceError({ reason: "corrupt_store" }),
            ),
          )
          const length = Math.min(
            M.PluginChunkBytes,
            generation.byteLength - index * M.PluginChunkBytes,
          )
          if (chunk.length !== length)
            return yield* new M.PersistenceError({ reason: "corrupt_store" })
          bytes.set(chunk, index * M.PluginChunkBytes)
          index += 1
        }
        if (page.next === null) break
        after = page.next
      }
      if (
        index !== generation.chunkCount ||
        (yield* sha256(bytes)) !== generation.sha256
      )
        return yield* new M.PersistenceError({ reason: "corrupt_store" })
      const text = yield* Effect.try({
        try: () => new TextDecoder("utf-8", { fatal: true }).decode(bytes),
        catch: () => new M.PersistenceError({ reason: "corrupt_store" }),
      })
      const value = yield* M.decode(
        Schema.fromJsonString(Schema.NullOr(M.Payload)),
        text,
        "corrupt_store",
      )
      return value
    })
    const manifestFor = (generation: Schema.Schema.Type<typeof Generation>) =>
      Manifest.make({
        _tag: "Chunked",
        generation: generation.generation,
        byteLength: generation.byteLength,
        chunkCount: generation.chunkCount,
        sha256: generation.sha256,
      })
    const commit = Effect.fn("PluginStore.commit")(function* (
      raw: Schema.Schema.Type<typeof GenerationAddress>,
    ) {
      const input = yield* M.decode(GenerationAddress, raw)
      const generation = yield* readGeneration(input)
      const payload = yield* readValue(input, generation).pipe(
        Effect.catchTag("PersistenceError", (error) =>
          error.reason === "corrupt_store" && generation.committed === 0
            ? Effect.fail(conflict())
            : Effect.fail(error),
        ),
      )
      const head: PluginHead = {
        key: input.key,
        revision: generation.expectedRevision + 1,
        provenance: generation.provenance,
        value:
          payload === null || generation.byteLength <= M.InlinePluginValueBytes
            ? payload
            : manifestFor(generation),
      }
      if (generation.committed === 1) return head
      const value = yield* M.encode(head.value)
      const provenance = yield* M.encode(head.provenance)
      const data = {
        generation: input.generation,
        value,
        provenance,
        revision: head.revision,
      }
      const ownsHead = exists(
        db
          .select({ key: records.key })
          .from(records)
          .where(
            and(
              namespace(input),
              eq(records.key, input.key),
              eq(records.generation, input.generation),
              eq(records.revision, head.revision),
            ),
          ),
      )
      const expired = and(
        generationNamespace(input),
        eq(generations.committed, 1),
        lt(generations.expectedRevision, generation.expectedRevision - 1),
      )
      const mutation =
        generation.expectedRevision === 0
          ? db
              .insert(records)
              .select(
                db
                  .select({
                    workspaceId: generations.workspaceId,
                    scopeKind: generations.scopeKind,
                    scopeOwner: generations.scopeOwner,
                    plugin: generations.plugin,
                    key: generations.key,
                    revision: sql<number>`${head.revision}`.as("revision"),
                    value: sql<string>`${value}`.as("value"),
                    provenance: generations.provenance,
                    generation: generations.generation,
                  })
                  .from(generations)
                  .where(generationWhere(input)),
              )
              .onConflictDoNothing()
              .returning()
          : db
              .update(records)
              .set(data)
              .where(
                and(
                  namespace(input),
                  eq(records.key, input.key),
                  eq(records.revision, generation.expectedRevision),
                  exists(
                    db
                      .select({ generation: generations.generation })
                      .from(generations)
                      .where(generationWhere(input)),
                  ),
                ),
              )
              .returning()
      const [, published] = yield* M.query(() =>
        db.batch([
          mutation,
          db
            .update(generations)
            .set({ committed: 1 })
            .where(
              and(
                generationWhere(input),
                exists(
                  db
                    .select({ key: records.key })
                    .from(records)
                    .where(
                      and(
                        namespace(input),
                        eq(records.key, input.key),
                        eq(records.generation, input.generation),
                        eq(records.revision, head.revision),
                      ),
                    ),
                ),
              ),
            )
            .returning(),
          db
            .delete(chunks)
            .where(
              and(
                chunkNamespace(input),
                ownsHead,
                inArray(
                  chunks.generation,
                  db
                    .select({ generation: generations.generation })
                    .from(generations)
                    .where(expired),
                ),
              ),
            ),
          db.delete(generations).where(and(expired, ownsHead)),
        ]),
      )
      if (published[0] === undefined) {
        const latest = yield* readGeneration(input)
        if (latest.committed !== 1) {
          yield* M.query(() =>
            db.batch([
              db.delete(chunks).where(
                and(
                  chunkWhere(input),
                  exists(
                    db
                      .select({ generation: generations.generation })
                      .from(generations)
                      .where(
                        and(
                          generationWhere(input),
                          eq(generations.committed, 0),
                        ),
                      ),
                  ),
                ),
              ),
              db
                .delete(generations)
                .where(
                  and(generationWhere(input), eq(generations.committed, 0)),
                ),
            ]),
          )
          return yield* conflict()
        }
      }
      return head
    })
    const logical = Effect.fn("PluginStore.logical")(function* (
      input: Schema.Schema.Type<typeof Address>,
      head: PluginHead,
    ) {
      if (head.value?._tag !== "Chunked")
        return yield* M.decode(PluginRecord, head, "corrupt_store")
      const generationInput = { ...input, generation: head.value.generation }
      const generation = yield* readGeneration(generationInput)
      if (
        generation.committed !== 1 ||
        generation.expectedRevision + 1 !== head.revision ||
        JSON.stringify(generation.provenance) !==
          JSON.stringify(head.provenance) ||
        JSON.stringify(manifestFor(generation)) !== JSON.stringify(head.value)
      )
        return yield* new M.PersistenceError({ reason: "corrupt_store" })
      const value = yield* readValue(generationInput, generation)
      return { ...head, value }
    })
    const get = Effect.fn("PluginStore.get")(function* (
      raw: Schema.Schema.Type<typeof Address>,
    ) {
      const input = yield* M.decode(Address, raw)
      const head = yield* getHead(input)
      return head === null ? null : yield* logical(input, head)
    })
    const compareAndSet = Effect.fn("PluginStore.compareAndSet")(function* (
      raw: Schema.Schema.Type<typeof Mutation>,
    ) {
      const input = yield* M.decode(Mutation, raw)
      const text = yield* M.encodePluginValue(input.value)
      const bytes = new TextEncoder().encode(text)
      const hash = yield* sha256(bytes)
      const generation = yield* Effect.try({
        try: () => crypto.randomUUID(),
        catch: () => new M.PersistenceError({ reason: "storage" }),
      })
      const currentRows = yield* M.query(() =>
        db
          .select({
            revision: records.revision,
            generation: records.generation,
          })
          .from(records)
          .where(and(namespace(input), eq(records.key, input.key)))
          .limit(1),
      )
      const current =
        currentRows[0] === undefined
          ? undefined
          : yield* M.decode(
              Schema.Struct({
                revision: M.StoredRevision,
                generation: Schema.NullOr(M.Identifier),
              }),
              currentRows[0],
              "corrupt_store",
            )
      if (
        (current === undefined && input.expectedRevision !== 0) ||
        (current !== undefined && current.revision !== input.expectedRevision)
      )
        return yield* conflict()
      const generationInput = {
        scope: input.scope,
        plugin: input.plugin,
        key: input.key,
        generation,
      }
      yield* begin({
        ...generationInput,
        expectedRevision: input.expectedRevision,
        byteLength: bytes.length,
        chunkCount: Math.ceil(bytes.length / M.PluginChunkBytes),
        sha256: hash,
        provenance: input.provenance,
      })
      const count = Math.ceil(bytes.length / M.PluginChunkBytes)
      for (let start = 0; start < count; start += 12) {
        const page: Array<typeof chunks.$inferInsert> = []
        for (
          let index = start;
          index < Math.min(start + 12, count);
          index += 1
        ) {
          const data = yield* Schema.encodeEffect(Schema.Uint8ArrayFromBase64)(
            bytes.slice(
              index * M.PluginChunkBytes,
              (index + 1) * M.PluginChunkBytes,
            ),
          ).pipe(
            Effect.mapError(
              () => new M.PersistenceError({ reason: "invalid_input" }),
            ),
          )
          page.push({
            ...scopeColumns(input.scope),
            plugin: input.plugin,
            key: input.key,
            generation,
            index,
            data,
          })
        }
        const [, stored] = yield* M.query(() =>
          db.batch([
            db.insert(chunks).values(page).onConflictDoNothing(),
            db
              .select({ index: chunks.index, data: chunks.data })
              .from(chunks)
              .where(
                and(
                  chunkWhere(generationInput),
                  inArray(
                    chunks.index,
                    page.map((item) => item.index),
                  ),
                ),
              )
              .limit(12),
          ]),
        )
        const decoded = yield* M.decode(
          Schema.Array(Chunk),
          stored,
          "corrupt_store",
        )
        const expected = new Map(page.map((item) => [item.index, item.data]))
        if (
          decoded.length !== page.length ||
          decoded.some((item) => expected.get(item.index) !== item.data)
        )
          return yield* conflict()
      }
      const head = yield* commit(generationInput)
      return {
        key: head.key,
        revision: head.revision,
        value: input.value,
        provenance: head.provenance,
      }
    })
    const listHeads = Effect.fn("PluginStore.listHeads")(function* (
      raw: Schema.Schema.Type<typeof List>,
    ) {
      const input = yield* M.decode(List, raw)
      const rows = yield* M.query(() =>
        db
          .select()
          .from(records)
          .where(
            and(
              namespace(input),
              input.after === undefined
                ? undefined
                : gt(records.key, input.after),
            ),
          )
          .orderBy(records.key)
          .limit(input.limit + 1),
      )
      const decoded = yield* Effect.forEach(rows, parseRow)
      const items: PluginHead[] = []
      let size = 0
      for (const head of decoded.slice(0, input.limit)) {
        const bytes = new TextEncoder().encode(JSON.stringify(head)).length
        if (items.length > 0 && size + bytes > 512 * 1024) break
        items.push(head)
        size += bytes
      }
      const last = items.at(-1)
      return {
        items,
        next:
          decoded.length > items.length && last !== undefined ? last.key : null,
      }
    })
    const list = Effect.fn("PluginStore.list")(function* (
      raw: Schema.Schema.Type<typeof List>,
    ) {
      const input = yield* M.decode(List, raw)
      const heads = yield* listHeads(input)
      const items: PluginRecord[] = []
      for (const head of heads.items) {
        if (head.value?._tag === "Chunked" && items.length > 0) break
        items.push(
          yield* logical(
            { scope: input.scope, plugin: input.plugin, key: head.key },
            head,
          ),
        )
        if (head.value?._tag === "Chunked") break
      }
      const last = items.at(-1)
      return {
        items,
        next:
          items.length < heads.items.length && last !== undefined
            ? last.key
            : heads.next,
      }
    })
    return PluginStore.of({
      get,
      getHead,
      compareAndSet,
      list,
      listHeads,
      begin,
      putChunk,
      commit,
      chunks: readChunks,
    })
  }),
)
