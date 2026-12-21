import { Context, Effect, Layer, Redacted, Schema, Stream } from "effect"
import {
  FetchHttpClient,
  HttpClient,
  HttpClientRequest,
  HttpClientResponse,
} from "effect/http"
import { GitHubUnavailable } from "./Model.ts"

export class GitHubTransport extends Context.Service<
  GitHubTransport,
  {
    readonly partition: string
    readonly request: (
      path: string,
      body?: unknown,
    ) => Effect.Effect<unknown, GitHubUnavailable>
  }
>()("chad/github/Transport") {
  static layer = (token: Redacted.Redacted<string> | undefined) =>
    Layer.effect(
      this,
      Effect.gen(function* () {
        const client = yield* HttpClient.HttpClient
        const digest = yield* Effect.promise(() =>
          crypto.subtle.digest(
            "SHA-256",
            new TextEncoder().encode(
              token === undefined ? "" : Redacted.value(token),
            ),
          ),
        )
        const partition = Array.from(new Uint8Array(digest), (byte) =>
          byte.toString(16).padStart(2, "0"),
        ).join("")
        return GitHubTransport.of({
          partition,
          request: Effect.fn("GitHub.request")(function* (path, body) {
            if (token === undefined || Redacted.value(token).length === 0) {
              return yield* new GitHubUnavailable({ reason: "not_configured" })
            }
            let request = HttpClientRequest.get(`https://api.github.com${path}`)
            if (body !== undefined) {
              request = yield* HttpClientRequest.bodyJson(
                HttpClientRequest.post("https://api.github.com/graphql"),
                body,
              ).pipe(
                Effect.mapError(
                  () => new GitHubUnavailable({ reason: "invalid_input" }),
                ),
              )
            }
            request = HttpClientRequest.setHeaders(request, {
              authorization: `Bearer ${Redacted.value(token)}`,
              accept: "application/vnd.github+json",
              "x-github-api-version": "2022-11-28",
              "user-agent": "chad-pull-requests",
            })
            return yield* client.execute(request).pipe(
              Effect.flatMap(
                HttpClientResponse.matchStatus({
                  "2xx": (response) => {
                    let bytes = 0
                    return response.stream.pipe(
                      Stream.mapEffect((chunk) => {
                        bytes += chunk.byteLength
                        return bytes <= 4 * 1024 * 1024
                          ? Effect.succeed(chunk)
                          : Effect.fail(
                              new GitHubUnavailable({ reason: "too_large" }),
                            )
                      }),
                      Stream.decodeText(),
                      Stream.mkString,
                      Effect.flatMap((text) =>
                        Schema.decodeUnknownEffect(
                          Schema.fromJsonString(Schema.Unknown),
                        )(text).pipe(
                          Effect.mapError(
                            () =>
                              new GitHubUnavailable({
                                reason: "invalid_response",
                              }),
                          ),
                        ),
                      ),
                    )
                  },
                  401: () =>
                    Effect.fail(
                      new GitHubUnavailable({ reason: "unauthorized" }),
                    ),
                  403: (response) =>
                    Effect.fail(
                      new GitHubUnavailable({
                        reason:
                          response.headers["x-ratelimit-remaining"] === "0"
                            ? "rate_limited"
                            : "forbidden",
                      }),
                    ),
                  404: () =>
                    Effect.fail(new GitHubUnavailable({ reason: "not_found" })),
                  429: () =>
                    Effect.fail(
                      new GitHubUnavailable({ reason: "rate_limited" }),
                    ),
                  orElse: () =>
                    Effect.fail(
                      new GitHubUnavailable({ reason: "upstream_error" }),
                    ),
                }),
              ),
              Effect.timeout("15 seconds"),
              Effect.provideService(FetchHttpClient.RequestInit, {
                redirect: "manual",
              }),
              Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
              Effect.mapError((error) =>
                error instanceof GitHubUnavailable
                  ? error
                  : new GitHubUnavailable({ reason: "unavailable" }),
              ),
            )
          }),
        })
      }),
    )
}
