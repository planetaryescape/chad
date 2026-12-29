// JavaScriptCore on the phone has no URL class, and Yielded Sync checks each
// source's path with `new URL(path, base)` when its contract loads. This covers
// absolute http(s) URLs and absolute paths against such a base, which is all the
// app's code reaches; anything else throws, as an invalid URL would.
const pattern = /^(https?:)\/\/([^/?#]+)([^?#]*)(\?[^#]*)?(#.*)?$/i

class MinimalURL {
  readonly protocol: string
  readonly host: string
  readonly pathname: string
  readonly search: string
  readonly hash: string

  constructor(input: string, base?: string) {
    const resolved =
      base !== undefined && input.startsWith("/") && !input.startsWith("//")
        ? `${new MinimalURL(base).origin}${input}`
        : input
    const match = pattern.exec(resolved)
    if (match === null) throw new TypeError(`Invalid URL: ${input}`)
    this.protocol = match[1]!.toLowerCase()
    this.host = match[2]!.toLowerCase()
    this.pathname = match[3] || "/"
    this.search = match[4] === "?" ? "" : (match[4] ?? "")
    this.hash = match[5] === "#" ? "" : (match[5] ?? "")
  }

  get origin() {
    return `${this.protocol}//${this.host}`
  }

  get href() {
    return `${this.origin}${this.pathname}${this.search}${this.hash}`
  }

  toString() {
    return this.href
  }
}

if (typeof globalThis.URL === "undefined")
  Reflect.set(globalThis, "URL", MinimalURL)

export {}
