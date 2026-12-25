import { ByteSize, Effect, FileSystem, Path } from "effect"
import { HttpServerResponse } from "effect/http"

const limit = 2 * 1024 * 1024
const headers = {
  "cache-control": "private, no-store",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "content-security-policy":
    "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; font-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
}
const empty = (status: number) => HttpServerResponse.empty({ status, headers })

const pagePath =
  /^\/(?:notes|catalog|activity|host|sentry|memory|pull-requests(?:\/[a-zA-Z0-9_-]+\/(?!\.{1,2}\/)[a-zA-Z0-9_.-]+\/[1-9][0-9]{0,9})?)$/

export const isDashboardPath = (pathname: string) =>
  pathname === "/" ||
  pathname === "/index.html" ||
  pathname.startsWith("/assets/") ||
  pagePath.test(pathname)

export const make = Effect.fnUntraced(function* (
  directory: string | undefined,
) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  if (directory === undefined) {
    return (_pathname: string) => Effect.succeed(empty(404))
  }
  if (!path.isAbsolute(directory)) {
    return yield* Effect.fail("invalid_directory")
  }
  const root = yield* fs.realPath(directory)
  if ((yield* fs.stat(root)).type !== "Directory") {
    return yield* Effect.fail("invalid_directory")
  }
  return Effect.fnUntraced(
    function* (pathname: string) {
      let name: string
      let contentType: string
      if (
        pathname === "/" ||
        pathname === "/index.html" ||
        pagePath.test(pathname)
      ) {
        name = "index.html"
        contentType = "text/html; charset=utf-8"
      } else if (
        /^\/assets\/[a-zA-Z0-9][a-zA-Z0-9._-]{0,200}\.(?:js|css|woff2)$/.test(
          pathname,
        )
      ) {
        name = pathname.slice(1)
        contentType = pathname.endsWith(".js")
          ? "text/javascript; charset=utf-8"
          : pathname.endsWith(".woff2")
            ? "font/woff2"
            : "text/css; charset=utf-8"
      } else {
        return empty(404)
      }
      const resolved = yield* fs.realPath(path.join(root, name))
      const relative = path.relative(root, resolved)
      if (
        relative === "" ||
        relative === ".." ||
        relative.startsWith(`..${path.sep}`) ||
        path.isAbsolute(relative)
      ) {
        return empty(404)
      }
      const entry = yield* fs.stat(resolved)
      if (entry.type !== "File") return empty(404)
      if (ByteSize.toBigInt(entry.size) > BigInt(limit)) return empty(413)
      return yield* Effect.scoped(
        Effect.gen(function* () {
          const file = yield* fs.open(resolved, { flag: "r", noFollow: true })
          const stat = yield* file.stat
          if (stat.type !== "File") return empty(404)
          if (ByteSize.toBigInt(stat.size) > BigInt(limit)) return empty(413)
          const buffer = new Uint8Array(limit + 1)
          let size = 0
          while (size <= limit) {
            const read = yield* file.read(buffer.subarray(size))
            if (read === 0) break
            size += read
          }
          if (size > limit) return empty(413)
          return HttpServerResponse.uint8Array(buffer.subarray(0, size), {
            contentType,
            headers,
          })
        }),
      )
    },
    Effect.timeout("5 seconds"),
    Effect.catchTags({
      PlatformError: () => Effect.succeed(empty(404)),
      TimeoutError: () => Effect.succeed(empty(503)),
    }),
  )
})
