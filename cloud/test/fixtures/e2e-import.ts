import { Effect, Schema } from "effect"
import { Buffer } from "node:buffer"

export const exportTimers = (
  rows: ReadonlyArray<Readonly<Record<string, string | number | null>>>,
  queued: ReadonlyArray<Readonly<Record<string, string | number | null>>> = [],
) =>
  exportTables({
    timers: rows,
    ...(queued.length === 0 ? {} : { cluster_messages: queued }),
  })

export const exportTables = (
  source: Readonly<
    Record<
      string,
      ReadonlyArray<
        Readonly<Record<string, string | number | Uint8Array | null>>
      >
    >
  >,
) => {
  const tables = Object.entries(source).map(([name, entries]) => {
    const columns = Object.keys(entries[0] ?? {})
    const records = entries.map((row) =>
      columns.map((column) => {
        const value = row[column]
        if (value instanceof Uint8Array)
          return { type: "blob", value: Buffer.from(value).toString("hex") }
        if (value === null) return { type: "null" }
        if (typeof value === "string") return { type: "text", value }
        if (typeof value === "number")
          return { type: "integer", value: String(value) }
        throw new Error("Missing timer export cell")
      }),
    )
    return {
      name,
      columns,
      records,
      rowCount: records.length,
      recordBytes: records.reduce(
        (sum, row) =>
          sum + new TextEncoder().encode(JSON.stringify(row)).length,
        0,
      ),
    }
  })
  return JSON.stringify({
    format: "chad-sqlite-export",
    version: 1,
    provenance: {
      sourceFile: "e2e-timers.sqlite",
      exportedAt: "2026-12-18T00:00:00Z",
      sqliteVersion: "3.53.0",
      userVersion: 0,
      schemaVersion: tables.length,
      snapshot: "sqlite-read-transaction",
    },
    schema: tables.map((table) => ({
      type: "table",
      name: table.name,
      tableName: table.name,
      sql: `CREATE TABLE "${table.name}" (${table.columns.join(", ")})`,
    })),
    tables,
  })
}

export const importThroughHttp = async (
  address: URL,
  token: string,
  text: string,
  settings: unknown,
) => {
  const post = async <A>(
    path: string,
    body: unknown,
    schema: Schema.ConstraintDecoder<A>,
    currentAddress = address,
  ) => {
    const response = await fetch(new URL(path, currentAddress), {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    })
    const input: unknown = await response.json()
    if (response.status !== 200) {
      throw new Error(`${path}: ${response.status} ${JSON.stringify(input)}`)
    }
    return Effect.runPromise(Schema.decodeUnknownEffect(schema)(input))
  }
  const plan = await post(
    "/api/import/plan",
    { text, settings },
    Schema.Struct({
      workspaceId: Schema.String,
      importId: Schema.String,
      sourceDigest: Schema.String,
      planDigest: Schema.String,
      sourceReady: Schema.Boolean,
      blockers: Schema.Array(Schema.Unknown),
    }),
  )
  if (!plan.sourceReady || plan.blockers.length > 0) {
    throw new Error(
      `Blocked production import: ${JSON.stringify(plan.blockers)}`,
    )
  }
  const identity = {
    workspaceId: plan.workspaceId,
    importId: plan.importId,
    sourceDigest: plan.sourceDigest,
    planDigest: plan.planDigest,
  }
  const Page = Schema.Struct({
    nextCursor: Schema.NullOr(Schema.Int),
    receipt: Schema.optionalKey(
      Schema.NullOr(Schema.Struct({ receiptId: Schema.String })),
    ),
  })
  let receiptId: string | undefined
  for (const purpose of ["stage", "activate"]) {
    let cursor = 0
    let complete = false
    for (let page = 0; page < 100; page++) {
      const result = await post(
        `/api/import/${purpose}`,
        {
          text,
          settings,
          expectedPlanDigest: plan.planDigest,
          cursor,
          batchSize: 32,
          approval: {
            ...identity,
            decision: "Approved",
            purpose,
            acknowledgesNoLiveExecution: true,
          },
        },
        Page,
      )
      if (result.receipt != null) receiptId = result.receipt.receiptId
      if (result.nextCursor === null) {
        complete = true
        break
      }
      if (result.nextCursor <= cursor)
        throw new Error("Non-advancing import cursor")
      cursor = result.nextCursor
    }
    if (!complete)
      throw new Error("Production import exceeded fixture page limit")
  }
  if (receiptId === undefined)
    throw new Error("Missing activated import receipt")
  const release = { ...identity, receiptId }
  return {
    identity,
    receiptId,
    release: (currentAddress = address) =>
      post(
        "/api/import/release",
        {
          ...release,
          approval: {
            ...release,
            decision: "Approved",
            purpose: "release",
            acknowledgesLiveExecution: true,
          },
        },
        Schema.Struct({ liveHandoverAuthorized: Schema.Literal(true) }),
        currentAddress,
      ),
  }
}
