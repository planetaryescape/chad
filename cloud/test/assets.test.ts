import { Effect, Layer, Redacted } from "effect"
import { expect, it } from "vitest"
import { AccessTokensLive } from "../src/auth/Access.ts"
import {
  Authentication,
  MachineCredentials,
} from "../src/auth/Authentication.ts"
import { CredentialCryptoLive } from "../src/auth/Crypto.ts"
import { serveAssets } from "../src/http/Assets.ts"

const token = "asset-fixture-owner-token-".repeat(2)
const authentication = Authentication.layer({
  ownerToken: Redacted.make(token),
}).pipe(
  Layer.provide(
    Layer.mergeAll(
      CredentialCryptoLive,
      AccessTokensLive(undefined),
      Layer.succeed(MachineCredentials, {
        find: () => Effect.succeed(undefined),
      }),
    ),
  ),
)

it("protects dashboard assets and strips credentials before the asset binding hop", async () => {
  let reads = 0
  const assets = {
    fetch: async (request: Request) => {
      reads += 1
      expect(new URL(request.url).pathname).toBe("/index.html")
      expect(request.headers.get("authorization")).toBeNull()
      expect(request.headers.get("cookie")).toBeNull()
      return new Response("<html></html>", {
        headers: { "content-type": "text/html" },
      })
    },
  }
  await Effect.runPromise(
    Effect.gen(function* () {
      const missing = yield* Effect.flip(
        serveAssets(new Request("https://chad.example/"), assets),
      )
      expect(missing.reason).toBe("unauthenticated")
      expect(reads).toBe(0)
      const response = yield* serveAssets(
        new Request("https://chad.example/", {
          headers: {
            authorization: `Bearer ${token}`,
            cookie: "fixture=private",
          },
        }),
        assets,
      )
      expect(response?.status).toBe(200)
      expect(response?.headers.get("cache-control")).toBe("private, no-store")
      expect(response?.headers.get("content-security-policy")).toContain(
        "frame-ancestors 'none'",
      )
      expect(reads).toBe(1)
      for (const path of [
        "/notes",
        "/workers",
        "/pull-requests",
        "/pull-requests/team/app/12",
      ]) {
        const denied = yield* Effect.flip(
          serveAssets(new Request(`https://chad.example${path}`), assets),
        )
        expect(denied.reason).toBe("unauthenticated")
        const page = yield* serveAssets(
          new Request(`https://chad.example${path}?file=README.md`, {
            headers: { authorization: `Bearer ${token}` },
          }),
          assets,
        )
        expect(page?.status).toBe(200)
      }
      expect(reads).toBe(5)
      expect(
        yield* serveAssets(
          new Request("https://chad.example/api/machines"),
          assets,
        ),
      ).toBeUndefined()
      expect(reads).toBe(5)
    }).pipe(Effect.provide(authentication)),
  )
})
