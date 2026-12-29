import { createServer } from "node:http"
import { once } from "node:events"
import { Context, Effect, Layer, Redacted, Schema } from "effect"
import { FetchHttpClient } from "effect/http"
import { KeyValueStore } from "effect/persistence"
import { expect, test } from "vitest"
import * as Client from "../../src/cloud-connectors/Client.ts"
import * as Delivery from "../../src/cloud-connectors/Delivery.ts"
import { Notice } from "../../src/cloud-connectors/Notice.ts"
import { keyValueLayer } from "../../src/cloud-connectors/ShardStore.ts"

test.each(["machine", "client", "replacement"] as const)(
  "%s connector preserves opaque resume data across rebuilds and refuses stale writes",
  async (identity) => {
    let revision = 0
    let content: Schema.Json = []
    let race = false
    const owners: Array<unknown> = []
    const server = createServer(async (request, response) => {
      expect(request.headers.authorization).toBe("Bearer machine-fixture")
      expect(request.headers["x-chad-machine-id"]).toBe(
        identity === "machine" ? "connector" : undefined,
      )
      expect(request.headers["x-chad-client-id"]).toBe(
        identity === "machine" ? undefined : "hetzner-client",
      )
      const chunks = []
      for await (const chunk of request) chunks.push(Buffer.from(chunk))
      const input: unknown = JSON.parse(Buffer.concat(chunks).toString())
      if (request.url === "/api/connections/ingest") {
        const incoming = Schema.decodeUnknownSync(Client.Incoming)(input)
        response.writeHead(200, { "content-type": "application/json" })
        response.end(
          JSON.stringify({
            _tag: "Admitted",
            request: {
              sessionId: "session",
              requestKey: "message",
              turnId: "turn",
              createdAt: 1,
              payload: {
                _tag: "Message",
                source: "chat:discord",
                text: incoming.text,
                metadata: {
                  _tag: "ChatSource",
                  version: 1,
                  connection: incoming.connectionId,
                  platform: "discord",
                  threadId: incoming.threadId,
                  messageId: incoming.messageId,
                  actorId: incoming.actorId,
                  attachments: incoming.attachments ?? [],
                },
              },
            },
          }),
        )
        return
      }
      const body = Schema.decodeUnknownSync(
        Schema.Struct({
          owner: Schema.Struct({
            workspaceId: Schema.String,
            connectorId: Schema.String,
            ownershipGeneration: Schema.optionalKey(Schema.Number),
          }),
          connectionId: Schema.String,
          shardId: Schema.String,
          expectedRevision: Schema.optionalKey(Schema.Number),
          resume: Schema.optionalKey(
            Schema.TaggedStruct("Json", { content: Schema.Json }),
          ),
        }),
      )(input)
      owners.push(body.owner)
      expect(body.shardId).toBe("key-value-store")
      if (request.url?.endsWith("/update")) {
        if (race || body.expectedRevision !== revision) {
          response.writeHead(409, { "content-type": "application/json" })
          response.end(JSON.stringify({ error: "conflict" }))
          return
        }
        revision++
        content = body.resume?.content ?? null
      }
      response.writeHead(200, { "content-type": "application/json" })
      response.end(
        JSON.stringify(
          revision === 0
            ? null
            : {
                connectionId: "discord",
                shardId: "key-value-store",
                revision,
                resume: { _tag: "Json", content },
              },
        ),
      )
    })
    server.listen(0, "127.0.0.1")
    await once(server, "listening")
    try {
      const address = server.address()
      if (address === null || typeof address === "string")
        throw new Error("Missing server address")
      const config = {
        url: `http://127.0.0.1:${address.port}`,
        token: Redacted.make("machine-fixture"),
      }
      const clientLayer = Client.layer(
        identity === "machine"
          ? { ...config, machineId: "connector" }
          : {
              ...config,
              connectorId: "connector",
              clientId: "hetzner-client",
              ...(identity === "replacement" ? { ownershipGeneration: 3 } : {}),
            },
      ).pipe(Layer.provide(FetchHttpClient.layer))
      const storeLayer = keyValueLayer("workspace", "discord").pipe(
        Layer.provide(clientLayer),
      )
      const received = await Effect.runPromise(
        Effect.gen(function* () {
          const client = yield* Client.Client
          return yield* client.ingest({
            workspaceId: "workspace",
            connectionId: "discord",
            actorId: "owner",
            threadId: "thread",
            messageId: "message",
            text: "",
            attachments: ["image"],
          })
        }).pipe(Effect.provide(clientLayer)),
      )
      expect(received).toMatchObject({
        _tag: "Admitted",
        request: {
          payload: {
            metadata: { attachments: ["image"], messageId: "message" },
          },
        },
      })
      await Effect.runPromise(
        Effect.gen(function* () {
          const scope = yield* Effect.scope
          const store = Context.get(
            yield* Layer.buildWithScope(storeLayer, scope),
            KeyValueStore.KeyValueStore,
          )
          const opaque =
            '{"session":"opaque","unknown":[1,null,{"future":true}]}'
          yield* store.set("shard/0", opaque)
          yield* store.set("binary", new Uint8Array([0, 255, 128]))
          const restored = Context.get(
            yield* Layer.buildWithScope(Layer.fresh(storeLayer), scope),
            KeyValueStore.KeyValueStore,
          )
          expect(yield* restored.get("shard/0")).toBe(opaque)
          expect(yield* restored.getUint8Array("binary")).toEqual(
            new Uint8Array([0, 255, 128]),
          )
          race = true
          expect(
            (yield* Effect.result(restored.set("shard/0", "overwrite")))._tag,
          ).toBe("Failure")
          race = false
          expect(yield* restored.get("shard/0")).toBe(opaque)
          yield* restored.remove("binary")
          expect(yield* restored.keys).toEqual(["shard/0"])
        }).pipe(Effect.scoped),
      )
      expect(owners.length).toBeGreaterThan(0)
      for (const owner of owners)
        expect(owner).toEqual({
          workspaceId: "workspace",
          connectorId: "connector",
          ...(identity === "replacement" ? { ownershipGeneration: 3 } : {}),
        })
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((error) =>
          error === undefined ? resolve() : reject(error),
        ),
      )
    }
  },
)

test("connector delivery retries lost acknowledgements without repeating sends and retains uncertain sends across restart", async () => {
  const rows = ["desktop", "laptop"].map((machineId) =>
    Notice.make({
      scope: { _tag: "Machine", workspaceId: "workspace", machineId },
      key: "answer",
      text: machineId,
      target: {
        connectionId: "discord",
        threadId: "discord:thread",
        direct: true,
      },
      revision: 1,
      generation: 1,
      holds: true,
      recordedAt: 1,
      lastSentAt: null,
      attempts: 0,
      delivery: { _tag: "Pending" },
    }),
  )
  let loseAck = true
  const owners: Array<unknown> = []
  const server = createServer(async (request, response) => {
    expect(request.headers["x-chad-client-id"]).toBe("hetzner")
    expect(request.headers["x-chad-machine-id"]).toBeUndefined()
    const chunks = []
    for await (const chunk of request) chunks.push(Buffer.from(chunk))
    const input: unknown = JSON.parse(Buffer.concat(chunks).toString())
    owners.push(
      Schema.decodeUnknownSync(
        Schema.Struct({
          owner: Schema.Struct({
            workspaceId: Schema.String,
            connectorId: Schema.String,
            ownershipGeneration: Schema.optionalKey(Schema.Number),
          }),
        }),
      )(input).owner,
    )
    const send = (value: unknown) => {
      response.writeHead(200, { "content-type": "application/json" })
      response.end(JSON.stringify(value))
    }
    if (request.url === "/api/persistence/notices/deliveries") {
      const { phase } = Schema.decodeUnknownSync(
        Schema.Struct({ phase: Schema.Literals(["Pending", "Reserved"]) }),
      )(input)
      send({
        items: rows.filter((row) => row.delivery._tag === phase),
        next: null,
      })
      return
    }
    const body = Schema.decodeUnknownSync(
      Schema.Struct({
        scope: Notice.fields.scope,
        key: Schema.String,
        reservationId: Schema.String,
        result: Schema.optionalKey(Schema.Literals(["Delivered", "Unknown"])),
      }),
    )(input)
    const index = rows.findIndex(
      (row) =>
        JSON.stringify(row.scope) === JSON.stringify(body.scope) &&
        row.key === body.key,
    )
    const before = rows[index]
    if (before === undefined) throw new Error("Missing fixture notice")
    const dispatch = {
      reservationId: body.reservationId,
      target: before.target,
      text: before.text,
    }
    if (request.url === "/api/persistence/notices/reserve") {
      const notice = {
        ...before,
        revision: before.revision + 1,
        attempts: 1,
        delivery: { _tag: "Reserved", ...dispatch },
      } satisfies typeof Notice.Type
      rows[index] = notice
      send({ _tag: "Granted", notice, dispatch })
      return
    }
    expect(request.url).toBe("/api/persistence/notices/acknowledge")
    if (before.text === "desktop" && loseAck) {
      loseAck = false
      response.writeHead(503)
      response.end()
      return
    }
    if (body.result === undefined) throw new Error("Missing fixture result")
    const notice = {
      ...before,
      revision: before.revision + 1,
      delivery: {
        _tag: "Observed",
        ...dispatch,
        result: body.result,
        evidence: null,
      },
    } satisfies typeof Notice.Type
    rows[index] = notice
    send(notice)
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  try {
    const address = server.address()
    if (address === null || typeof address === "string")
      throw new Error("Missing server address")
    const sent: Array<string> = []
    let whilePosting: Effect.Effect<void, Client.ConnectorError> = Effect.void
    const options = {
      config: {
        url: `http://127.0.0.1:${address.port}`,
        clientId: "hetzner",
        connectorId: "connector",
        ownershipGeneration: 3,
        token: Redacted.make("connector-fixture"),
      },
      workspaceId: "workspace",
      connections: ["discord"],
      post: Effect.fnUntraced(function* (
        _destination: unknown,
        _direct: boolean,
        text: string,
      ) {
        sent.push(text)
        yield* whilePosting
        if (text === "laptop")
          return yield* Effect.fail("provider outcome uncertain")
      }),
    }
    await Effect.runPromise(
      Effect.gen(function* () {
        const delivery = yield* Delivery.make(options)
        const contender = yield* Delivery.make(options)
        whilePosting = Effect.gen(function* () {
          whilePosting = Effect.void
          yield* contender.flush()
          expect(rows[0]?.delivery._tag).toBe("Reserved")
        })
        expect((yield* Effect.result(delivery.flush()))._tag).toBe("Failure")
        whilePosting = Effect.void
        expect(sent).toEqual(["desktop", "laptop"])
        // The original process can still persist its known successful result without sending twice.
        yield* delivery.flush()
        // Simulate a stopped process whose provider result was never saved.
        const previous = rows[0]
        if (previous === undefined)
          return yield* Effect.die("Missing delivered fixture")
        rows.push({
          ...previous,
          scope: {
            _tag: "Machine",
            workspaceId: "workspace",
            machineId: "interrupted",
          },
          text: "interrupted",
          attempts: 1,
          delivery: {
            _tag: "Reserved",
            reservationId: "previous-process",
            target: previous.target,
            text: "interrupted",
          },
        })
        const restarted = yield* Delivery.make(options)
        yield* restarted.flush()
        expect(sent).toEqual(["desktop", "laptop"])
        expect(rows.map((row) => row.delivery)).toMatchObject([
          { _tag: "Observed", result: "Delivered" },
          { _tag: "Observed", result: "Unknown" },
          {
            _tag: "Reserved",
            reservationId: "previous-process",
          },
        ])
      }).pipe(Effect.provide(FetchHttpClient.layer)),
    )
    expect(owners.length).toBeGreaterThan(0)
    for (const owner of owners)
      expect(owner).toEqual({
        workspaceId: "workspace",
        connectorId: "connector",
        ownershipGeneration: 3,
      })
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) =>
        error === undefined ? resolve() : reject(error),
      ),
    )
  }
})
