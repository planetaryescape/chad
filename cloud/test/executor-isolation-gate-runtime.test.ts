import { spawnSync } from "node:child_process"
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { createServer, request as httpRequest } from "node:http"
import { request as httpsRequest } from "node:https"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, it } from "vitest"
import { isolation } from "../scripts/executor-isolation-policy.ts"
import { startRelay } from "../scripts/executor-isolation-relay.ts"

const bundledGate = join(
  import.meta.dirname,
  "../scripts/executor-isolation-gate.js",
)

const runGate = (gatePath: string, markerPath: string) =>
  spawnSync(
    process.execPath,
    [gatePath, process.execPath, "-e", "process.stdout.write('CHILD_STARTED')"],
    {
      env: {
        PATH: "/usr/bin:/bin",
        CHAD_ISOLATION_MARKER: markerPath,
        CHAD_ISOLATION_TIMEOUT_MS: "50",
      },
      encoding: "utf8",
      timeout: 5_000,
      killSignal: "SIGKILL",
    },
  )

it("runs the bundled gate artifact from a mounted gate.js basename and fails closed without a marker", () => {
  const directory = mkdtempSync(join(tmpdir(), "chad-gate-entrypoint-"))
  try {
    const gatePath = join(directory, "gate.js")
    copyFileSync(bundledGate, gatePath)
    const markerPath = join(directory, "missing-ready.json")
    expect(existsSync(markerPath)).toBe(false)
    const result = runGate(gatePath, markerPath)
    expect(result.error).toBeUndefined()
    expect(result.signal).toBeNull()
    expect(result.status).toBe(1)
    expect(result.stdout).toBe("")
    expect(result.stderr).toContain("executor isolation gate refused startup")
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

it("proves the prior artifact missing the mounted gate.js suffix exits 0 instead of failing closed", () => {
  const directory = mkdtempSync(join(tmpdir(), "chad-gate-prior-"))
  try {
    const current = readFileSync(bundledGate, "utf8")
    const prior = current.replace(
      /\s*\|\|\s*process\.argv\[1\]\.endsWith\("\/gate\.js"\)/,
      "",
    )
    expect(prior).not.toBe(current)
    const gatePath = join(directory, "gate.js")
    writeFileSync(gatePath, prior)
    const markerPath = join(directory, "missing-ready.json")
    expect(existsSync(markerPath)).toBe(false)
    const result = runGate(gatePath, markerPath)
    expect(result.error).toBeUndefined()
    expect(result.signal).toBeNull()
    expect(result.status).toBe(0)
    expect(result.stdout).toBe("")
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

it("relays executor JSON and binary bytes with forced identity, integrity headers and per-request streaming bounds", async () => {
  // Vite resolves build-time .js imports that direct Node source startup cannot.
  const imported = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `await import(${JSON.stringify(new URL("../scripts/executor-isolation-relay.ts", import.meta.url).href)})`,
    ],
    { encoding: "utf8" },
  )
  expect(imported.error).toBeUndefined()
  expect(imported.stderr).toBe("")
  expect(imported.status).toBe(0)
  const scratch = join(import.meta.dirname, "../../.amp/in/orb-backup")
  mkdirSync(scratch, { recursive: true })
  const directory = mkdtempSync(join(scratch, "relay-runtime-"))
  const certPath = join(directory, "cert.pem")
  const keyPath = join(directory, "key.pem")
  const certificate = spawnSync("openssl", [
    "req",
    "-x509",
    "-newkey",
    "ec",
    "-pkeyopt",
    "ec_paramgen_curve:P-256",
    "-nodes",
    "-keyout",
    keyPath,
    "-out",
    certPath,
    "-subj",
    "/CN=localhost",
    "-days",
    "1",
  ])
  expect(certificate.error).toBeUndefined()
  expect(certificate.status).toBe(0)
  const completed: Array<{
    path: string
    body: Buffer
    machine: string | undefined
    media: string | string[] | undefined
  }> = []
  const media = Buffer.from([0, 255, 17, 128])
  const upstream = createServer(
    { maxHeaderSize: 64 * 1024 },
    (request, response) => {
      const chunks: Buffer[] = []
      request.on("error", () => undefined)
      request.on("data", (chunk: Buffer) => chunks.push(chunk))
      request.on("end", () => {
        completed.push({
          path: request.url ?? "",
          body: Buffer.concat(chunks),
          machine:
            typeof request.headers["x-chad-machine-id"] === "string"
              ? request.headers["x-chad-machine-id"]
              : undefined,
          media: request.headers["x-chad-chat-media"],
        })
        response.setHeader("set-cookie", "must-not-forward=1")
        if (request.url === "/api/persistence/chat/media/content") {
          response.writeHead(200, {
            "content-type": "application/octet-stream",
            "content-length": String(media.length),
            "x-chad-sha256": "a".repeat(64),
          })
          response.end(media)
        } else {
          response.writeHead(200, { "content-type": "application/json" })
          response.end('{"ok":true}')
        }
      })
    },
  )
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve))
  const address = upstream.address()
  if (address === null || typeof address === "string")
    throw new Error("missing upstream port")
  const relay = await startRelay({
    host: "127.0.0.1",
    port: 0,
    certPath,
    keyPath,
    upstreamRequest: (target, options, response) => {
      const url = new URL(target)
      expect(url.origin).toBe(isolation.cloudOrigin)
      expect(options.rejectUnauthorized).toBe(true)
      return httpRequest(
        {
          ...options,
          hostname: "127.0.0.1",
          port: address.port,
          path: url.pathname + url.search,
        },
        response,
      )
    },
  })
  try {
    const relayAddress = relay.address()
    if (relayAddress === null || typeof relayAddress === "string")
      throw new Error("missing relay port")
    const send = (
      path: string,
      body: Buffer,
      headers: Record<string, string>,
    ) =>
      new Promise<{
        status: number | undefined
        body: Buffer
        headers: import("node:http").IncomingHttpHeaders
      }>((resolve, reject) => {
        const request = httpsRequest(
          {
            hostname: "127.0.0.1",
            port: relayAddress.port,
            path,
            method: "POST",
            rejectUnauthorized: false,
            headers: { authorization: "Bearer machine-fixture", ...headers },
          },
          (response) => {
            const chunks: Buffer[] = []
            response.on("data", (chunk: Buffer) => chunks.push(chunk))
            response.on("error", reject)
            response.on("end", () =>
              resolve({
                status: response.statusCode,
                body: Buffer.concat(chunks),
                headers: response.headers,
              }),
            )
          },
        )
        request.on("error", reject)
        // A write followed by end exercises chunked requests without Content-Length.
        request.write(body)
        request.end()
      })
    const jsonHeaders = { "content-type": "application/json" }
    for (const path of [
      "/api/connections/machine-context",
      "/api/connections/commands/authorize",
      "/api/persistence/notices/announce",
      "/api/persistence/chat/enqueue",
      "/api/persistence/chat/get",
      "/api/persistence/chat/media/content",
    ]) {
      const body = Buffer.from('{"fixture":true}')
      const result = await send(path, body, jsonHeaders)
      expect(result.status, path).toBe(200)
      expect(completed.at(-1)).toMatchObject({
        path,
        body,
        machine: isolation.machineId,
      })
      expect(result.headers["set-cookie"]).toBeUndefined()
      if (path.endsWith("/media/content")) {
        expect(result.body).toEqual(media)
        expect(result.headers).toMatchObject({
          "content-type": "application/octet-stream",
          "content-length": String(media.length),
          "x-chad-sha256": "a".repeat(64),
        })
      }
    }
    const uploadHeaders = (bytes: number) => ({
      "content-type": "application/octet-stream",
      "x-chad-chat-media": encodeURIComponent(
        JSON.stringify({
          id: "post",
          index: 0,
          execution: {
            sessionId: "session",
            requestKey: "request",
            turnId: "turn",
            attemptId: "attempt",
            machine: { machineId: isolation.machineId, incarnationId: "boot" },
          },
          target: {
            workspaceId: "workspace",
            connectionId: "connection",
            threadId: "thread",
            actorId: "owner",
          },
          file: {
            name: "file.bin",
            contentType: "application/octet-stream",
            media: { bytes, sha256: "a".repeat(64) },
          },
        }),
      ),
    })
    const content = Buffer.alloc(isolation.maxBodyBytes + 1, 255)
    const upload = "/api/persistence/chat/post/upload"
    const headers = uploadHeaders(content.length)
    // Valid JSON whitespace makes metadata exceed Node's default 16 KiB header cap.
    headers["x-chad-chat-media"] += "%20".repeat(6000)
    expect((await send(upload, content, headers)).status).toBe(200)
    expect(completed.at(-1)).toMatchObject({
      path: upload,
      body: content,
      media: headers["x-chad-chat-media"],
      machine: isolation.machineId,
    })
    const before = completed.length
    expect((await send(upload, Buffer.alloc(4), uploadHeaders(3))).status).toBe(
      413,
    )
    expect((await send(upload, Buffer.alloc(3), uploadHeaders(4))).status).toBe(
      400,
    )
    expect(
      (await send("/api/persistence/chat/enqueue", content, jsonHeaders))
        .status,
    ).toBe(413)
    expect(completed).toHaveLength(before)
  } finally {
    await Promise.all([
      new Promise<void>((resolve) => relay.close(() => resolve())),
      new Promise<void>((resolve) => upstream.close(() => resolve())),
    ])
    rmSync(directory, { recursive: true, force: true })
  }
}, 20_000)
