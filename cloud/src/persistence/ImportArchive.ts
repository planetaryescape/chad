import { and, eq, gt, sql } from "drizzle-orm"
import { drizzle } from "drizzle-orm/d1"
import { Context, Effect, Layer, Schema } from "effect"
import { D1Binding } from "../storage/D1.ts"
import * as M from "./Model.ts"
import { archiveRecords as records, importSources } from "./schema.ts"

export const Import = Schema.Struct({
  workspaceId: M.Identifier,
  importId: M.Identifier,
})
export const ImportSource = Schema.Struct({
  archiveVersion: Schema.Literal(1),
  sourceId: M.Identifier,
  sourceVersion: M.Identifier,
  exportedAt: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  metadata: M.Payload,
})
export interface ImportSource extends Schema.Schema.Type<typeof ImportSource> {}
export const Register = Schema.Struct({
  ...Import.fields,
  source: ImportSource,
})
const Store = Schema.Struct({ ...Import.fields, sourceStore: M.Identifier })
export const ArchiveRecord = Schema.Struct({
  sourceKey: Schema.String.check(Schema.isMaxLength(1024)),
  sourceVersion: M.Identifier,
  disposition: Schema.Literals(["retained_history", "source_metadata"]),
  payload: M.Payload,
  provenance: M.Provenance,
})
export interface ArchiveRecord extends Schema.Schema.Type<
  typeof ArchiveRecord
> {}
export const Retain = Schema.Struct({ ...Store.fields, record: ArchiveRecord })
export const Export = Schema.Struct({
  ...Store.fields,
  after: Schema.optionalKey(ArchiveRecord.fields.sourceKey),
  limit: M.PageSize,
})
export interface ArchivePage {
  readonly archiveVersion: 1
  readonly source: ImportSource
  readonly sourceStore: string
  readonly items: ReadonlyArray<ArchiveRecord>
  readonly next: string | null
}

export class ImportArchive extends Context.Service<
  ImportArchive,
  {
    readonly register: (
      input: Schema.Schema.Type<typeof Register>,
    ) => Effect.Effect<ImportSource, M.PersistenceError>
    readonly source: (
      input: Schema.Schema.Type<typeof Import>,
    ) => Effect.Effect<ImportSource, M.PersistenceError>
    readonly seal: (
      input: Schema.Schema.Type<typeof Import>,
    ) => Effect.Effect<void, M.PersistenceError>
    readonly retain: (
      input: Schema.Schema.Type<typeof Retain>,
    ) => Effect.Effect<ArchiveRecord, M.PersistenceError>
    readonly exportPage: (
      input: Schema.Schema.Type<typeof Export>,
    ) => Effect.Effect<ArchivePage, M.PersistenceError>
    readonly listStores: (
      input: Schema.Schema.Type<typeof Import> & {
        readonly after?: string
        readonly limit: number
      },
    ) => Effect.Effect<
      { readonly items: ReadonlyArray<string>; readonly next: string | null },
      M.PersistenceError
    >
  }
>()("chad/cloud/persistence/ImportArchive") {}

export const ListStores = Schema.Struct({
  ...Import.fields,
  after: Schema.optionalKey(M.Identifier),
  limit: M.PageSize,
})

export const layer = Layer.effect(
  ImportArchive,
  Effect.gen(function* () {
    const db = drizzle(yield* D1Binding)
    const sourceState = Effect.fn("ImportArchive.sourceState")(function* (
      raw: Schema.Schema.Type<typeof Import>,
    ) {
      const input = yield* M.decode(Import, raw)
      const rows = yield* M.query(() =>
        db
          .select()
          .from(importSources)
          .where(
            and(
              eq(importSources.workspaceId, input.workspaceId),
              eq(importSources.importId, input.importId),
            ),
          )
          .limit(1),
      )
      if (rows[0] === undefined)
        return yield* new M.PersistenceError({ reason: "not_found" })
      const state = yield* M.decode(
        Schema.Struct({ sealed: Schema.Literals([0, 1]) }),
        { sealed: rows[0].sealed },
        "corrupt_store",
      )
      return {
        ...state,
        source: yield* M.readJson(ImportSource, rows[0].source),
      }
    })
    const source = Effect.fn("ImportArchive.source")(function* (
      raw: Schema.Schema.Type<typeof Import>,
    ) {
      return (yield* sourceState(raw)).source
    })
    const register = Effect.fn("ImportArchive.register")(function* (
      raw: Schema.Schema.Type<typeof Register>,
    ) {
      const input = yield* M.decode(Register, raw)
      const encoded = yield* M.encode(input.source)
      const [, rows] = yield* M.query(() =>
        db.batch([
          db
            .insert(importSources)
            .values({
              workspaceId: input.workspaceId,
              importId: input.importId,
              source: encoded,
            })
            .onConflictDoNothing(),
          db
            .select()
            .from(importSources)
            .where(
              and(
                eq(importSources.workspaceId, input.workspaceId),
                eq(importSources.importId, input.importId),
              ),
            )
            .limit(1),
        ]),
      )
      if (rows[0] === undefined)
        return yield* new M.PersistenceError({ reason: "corrupt_store" })
      const stored = yield* M.readJson(ImportSource, rows[0].source)
      if (rows[0].source !== encoded)
        return yield* new M.PersistenceError({ reason: "conflict" })
      return stored
    })
    const retain = Effect.fn("ImportArchive.retain")(function* (
      raw: Schema.Schema.Type<typeof Retain>,
    ) {
      const input = yield* M.decode(Retain, raw)
      if (
        input.record.provenance.importId !== input.importId ||
        input.record.provenance.sourceStore !== input.sourceStore ||
        input.record.provenance.sourceKey !== input.record.sourceKey ||
        input.record.provenance.sourceVersion !== input.record.sourceVersion
      )
        return yield* new M.PersistenceError({ reason: "invalid_input" })
      yield* source({
        workspaceId: input.workspaceId,
        importId: input.importId,
      })
      const encoded = yield* M.encode(input.record)
      const [, rows] = yield* M.query(() =>
        db.batch([
          db
            .insert(records)
            .select(
              db
                .select({
                  workspaceId: importSources.workspaceId,
                  importId: importSources.importId,
                  sourceStore: sql<string>`${input.sourceStore}`.as(
                    "source_store",
                  ),
                  sourceKey: sql<string>`${input.record.sourceKey}`.as(
                    "source_key",
                  ),
                  record: sql<string>`${encoded}`.as("record"),
                })
                .from(importSources)
                .where(
                  and(
                    eq(importSources.workspaceId, input.workspaceId),
                    eq(importSources.importId, input.importId),
                    eq(importSources.sealed, 0),
                  ),
                ),
            )
            .onConflictDoNothing(),
          db
            .select()
            .from(records)
            .where(
              and(
                eq(records.workspaceId, input.workspaceId),
                eq(records.importId, input.importId),
                eq(records.sourceStore, input.sourceStore),
                eq(records.sourceKey, input.record.sourceKey),
              ),
            )
            .limit(1),
        ]),
      )
      if (rows[0] === undefined)
        return yield* new M.PersistenceError({ reason: "conflict" })
      const stored = yield* M.readJson(ArchiveRecord, rows[0].record)
      if (rows[0].record !== encoded)
        return yield* new M.PersistenceError({ reason: "conflict" })
      return stored
    })
    const exportPage = Effect.fn("ImportArchive.exportPage")(function* (
      raw: Schema.Schema.Type<typeof Export>,
    ) {
      const input = yield* M.decode(Export, raw)
      const state = yield* sourceState({
        workspaceId: input.workspaceId,
        importId: input.importId,
      })
      if (state.sealed !== 1)
        return yield* new M.PersistenceError({ reason: "conflict" })
      const rows = yield* M.query(() =>
        db
          .select()
          .from(records)
          .where(
            and(
              eq(records.workspaceId, input.workspaceId),
              eq(records.importId, input.importId),
              eq(records.sourceStore, input.sourceStore),
              input.after === undefined
                ? undefined
                : gt(records.sourceKey, input.after),
            ),
          )
          .orderBy(records.sourceKey)
          .limit(input.limit + 1),
      )
      const decoded = yield* Effect.forEach(rows, (row) =>
        Effect.gen(function* () {
          const record = yield* M.readJson(ArchiveRecord, row.record)
          if (
            record.sourceKey !== row.sourceKey ||
            record.provenance.importId !== row.importId ||
            record.provenance.sourceStore !== row.sourceStore ||
            record.provenance.sourceKey !== row.sourceKey ||
            record.provenance.sourceVersion !== record.sourceVersion
          )
            return yield* new M.PersistenceError({ reason: "corrupt_store" })
          return record
        }),
      )
      return {
        archiveVersion: state.source.archiveVersion,
        source: state.source,
        sourceStore: input.sourceStore,
        ...M.page(decoded, input.limit, (row) => row.sourceKey),
      }
    })
    const listStores = Effect.fn("ImportArchive.listStores")(function* (
      raw: Schema.Schema.Type<typeof ListStores>,
    ) {
      const input = yield* M.decode(ListStores, raw)
      const state = yield* sourceState({
        workspaceId: input.workspaceId,
        importId: input.importId,
      })
      if (state.sealed !== 1)
        return yield* new M.PersistenceError({ reason: "conflict" })
      const rows = yield* M.query(() =>
        db
          .selectDistinct({ sourceStore: records.sourceStore })
          .from(records)
          .where(
            and(
              eq(records.workspaceId, input.workspaceId),
              eq(records.importId, input.importId),
              input.after === undefined
                ? undefined
                : gt(records.sourceStore, input.after),
            ),
          )
          .orderBy(records.sourceStore)
          .limit(input.limit + 1),
      )
      const decoded = yield* M.decode(
        Schema.Array(M.Identifier),
        rows.map((row) => row.sourceStore),
        "corrupt_store",
      )
      return M.page(decoded, input.limit, (store) => store)
    })
    const seal = Effect.fn("ImportArchive.seal")(function* (
      raw: Schema.Schema.Type<typeof Import>,
    ) {
      const input = yield* M.decode(Import, raw)
      yield* source(input)
      yield* M.query(() =>
        db
          .update(importSources)
          .set({ sealed: 1 })
          .where(
            and(
              eq(importSources.workspaceId, input.workspaceId),
              eq(importSources.importId, input.importId),
            ),
          )
          .run(),
      )
    })
    return ImportArchive.of({
      register,
      source,
      retain,
      exportPage,
      listStores,
      seal,
    })
  }),
)
