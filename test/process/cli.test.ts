import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { createServer as createHttpServer } from "node:http"
import { createHash } from "node:crypto"
import { type Server, createServer } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Duration, Schema } from "effect"
import { expect, it, onTestFinished } from "vitest"
import * as Lock from "../../dist/Lock.js"
import { chad, start } from "../support/cli.ts"

/** A volume of this test's own, removed when the test is over. */
const volume = () => {
  const data = mkdtempSync(join(tmpdir(), "chad-cli-"))
  onTestFinished(() => rmSync(data, { recursive: true, force: true }))
  return data
}

/** Starts `chad serve` on the volume and waits for the boot to finish. The test's end kills what it left running. */
const serve = async (data: string) => {
  const daemon = start(["serve"], { CHAD_DATA: data })
  onTestFinished(() => void daemon.child.kill("SIGKILL"))
  await daemon.printed("event=boot.ready")
  return daemon
}

/** Holds the daemon lock of a volume in this process, as a daemon that has not listened yet does. */
const hold = (data: string) => {
  mkdirSync(join(data, "state"), { recursive: true })
  const release = Lock.take(join(data, "state/daemon.lock"), Duration.zero)
  if (release === undefined) throw new Error("the lock is held")
  onTestFinished(release)
  return release
}

/** A socket that accepts a connection and never answers, as a frozen daemon's does. */
const silent = async (path: string) => {
  let connections = 0
  let connected = () => {}
  const server: Server = createServer(() => {
    connections++
    connected()
  })
  mkdirSync(join(path, ".."), { recursive: true })
  await new Promise<void>((resolve) => server.listen(path, resolve))
  onTestFinished(() => void server.close())
  return {
    connections: () => connections,
    /** Resolves on the next connection. */
    next: () => new Promise<void>((resolve) => (connected = resolve)),
    close: () => new Promise((resolve) => server.close(resolve)),
  }
}

const frozen = (data: string) =>
  `chad health: daemon is starting or frozen (lock held, no answer on ${join(data, "run/chad.sock")} in 2s)\n`

it("offline channel commands cannot create a second policy on an enrolled cloud executor", async () => {
  const data = volume()
  mkdirSync(join(data, "state"), { recursive: true })
  mkdirSync(join(data, "secrets"), { recursive: true })
  const path = join(data, "secrets/connections.json")
  const original = JSON.stringify({
    format: 1,
    connections: [
      { name: "local", kind: "local", owners: ["owner"], channels: ["kept"] },
    ],
  })
  writeFileSync(path, original)
  const cloud = {
    CHAD_DATA: data,
    CHAD_CLOUD_URL: "https://chad.example",
    CHAD_CLOUD_MACHINE_ID: "executor",
    CHAD_CLOUD_MACHINE_TOKEN: "fixture-token",
  }
  for (const [action, id] of [
    ["add", "new"],
    ["remove", "kept"],
  ] as const) {
    const result = await chad(["channel", action, "local", id], cloud)
    expect(result.code).toBe(1)
    expect(result.stderr).toContain("Use /mention")
    expect(readFileSync(path, "utf8")).toBe(original)
  }
  writeFileSync(join(data, "state/worker.json"), "damaged enrollment")
  const environment = {
    CHAD_DATA: data,
    CHAD_CLOUD_URL: undefined,
    CHAD_CLOUD_MACHINE_ID: undefined,
    CHAD_CLOUD_MACHINE_TOKEN: undefined,
  }
  expect(
    (await chad(["channel", "add", "local", "new"], environment)).code,
  ).toBe(1)
  expect(readFileSync(path, "utf8")).toBe(original)
  rmSync(join(data, "state/worker.json"))
  expect(
    (await chad(["channel", "add", "local", "new"], environment)).code,
  ).toBe(0)
  expect(
    JSON.parse(readFileSync(path, "utf8")).connections[0].channels,
  ).toEqual(["kept", "new"])
})

it("a daemon killed with kill -9 frees the lock at once, and the next chad serve removes the socket file it left and boots", async () => {
  const data = volume()
  const first = await serve(data)
  expect((await chad(["health"], { CHAD_DATA: data })).code).toBe(0)

  first.child.kill("SIGKILL")
  await first.done
  expect(await chad(["health"], { CHAD_DATA: data })).toMatchObject({
    stderr: `chad health: no daemon (lock ${join(data, "state/daemon.lock")} is free)\n`,
    code: 4,
  })
  // The killed daemon could not remove its socket.
  expect(statSync(join(data, "run/chad.sock")).isSocket()).toBe(true)

  // A listen at a path that still holds a file fails, so a daemon that answers there removed the file first.
  const second = await serve(data)
  expect((await chad(["health"], { CHAD_DATA: data })).code).toBe(0)
  second.child.kill("SIGTERM")
  expect((await second.done).code).toBe(0)
}, 60_000)

it("a second chad serve on the volume exits 1, and a daemon stopped with SIGSTOP still holds the lock while chad health calls it starting or frozen and exits 4", async () => {
  const data = volume()
  const daemon = await serve(data)

  const second = await chad(["serve"], { CHAD_DATA: data })
  expect(second.code).toBe(1)
  expect(second.stdout).toMatch(/event=boot\.refused reason=lock/)
  expect(second.stdout).not.toContain("boot.started")
  expect((await chad(["health"], { CHAD_DATA: data })).code).toBe(0)

  daemon.child.kill("SIGSTOP")
  expect(Lock.test(join(data, "state/daemon.lock"))).toBe("held")
  expect(await chad(["health"], { CHAD_DATA: data })).toEqual({
    stdout: "",
    stderr: frozen(data),
    code: 4,
  })
  daemon.child.kill("SIGCONT")
  expect((await chad(["health"], { CHAD_DATA: data })).code).toBe(0)

  daemon.child.kill("SIGTERM")
  expect((await daemon.done).code).toBe(0)
}, 60_000)

it("runCli owns the signals of a client command: one that SIGTERM or SIGINT ends while it waits for the daemon exits 130", async () => {
  const data = volume()
  hold(data)
  const server = await silent(join(data, "run/chad.sock"))
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    const connected = server.next()
    const health = start(["health"], { CHAD_DATA: data })
    // The command has connected, so it is running and waits for an answer that never comes.
    await connected
    health.child.kill(signal)
    expect((await health.done).code).toBe(130)
  }
}, 30_000)

it.each(["executor", "connector"] as const)(
  "%s join preserves its private identity before network calls and resumes after a lost collection response",
  async (role) => {
    const data = volume()
    const pendingPath = join(data, "state", "worker-pair.json")
    const completePath = join(
      data,
      "state",
      role === "executor" ? "worker.json" : "connector.json",
    )
    const scope = {
      workspaceId: "workspace",
      connectionId: "discord",
      ownershipGeneration: 2,
    }
    const connector = role === "connector" ? { connector: scope } : {}
    let firstCollection = true
    let firstPending = ""
    const savedRequests: Array<unknown> = []
    const savedPair = Schema.decodeUnknownSync(
      Schema.fromJsonString(
        Schema.Struct({
          id: Schema.String,
          machineId: Schema.String,
          token: Schema.String,
        }),
      ),
    )
    const server = createHttpServer(async (request, response) => {
      const chunks: Array<Buffer> = []
      for await (const chunk of request) chunks.push(Buffer.from(chunk))
      const raw: unknown = JSON.parse(Buffer.concat(chunks).toString())
      const saved = savedPair(readFileSync(pendingPath, "utf8"))
      expect(statSync(pendingPath).mode & 0o777).toBe(0o600)
      if (firstPending === "") firstPending = readFileSync(pendingPath, "utf8")
      else expect(readFileSync(pendingPath, "utf8")).toBe(firstPending)
      if (request.url === "/api/workers/pair/begin") {
        savedRequests.push(raw)
        expect(raw).toMatchObject({
          id: saved.id,
          machineId: saved.machineId,
          credentialHash: createHash("sha256")
            .update(saved.token)
            .digest("hex"),
          ...connector,
        })
        expect(request.headers.authorization).toBeUndefined()
        response.setHeader("content-type", "application/json")
        response.end(
          JSON.stringify({
            id: saved.id,
            machineId: saved.machineId,
            code: saved.id.slice(0, 8).toUpperCase(),
            state: "Pending",
            ...connector,
          }),
        )
        return
      }
      expect(request.url).toBe("/api/workers/pair/status")
      expect(request.headers.authorization).toBe(`Bearer ${saved.token}`)
      expect(request.headers["x-chad-machine-id"]).toBeUndefined()
      if (firstCollection) {
        firstCollection = false
        request.socket.destroy()
        return
      }
      response.setHeader("content-type", "application/json")
      response.end(
        JSON.stringify({
          id: saved.id,
          machineId: saved.machineId,
          code: saved.id.slice(0, 8).toUpperCase(),
          state: "Collected",
          ...connector,
          ...(role === "connector"
            ? { clientId: `connector-${saved.id}` }
            : {}),
        }),
      )
    })
    onTestFinished(() => {
      server.close()
    })
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    const address = server.address()
    if (address === null || typeof address === "string")
      throw new Error("No fixture port")
    const args = [
      "worker",
      "join",
      "--url",
      `http://127.0.0.1:${address.port}`,
      "--name",
      "Fixture worker",
      ...(role === "executor"
        ? ["--capability", "calendar"]
        : [
            "--role",
            "connector",
            "--workspace",
            "workspace",
            "--connection",
            "discord",
            "--generation",
            "2",
          ]),
    ]
    const env = {
      CHAD_DATA: data,
      CHAD_CLOUD_URL: undefined,
      CHAD_CLOUD_MACHINE_ID: undefined,
      CHAD_CLOUD_MACHINE_TOKEN: undefined,
    }
    const interrupted = await chad(args, env)
    expect(interrupted.code).toBe(1)
    expect(existsSync(pendingPath)).toBe(true)
    expect(existsSync(completePath)).toBe(false)
    expect(Lock.test(join(data, "state/daemon.lock"))).toBe("free")
    const joined = await chad(args, env)
    expect(joined.code, joined.stderr).toBe(0)
    expect(savedRequests).toHaveLength(2)
    expect(savedRequests[1]).toEqual(savedRequests[0])
    if (role === "executor")
      expect(readFileSync(completePath, "utf8")).toBe(firstPending)
    else {
      const saved = savedPair(firstPending)
      expect(JSON.parse(readFileSync(completePath, "utf8"))).toEqual({
        url: `http://127.0.0.1:${address.port}`,
        ...scope,
        connectorId: saved.machineId,
        clientId: `connector-${saved.id}`,
        token: saved.token,
      })
      expect(existsSync(join(data, "state", "worker.json"))).toBe(false)
      const serve = await chad(["serve"], env)
      expect(serve.code).toBe(1)
      expect(existsSync(join(data, "db", "chad.db"))).toBe(false)
      const changed = [...args]
      changed[changed.length - 1] = "3"
      expect((await chad(changed, env)).code).toBe(1)
    }
    expect(statSync(completePath).mode & 0o777).toBe(0o600)
    expect(existsSync(pendingPath)).toBe(false)
    const saved = savedPair(firstPending)
    expect(
      interrupted.stdout + interrupted.stderr + joined.stdout + joined.stderr,
    ).not.toContain(saved.token)
    expect((await chad(args, env)).code).toBe(0)
    expect(savedRequests).toHaveLength(2)
  },
  30_000,
)
