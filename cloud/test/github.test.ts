import { Deferred, Effect, Fiber, Layer, Redacted, Schema } from "effect"
import { FetchHttpClient, HttpClient, HttpClientResponse } from "effect/http"
import { expect, it } from "vitest"
import {
  AccessTokens,
  Authentication,
  AuthenticationError,
  MachineCredentials,
} from "../src/auth/Authentication.ts"
import { CredentialCryptoLive } from "../src/auth/Crypto.ts"
import { PullRequests } from "../src/github/GitHub.ts"
import { makePullRequestHandler } from "../src/github/Http.ts"
import { GitHubTransport } from "../src/github/Transport.ts"
import { GitHubReadCache } from "../src/github/ReadCache.ts"
import {
  CacheUnavailable,
  GitHubCacheStore,
} from "../src/github/ReadCacheStore.ts"
import { GitHubUnavailable } from "../src/github/Model.ts"
import { TestClock } from "effect/testing"

const owner = "github-test-owner-credential-".repeat(2)
const viewer = {
  data: {
    viewer: {
      login: "owner",
      organizations: {
        nodes: [{ login: "team" }],
        pageInfo: { hasNextPage: false },
      },
    },
  },
}
const pr = {
  repository: { nameWithOwner: "team/app" },
  number: 12,
  title: "A real-shaped change",
  isDraft: true,
  updatedAt: "2026-12-21T12:00:00Z",
  author: { login: "dependabot" },
  reviewDecision: null,
  additions: 4,
  deletions: 2,
  changedFiles: 101,
  headRefOid: "a".repeat(40),
  baseRefOid: "b".repeat(40),
  commits: { nodes: [{ commit: { statusCheckRollup: { state: "PENDING" } } }] },
}
const search = (next: string | null) => ({
  data: {
    search: {
      issueCount: 31,
      nodes: [pr],
      pageInfo: { hasNextPage: next !== null, endCursor: next },
    },
  },
})
const baseInput = {
  scope: "all",
  after: null,
  repository: null,
  search: "",
} satisfies Parameters<PullRequests["Service"]["list"]>[0]
const pullRequests = PullRequests.layer.pipe(
  Layer.provide(
    GitHubReadCache.layer.pipe(Layer.provide(GitHubCacheStore.memory)),
  ),
)
const mockTransport = (
  responses: Array<unknown>,
  seen: Array<{ path: string; body: unknown }>,
) =>
  Layer.succeed(GitHubTransport, {
    partition: "github-test",
    request: (path, body) =>
      Effect.sync(() => {
        seen.push({ path, body })
        expect(responses.length).toBeGreaterThan(0)
        return responses.shift()
      }),
  })

it("lists bots and involvement with bounded page reads, and binds cursors to account and filters", async () => {
  const seen: Array<{ path: string; body: unknown }> = []
  const layer = pullRequests.pipe(
    Layer.provide(
      mockTransport([viewer, search("cursor-2"), search(null)], seen),
    ),
  )
  await Effect.runPromise(
    Effect.gen(function* () {
      const service = yield* PullRequests
      const first = yield* service.list(baseInput)
      expect(first.requests[0]).toMatchObject({
        author: "dependabot",
        draft: true,
        checks: "PENDING",
        review: null,
        repository: "team/app",
        url: "https://github.com/team/app/pull/12",
      })
      expect(first.owners).toEqual(["owner", "team"])
      expect(first.total).toBe(31)
      expect(first.next).not.toBeNull()
      expect(seen).toHaveLength(2)
      const query = Schema.decodeUnknownSync(
        Schema.Struct({
          query: Schema.String,
          variables: Schema.Struct({ query: Schema.String }),
        }),
      )(seen[1]?.body)
      expect(query.query).toContain("type: ISSUE_ADVANCED")
      expect(query.variables.query).toContain(
        "(user:owner OR org:team OR involves:owner OR review-requested:owner)",
      )
      expect(yield* service.list(baseInput)).toEqual(first)
      expect(seen).toHaveLength(2)
      const next = yield* service.list({ ...baseInput, after: first.next })
      expect(next.next).toBeNull()
      expect(seen).toHaveLength(3)
      const error = yield* service
        .list({
          ...baseInput,
          scope: "owned",
          after: first.next,
        })
        .pipe(Effect.flip)
      expect(error.reason).toBe("invalid_input")
      expect(seen).toHaveLength(3)
    }).pipe(Effect.provide(layer)),
  )
})

it("reuses only successful private reads across handlers, expires them, and bypasses both caches on refresh", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const cache = yield* GitHubReadCache.make.pipe(
        Effect.provide(GitHubCacheStore.memory),
      )
      let calls = 0
      let unavailable = false
      let blocked = false
      const entered = yield* Deferred.make<void>()
      const transport = (partition: string) =>
        Layer.succeed(GitHubTransport, {
          partition,
          request: (_path, body) =>
            Effect.gen(function* () {
              calls++
              if (blocked) {
                yield* Deferred.succeed(entered, undefined)
                return yield* Effect.never
              }
              if (unavailable)
                return yield* new GitHubUnavailable({ reason: "unavailable" })
              const request = yield* Schema.decodeUnknownEffect(
                Schema.Struct({ query: Schema.String }),
              )(body).pipe(Effect.orDie)
              if (request.query.includes("query Viewer")) return viewer
              return search(null)
            }),
        })
      const read = (
        refresh = false,
        partition = "first",
        authorized = true,
        cacheLayer: Layer.Layer<GitHubReadCache> = Layer.succeed(
          GitHubReadCache,
          cache,
        ),
      ) =>
        Effect.gen(function* () {
          const handle = yield* makePullRequestHandler
          const headers = new Headers()
          if (authorized) headers.set("authorization", `Bearer ${owner}`)
          if (refresh) headers.set("cache-control", "no-cache")
          const response = yield* handle(
            new Request("https://private.example/api/pull-requests", {
              headers,
            }),
          )
          if (response === undefined)
            return yield* Effect.die("Missing PR handler")
          return response
        }).pipe(
          Effect.provide(
            Layer.merge(
              authentication,
              PullRequests.layer.pipe(
                Layer.provide(cacheLayer),
                Layer.provide(transport(partition)),
              ),
            ),
          ),
        )
      expect((yield* read()).status).toBe(200)
      expect(calls).toBe(2)
      expect((yield* read()).status).toBe(200)
      expect(calls).toBe(2)
      expect((yield* read(false, "first", false)).status).toBe(401)
      expect(calls).toBe(2)
      yield* TestClock.adjust("31 seconds")
      expect((yield* read()).status).toBe(200)
      expect(calls).toBe(3)
      yield* TestClock.adjust("5 minutes")
      expect((yield* read()).status).toBe(200)
      expect(calls).toBe(5)
      expect((yield* read(true)).status).toBe(200)
      expect(calls).toBe(7)
      expect((yield* read()).status).toBe(200)
      expect(calls).toBe(7)
      expect((yield* read(false, "second")).status).toBe(200)
      expect(calls).toBe(9)
      unavailable = true
      expect((yield* read(true)).status).toBe(502)
      expect(calls).toBe(10)
      unavailable = false
      expect((yield* read()).status).toBe(200)
      expect(calls).toBe(12)
      blocked = true
      const interrupted = yield* Effect.forkChild(read(true))
      yield* Deferred.await(entered)
      yield* Fiber.interrupt(interrupted)
      blocked = false
      expect((yield* read()).status).toBe(200)
      expect(calls).toBe(15)
      const native = GitHubReadCache.layer.pipe(
        Layer.provide(
          GitHubCacheStore.cloudflare(
            caches,
            "https://private-cache-test.example",
          ),
        ),
      )
      const partition = crypto.randomUUID()
      expect((yield* read(false, partition, true, native)).status).toBe(200)
      expect(calls).toBe(17)
      expect((yield* read(false, partition, true, native)).status).toBe(200)
      expect(calls).toBe(17)
      expect((yield* read(true, partition, true, native)).status).toBe(200)
      expect(calls).toBe(19)
      const down = GitHubReadCache.layer.pipe(
        Layer.provide(
          Layer.succeed(GitHubCacheStore, {
            get: () => Effect.fail(new CacheUnavailable()),
            set: () => Effect.fail(new CacheUnavailable()),
            remove: () => Effect.fail(new CacheUnavailable()),
          }),
        ),
      )
      expect((yield* read(false, partition, true, down)).status).toBe(200)
      expect(calls).toBe(21)
      const opened = yield* Deferred.make<void>()
      const stalled: Pick<CacheStorage, "open"> = {
        open: () => {
          Deferred.doneUnsafe(opened, Effect.void)
          return new Promise<Cache>(() => {})
        },
      }
      const deadline = GitHubReadCache.layer.pipe(
        Layer.provide(
          GitHubCacheStore.cloudflare(
            stalled,
            "https://private-cache-test.example",
          ),
        ),
      )
      const waiting = yield* Effect.forkChild(
        read(false, partition, true, deadline),
      )
      yield* Deferred.await(opened)
      yield* TestClock.adjust("1 second")
      expect((yield* Fiber.join(waiting)).status).toBe(200)
      expect(calls).toBe(23)
    }).pipe(Effect.provide(TestClock.layer())),
  )
})

it("pages file patches without inventing binary contents and refuses a changed comparison", async () => {
  const detail = { data: { repository: { pullRequest: pr } } }
  const seen: Array<{ path: string; body: unknown }> = []
  const responses: Array<unknown> = [
    detail,
    [
      {
        filename: "src/new.ts",
        previous_filename: "src/old.ts",
        status: "renamed",
        additions: 1,
        deletions: 1,
        patch: "@@ -1 +1 @@\n-old\n+new",
      },
      { filename: "image.png", status: "modified", additions: 0, deletions: 0 },
      ...Array.from({ length: 98 }, (_, index) => ({
        filename: `files/${index}.ts`,
        status: "modified",
        additions: 0,
        deletions: 0,
      })),
    ],
    detail,
    detail,
    [],
    {
      data: {
        repository: { pullRequest: { ...pr, baseRefOid: "c".repeat(40) } },
      },
    },
  ]
  await Effect.runPromise(
    Effect.gen(function* () {
      const service = yield* PullRequests
      const input = {
        repository: "team/app",
        number: 12,
        page: 1,
        head: pr.headRefOid,
        base: pr.baseRefOid,
      }
      const result = yield* service.detail(input)
      expect(result.files[0]?.previousPath).toBe("src/old.ts")
      expect(result.files[1]?.patch).toBeNull()
      expect(result.nextPage).toBe(2)
      expect(seen).toHaveLength(3)
      expect(seen[1]?.path).toBe(
        "/repos/team/app/pulls/12/files?per_page=100&page=1",
      )
      const error = yield* service
        .detail({ ...input, page: 2 })
        .pipe(Effect.flip)
      expect(error.reason).toBe("changed")
    }).pipe(
      Effect.provide(
        pullRequests.pipe(Layer.provide(mockTransport(responses, seen))),
      ),
    ),
  )
})

const authentication = Authentication.layer({
  ownerToken: Redacted.make(owner),
}).pipe(
  Layer.provide(
    Layer.mergeAll(
      CredentialCryptoLive,
      Layer.succeed(MachineCredentials, {
        find: () => Effect.succeed(undefined),
      }),
      Layer.succeed(AccessTokens, {
        verify: () =>
          Effect.fail(new AuthenticationError({ reason: "unauthenticated" })),
      }),
    ),
  ),
)
it("authenticates before GitHub access and preserves safe configuration, rate and decoding failures", async () => {
  const seen: Array<{ path: string; body: unknown }> = []
  const layer = Layer.merge(
    authentication,
    pullRequests.pipe(Layer.provide(mockTransport([], seen))),
  )
  await Effect.runPromise(
    Effect.gen(function* () {
      const handle = yield* makePullRequestHandler
      const anonymous = yield* handle(
        new Request("https://private.example/api/pull-requests"),
      )
      expect(anonymous?.status).toBe(401)
      const denied = yield* handle(
        new Request("https://private.example/api/pull-requests", {
          headers: {
            authorization: "Bearer invalid",
            "x-chad-machine-id": "machine",
          },
        }),
      )
      expect(denied?.status).toBe(401)
      const malformed = yield* handle(
        new Request(
          "https://private.example/api/pull-requests?scope=all&scope=owned",
          {
            headers: { authorization: `Bearer ${owner}` },
          },
        ),
      )
      expect(malformed?.status).toBe(400)
      const wrongMethod = yield* handle(
        new Request("https://private.example/api/pull-requests", {
          method: "POST",
          headers: { authorization: `Bearer ${owner}` },
        }),
      )
      expect(wrongMethod?.status).toBe(405)
      expect(seen).toHaveLength(0)
    }).pipe(Effect.provide(layer)),
  )

  await Effect.runPromise(
    Effect.gen(function* () {
      const handle = yield* makePullRequestHandler
      const response = yield* handle(
        new Request("https://private.example/api/pull-requests", {
          headers: { authorization: `Bearer ${owner}` },
        }),
      )
      if (response === undefined)
        return yield* Effect.die("PR route was not handled")
      expect(response?.status).toBe(503)
      expect(yield* Effect.promise(() => response.json())).toEqual({
        error: { reason: "not_configured" },
      })
      expect(response?.headers.get("cache-control")).toBe("private, no-store")
    }).pipe(
      Effect.provide(
        Layer.merge(
          authentication,
          pullRequests.pipe(
            Layer.provide(GitHubTransport.layer(undefined)),
            Layer.provide(
              Layer.succeed(
                HttpClient.HttpClient,
                HttpClient.make(() =>
                  Effect.die(
                    "Unconfigured GitHub must not make an HTTP request",
                  ),
                ),
              ),
            ),
          ),
        ),
      ),
    ),
  )

  for (const [response, reason] of [
    [new Response("private-upstream-body", { status: 429 }), "rate_limited"],
    [Response.json({ unexpected: true }, { status: 401 }), "unauthorized"],
    [new Response("not-json"), "invalid_response"],
    [new Response(null, { status: 500 }), "upstream_error"],
  ] satisfies Array<[Response, string]>) {
    const http = Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make((request) => {
        expect(request.headers.authorization).toBe("Bearer fixture-only")
        return Effect.succeed(HttpClientResponse.fromWeb(request, response))
      }),
    )
    const error = await Effect.runPromise(
      GitHubTransport.use((transport) =>
        transport.request("/graphql", {}).pipe(Effect.flip),
      ).pipe(
        Effect.provide(
          GitHubTransport.layer(Redacted.make("fixture-only")).pipe(
            Layer.provide(http),
          ),
        ),
      ),
    )
    expect(error.reason).toBe(reason)
    expect(JSON.stringify(error)).not.toMatch(
      /fixture-only|private-upstream-body/,
    )
  }

  const value = await Effect.runPromise(
    GitHubTransport.use((transport) => transport.request("/graphql", {})).pipe(
      Effect.provide(
        GitHubTransport.layer(Redacted.make("fixture-only")).pipe(
          Layer.provide(FetchHttpClient.layer),
        ),
      ),
      Effect.provideService(FetchHttpClient.Fetch, (input, init) => {
        const request = new Request(input, init)
        expect(request.redirect).toBe("manual")
        return Promise.resolve(Response.json({ read: true }))
      }),
    ),
  )
  expect(value).toEqual({ read: true })
})
