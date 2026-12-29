import { createServer } from "node:http"
import { once } from "node:events"
import { Context, Effect, Layer, Redacted, Schema } from "effect"
import { FetchHttpClient } from "effect/http"
import { KeyValueStore } from "effect/persistence"
import { expect, test } from "vitest"
import * as Client from "../../src/cloud-connectors/Client.ts"
import { keyValueLayer } from "../../src/cloud-connectors/ShardStore.ts"

test.each(["machine", "client"] as const)(
  "%s connector preserves opaque resume data across rebuilds and refuses stale writes",
  async (identity) => {
    let revision = 0
    let content: Schema.Json = []
    let race = false
    const server = createServer(async (request, response) => {
      expect(request.headers.authorization).toBe("Bearer machine-fixture")
      expect(request.headers["x-chad-machine-id"]).toBe(
        identity === "machine" ? "connector" : undefined,
      )
      expect(request.headers["x-chad-client-id"]).toBe(
        identity === "client" ? "hetzner-client" : undefined,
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
          }),
          connectionId: Schema.String,
          shardId: Schema.String,
          expectedRevision: Schema.optionalKey(Schema.Number),
          resume: Schema.optionalKey(
            Schema.TaggedStruct("Json", { content: Schema.Json }),
          ),
        }),
      )(input)
      expect(body.owner).toEqual({
        workspaceId: "workspace",
        connectorId: "connector",
      })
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
          : { ...config, connectorId: "connector", clientId: "hetzner-client" },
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
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((error) =>
          error === undefined ? resolve() : reject(error),
        ),
      )
    }
  },
)
