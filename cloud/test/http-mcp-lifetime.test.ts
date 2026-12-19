import { env } from "cloudflare:workers"
import { Deferred, Effect, Layer, Option, Redacted } from "effect"
import { McpServer } from "effect/ai"
import { HttpEffect, HttpServerResponse } from "effect/http"
import { expect, it } from "vitest"
import {
  AccessTokens,
  Authentication,
  AuthenticationError,
  MachineCredentials,
} from "../src/auth/Authentication.ts"
import { CredentialCryptoLive } from "../src/auth/Crypto.ts"
import { layerD1 } from "../src/execution/D1.ts"
import { executionRuntimeLive } from "../src/execution/Runtime.ts"
import * as Mcp from "../src/http/Mcp.ts"
import { D1Binding } from "../src/storage/D1.ts"
import * as Workspace from "../src/workspace/Live.ts"
import { TodoError, Todos } from "../src/workspace/Todos.ts"

const token = "mcp-lifetime-fixture-".repeat(4)
const request = () =>
  new Request("https://cloud.example.com/mcp", {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2026-07-28",
      "mcp-method": "tools/call",
      "mcp-name": "todosList",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "todosList",
        arguments: { limit: 10 },
        _meta: {
          progressToken: "lifetime",
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  })

it.each(["complete", "cancel", "failure"])(
  "keeps request-scoped MCP progress alive until body %s and releases resources",
  async (mode) => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const release = yield* Deferred.make<void>()
        const callClosed = yield* Deferred.make<void>()
        const serviceClosed = yield* Deferred.make<void>()
        const requestClosed = yield* Deferred.make<void>()
        const database = Layer.succeed(D1Binding, env.DB)
        const workspace = Workspace.layer.pipe(Layer.provide(database))
        const streamingTodos = Layer.effect(
          Todos,
          Effect.gen(function* () {
            const original = yield* Todos
            return yield* Effect.acquireRelease(
              Effect.succeed(
                Todos.of({
                  ...original,
                  list: Effect.fnUntraced(
                    function* (input) {
                      const server = yield* Effect.serviceOption(
                        McpServer.McpServer,
                      )
                      if (Option.isNone(server)) {
                        return yield* new TodoError({ reason: "storage" })
                      }
                      yield* server.value.notifications[
                        "notifications/progress"
                      ]({
                        progressToken: "lifetime",
                        progress: 1,
                        total: 2,
                      }).pipe(
                        Effect.mapError(
                          () => new TodoError({ reason: "storage" }),
                        ),
                      )
                      yield* Deferred.await(release)
                      if (mode === "failure") {
                        return yield* new TodoError({ reason: "storage" })
                      }
                      return yield* original.list(input)
                    },
                    Effect.ensuring(Deferred.succeed(callClosed, undefined)),
                  ),
                }),
              ),
              () => Deferred.succeed(serviceClosed, undefined),
            )
          }),
        ).pipe(Layer.provide(workspace))
        const authentication = Authentication.layer({
          ownerToken: Redacted.make(token),
        }).pipe(
          Layer.provide(
            Layer.mergeAll(
              CredentialCryptoLive,
              Layer.succeed(MachineCredentials, {
                find: () => Effect.succeed(undefined),
              }),
              Layer.succeed(AccessTokens, {
                verify: () =>
                  Effect.fail(
                    new AuthenticationError({ reason: "unauthenticated" }),
                  ),
              }),
            ),
          ),
        )
        const services = Layer.mergeAll(
          authentication,
          workspace,
          layerD1.pipe(
            Layer.provide(Layer.merge(database, executionRuntimeLive)),
          ),
          streamingTodos,
        )
        const input = request()
        const host = HttpEffect.toWebHandler(
          Effect.gen(function* () {
            yield* Effect.addFinalizer(() =>
              Deferred.succeed(requestClosed, undefined),
            )
            const context = yield* Layer.build(services)
            const response = yield* Mcp.handle(input, {
              allowedOrigins: [],
            }).pipe(Effect.provideContext(context))
            return HttpServerResponse.fromWeb(response)
          }),
        )
        const response = yield* Effect.promise(() => host(input))
        expect(response.status).toBe(200)
        expect(response.headers.get("content-type")).toContain(
          "text/event-stream",
        )
        const reader = response.body?.getReader()
        if (reader === undefined) throw new Error("Missing MCP response body")
        const first = yield* Effect.promise(() => reader.read())
        expect(first.done).toBe(false)
        expect(new TextDecoder().decode(first.value)).toContain(
          "notifications/progress",
        )
        expect(yield* Deferred.isDone(callClosed)).toBe(false)
        expect(yield* Deferred.isDone(serviceClosed)).toBe(false)
        expect(yield* Deferred.isDone(requestClosed)).toBe(false)
        if (mode === "cancel") {
          yield* Effect.promise(() => reader.cancel())
        } else {
          yield* Deferred.succeed(release, undefined)
          const remainder = yield* Effect.promise(async () => {
            const decoder = new TextDecoder()
            let text = ""
            while (true) {
              const chunk = await reader.read()
              if (chunk.done) return text
              text += decoder.decode(chunk.value)
              if (text.length > 64 * 1024)
                throw new Error("Unexpectedly large MCP test response")
            }
          })
          if (mode === "failure") expect(remainder).toContain('"isError":true')
          else expect(remainder).toContain('"tasks":[]')
        }
        yield* Deferred.await(callClosed)
        yield* Deferred.await(serviceClosed)
        yield* Deferred.await(requestClosed)
      }),
    )
  },
)
