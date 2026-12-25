// Test support for the bundled asphodel plugin. An HttpClient that plays the asphodel daemon in memory and records
// every request. The answers have the shapes of crates/asphodel/src/serve/api.rs in tim-smart/asphodel at f8ccdea, as
// a real daemon gave them with no LLM set. Nothing here is the daemon. The request bodies are typed `any`, which the
// repo's lint refuses.
/* oxlint-disable typescript/no-explicit-any */
import * as Effect from "effect/Effect"
import * as HttpClient from "effect/http/HttpClient"
import * as HttpClientError from "effect/http/HttpClientError"
import * as HttpClientResponse from "effect/http/HttpClientResponse"

export interface Request {
  readonly method: string
  readonly path: string
  readonly query: Record<string, string>
  readonly body: any
  /** The request's Authorization header, when it has one. */
  readonly authorization?: string | undefined
}

export const make = () => {
  const state = {
    up: true,
    requests: [] as Array<Request>,
    refused: 0,
    /** Routes, as "POST /bank/turns", that answer 200 with a body that matches none of the daemon's answers. */
    invalid: new Set<string>(),
    bank: false,
    blocks: 0,
    recalls: 0,
    status: {
      version: "0.1.0",
      attention: [] as Array<string>,
      purge: { state: "running" as "unchecked" | "running" | "paused" },
      banks: {
        chad: { queued: 0, failed_chunks: 0, failed_refreshes: 0 },
      } as Record<
        string,
        { queued: number; failed_chunks: number; failed_refreshes: number }
      >,
      last_sweep: { completed_at: "2026-12-25T00:00:00Z" } as {
        completed_at: string
      } | null,
      last_backup_at: null as string | null,
      llm_retrying: [] as Array<{
        caller: string
        since: string
        attempts: number
        error: string
      }>,
    },
    config: {
      version: "0.1.0",
      purge: { state: "running" as "unchecked" | "running" | "paused" },
      llm: { auth: "api_key", token_file: null, logged_in: false } as {
        auth: string
        token_file: string | null
        logged_in: boolean
      } | null,
      tuning: {
        llm: {
          model: "gemma4-asphodel" as string | null,
          endpoint: "http://127.0.0.1:11434/v1" as string | null,
        },
      },
      fake_llm: false,
    },
    models: [
      {
        id: "model-1",
        name: "profile",
        question: "Who is the user?",
        kinds: ["fact", "state"],
        entity: null,
        min_volatility: null,
        max_tokens: 400,
        enabled: true,
        answer: "### Profile\nTim lives in Auckland.",
        cites: ["m1"],
        last_refreshed_at: "2026-12-25T01:00:00Z",
        last_error: null,
        last_error_at: null,
      },
    ] as Array<Record<string, unknown>>,
    memories: [
      {
        id: "m1",
        sentence: "Tim lives in Auckland.",
        kind: "fact",
        phase: "current",
        status: "live",
        significance: {
          extracted: "notable",
          owner: null,
          effective: "notable",
          value: 0.5,
        },
        observed_at: "2026-12-20T09:00:00Z",
        created_at: "2026-12-20T09:00:05Z",
        source: "src-turn-1",
        source_kind: "turn",
        document_id: null,
        session_id: "sess-1",
        superseded_by: null,
        ended_by: null,
        strength: 1.4,
        recallable: true,
      },
      {
        id: "m2",
        sentence: "Tim has a dentist appointment on Friday.",
        kind: "event",
        phase: "upcoming",
        status: "live",
        significance: {
          extracted: "minor",
          owner: "kept",
          effective: "kept",
          value: 1,
        },
        observed_at: "2026-12-21T10:00:00Z",
        created_at: "2026-12-21T10:00:05Z",
        source: "src-turn-2",
        source_kind: "turn",
        document_id: null,
        session_id: "sess-1",
        superseded_by: null,
        ended_by: null,
        strength: 2.1,
        recallable: true,
      },
    ] as Array<Record<string, unknown>>,
    documents: [
      {
        id: "src-doc-1",
        kind: "document",
        document_id: "seed-doc",
        session_id: null,
        message_at: null,
        observed_at: "2026-12-19T00:00:00Z",
        ingested_at: "2026-12-19T00:01:00Z",
        chunks: 1,
        queued: 0,
        failed: 0,
        memories: 1,
        gone: null,
        secret_kinds: [],
      },
    ] as Array<Record<string, unknown>>,
    memoryPageSize: 200,
    turnsCount: 2,
  }

  const answer = (request: Request): [status: number, body: unknown] => {
    const route = `${request.method} ${request.path.replace(/^\/v1/, "").replace(/^\/banks\/[^/]+/, "/bank")}`
    const now = new Date().toISOString()
    if (state.invalid.has(route)) return [200, {}]
    if (route === "GET /health")
      return [200, { version: "0.1.0", ready: true, setup: false, now }]
    if (route === "GET /status") return [200, state.status]
    if (route === "GET /config") return [200, state.config]
    if (route === "GET /banks") {
      const counts = {
        live: 0,
        superseded: 0,
        ended: 0,
        retracted: 0,
        forgetting: 0,
      }
      let kept = 0
      for (const memory of state.memories) {
        const status = memory["status"] as keyof typeof counts
        if (status in counts) counts[status]++
        const sig = memory["significance"] as { effective?: string } | undefined
        if (sig?.effective === "kept") kept++
      }
      const activeDocuments = new Set(
        state.documents
          .filter((doc) => doc["gone"] === null)
          .map((doc) => String(doc["document_id"])),
      )
      return [
        200,
        {
          banks: [
            {
              name: "chad",
              owner_name: "Tim",
              assistant_name: "chad",
              timezone: "Pacific/Auckland",
              created_at: now,
              turns: state.turnsCount,
              last_turn_at: now,
              memories: counts,
              kept,
              kinds: {},
              significance: {},
              sources: {
                turns: state.turnsCount,
                documents: activeDocuments.size,
                document_versions: state.documents.length,
                tombstoned: 0,
                removed: 0,
              },
              chunks: { queued: 0, failed: 0 },
              models: state.models.length,
            },
          ],
        },
      ]
    }
    if (route === "PUT /bank") {
      const created = !state.bank
      state.bank = true
      return [
        created ? 201 : 200,
        {
          id: "bank-1",
          name: "chad",
          owner_name: request.body.owner_name,
          assistant_name: request.body.assistant_name,
          timezone: request.body.timezone,
          embedding_model: "embedding",
          reranker_model: "reranker",
          created,
        },
      ]
    }
    if (route === "GET /bank/models")
      return [200, { models: state.models, budget: 1000 }]
    if (route === "GET /bank/memories") {
      const offset = request.query["cursor"]
        ? Number(request.query["cursor"])
        : 0
      const limit = Math.min(
        Number(request.query["limit"] ?? state.memoryPageSize),
        state.memoryPageSize,
      )
      const slice = state.memories.slice(offset, offset + limit)
      const next =
        offset + slice.length < state.memories.length
          ? String(offset + slice.length)
          : null
      return [
        200,
        {
          memories: slice,
          total: state.memories.length,
          statuses: {
            live: 0,
            superseded: 0,
            ended: 0,
            retracted: 0,
            forgetting: 0,
          },
          next_cursor: next,
          as_of: now,
        },
      ]
    }
    if (route === "GET /bank/sources")
      return [
        200,
        {
          sources: state.documents,
          total: state.documents.length,
          next_cursor: null,
        },
      ]
    if (route === "GET /bank/system-prompt") {
      const id = `block-${++state.blocks}`
      return [
        200,
        {
          id,
          built_at: now,
          text: `[asphodel agenda, ${id}]`,
          agenda: [],
          cited: [],
        },
      ]
    }
    if (route === "POST /bank/prefetch") {
      const id = `recall-${++state.recalls}`
      return [
        200,
        {
          recall_id: id,
          text: `[memories for "${request.body.query}", ${id}]`,
          injected: ["m1"],
          reranked: true,
        },
      ]
    }
    if (route === "POST /bank/turns") {
      const tombstone = request.body.forget_requested === true
      return [
        200,
        {
          source: `source-${state.requests.length}`,
          outcome: tombstone ? "tombstone" : "stored",
          chunks_queued: tombstone ? 0 : 1,
          chunks_skipped: 0,
          secret_kinds: [],
          speaker: tombstone ? null : { entity: "user", owner: true },
        },
      ]
    }
    if (route === "POST /bank/documents") {
      const source = `source-doc-${state.requests.length}`
      state.documents.unshift({
        id: source,
        kind: "document",
        document_id: request.body.document_id,
        session_id: null,
        message_at: null,
        observed_at: `${request.body.reference_date}T00:00:00Z`,
        ingested_at: now,
        chunks: 1,
        queued: 1,
        failed: 0,
        memories: 0,
        gone: null,
        secret_kinds: [],
      })
      return [
        200,
        {
          source,
          outcome: "stored",
          chunks_queued: 1,
          chunks_skipped: 0,
          secret_kinds: [],
          speaker: null,
        },
      ]
    }
    if (route === "POST /bank/documents/remove") {
      const matching = state.documents.filter(
        (doc) =>
          doc["document_id"] === request.body.document_id &&
          doc["gone"] === null,
      )
      if (matching.length === 0)
        return [
          404,
          { error: "the bank has no such document, or it was removed already" },
        ]
      for (const doc of matching) doc["gone"] = { reason: "removed" }
      return [
        200,
        {
          document_id: request.body.document_id,
          sources: matching.map((doc) => String(doc["id"])),
          forgotten: [],
          dequeued: 0,
        },
      ]
    }
    if (route === "POST /bank/recall")
      return [
        200,
        {
          recall_id: `recall-${++state.recalls}`,
          results: [{ id: "m7" }],
          text: "m7: Tim's dentist is Dr. Lee",
          reranked: true,
        },
      ]
    if (route === "POST /bank/forget") {
      for (const id of request.body.ids as ReadonlyArray<string>) {
        const found = state.memories.find((memory) => memory["id"] === id)
        if (found) found["status"] = "forgetting"
      }
      return [200, { forgotten: request.body.ids, unknown: [] }]
    }
    if (route === "POST /bank/keep") {
      for (const id of request.body.ids as ReadonlyArray<string>) {
        const found = state.memories.find((memory) => memory["id"] === id)
        if (found) {
          const sig = found["significance"] as Record<string, unknown>
          sig["owner"] = "kept"
          sig["effective"] = "kept"
        }
      }
      return [200, { kept: request.body.ids, unknown: [] }]
    }
    if (route === "POST /bank/unkeep") {
      for (const id of request.body.ids as ReadonlyArray<string>) {
        const found = state.memories.find((memory) => memory["id"] === id)
        if (found) {
          const sig = found["significance"] as Record<string, unknown>
          sig["owner"] = null
          sig["effective"] = sig["extracted"]
        }
      }
      return [200, { unkept: request.body.ids, unknown: [] }]
    }
    const retractMatch = /^POST \/bank\/memories\/([^/]+)\/retract$/.exec(route)
    if (retractMatch) {
      const id = decodeURIComponent(retractMatch[1]!)
      const found = state.memories.find((memory) => memory["id"] === id)
      if (!found) return [404, { error: "no such memory in the bank" }]
      found["status"] = "retracted"
      return [200, { memory: id, retracted_at: now, reopened: [] }]
    }
    const endMatch = /^POST \/bank\/memories\/([^/]+)\/end$/.exec(route)
    if (endMatch) {
      const id = decodeURIComponent(endMatch[1]!)
      const found = state.memories.find((memory) => memory["id"] === id)
      if (!found) return [404, { error: "no such memory in the bank" }]
      found["status"] = "ended"
      return [200, { memory: id, ended_at: now }]
    }
    const reopenMatch = /^POST \/bank\/memories\/([^/]+)\/reopen$/.exec(route)
    if (reopenMatch) {
      const id = decodeURIComponent(reopenMatch[1]!)
      const found = state.memories.find((memory) => memory["id"] === id)
      if (!found) return [404, { error: "no such memory in the bank" }]
      found["status"] = "live"
      return [200, { memory: id }]
    }
    if (/^POST \/bank\/sessions\/[^/]+\/clear$/.test(route))
      return [204, undefined]
    return [404, { error: "no such route" }]
  }

  const client = HttpClient.make((request, url) => {
    const body =
      request.body._tag === "Uint8Array"
        ? JSON.parse(new TextDecoder().decode(request.body.body))
        : undefined
    const seen: Request = {
      method: request.method,
      path: url.pathname,
      query: Object.fromEntries(url.searchParams),
      body,
      authorization: request.headers["authorization"],
    }
    if (!state.up) {
      state.refused++
      console.log(`  daemon  ${seen.method} ${seen.path} -> connection refused`)
      return Effect.fail(
        new HttpClientError.HttpClientError({
          reason: new HttpClientError.TransportError({
            request,
            description: "connection refused",
          }),
        }),
      )
    }
    state.requests.push(seen)
    const [status, json] = answer(seen)
    const query = Object.keys(seen.query).length
      ? `?${new URLSearchParams(seen.query)}`
      : ""
    console.log(
      `  daemon  ${seen.method} ${seen.path}${query} ${body === undefined ? "" : JSON.stringify(body)} -> ${status}`,
    )
    return Effect.succeed(
      HttpClientResponse.fromWeb(
        request,
        new Response(json === undefined ? null : JSON.stringify(json), {
          status,
        }),
      ),
    )
  })

  return {
    client,
    state,
    /** The requests since the last call, as "METHOD route". */
    take: (): Array<Request> => state.requests.splice(0),
  }
}
