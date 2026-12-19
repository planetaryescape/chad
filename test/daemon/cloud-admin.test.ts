import { createServer } from "node:http"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as NodeServices from "@effect/platform-node/NodeServices"
import * as NodeSocket from "@effect/platform-node/NodeSocket"
import {
  Deferred,
  Duration,
  Effect,
  Fiber,
  FileSystem,
  Layer,
  Redacted,
  Schema,
  Stream,
} from "effect"
import { FetchHttpClient } from "effect/http"
import { KeyValueStore } from "effect/persistence"
import { Chat } from "effect/chat"
import { RpcClient, RpcSerialization } from "effect/rpc"
import { expect, test } from "vitest"
import * as Admin from "../../src/executor/Admin.ts"
import * as Connections from "../../src/Connections.ts"
import * as Lock from "../../src/Lock.ts"
import * as Plugin from "../../src/Plugin.ts"
import * as Repo from "../../src/Repo.ts"
import * as Settings from "../../src/Settings.ts"
import * as Skills from "../../src/Skills.ts"
import * as Activity from "../../src/Activity.ts"
import * as Server from "../../src/daemon/Server.ts"
import * as Mcp from "../../src/daemon/Mcp.ts"
import * as McpOAuth from "../../src/daemon/McpOAuth.ts"
import * as Packages from "../../src/daemon/Packages.ts"
import * as Plugins from "../../src/daemon/Plugins.ts"
import * as Notices from "../../src/daemon/Notices.ts"
import * as Volume from "../../src/daemon/Volume.ts"
import { Rpcs } from "../../src/Rpcs.ts"
import { defaults } from "../../src/Timings.ts"
import { version } from "../../src/Version.ts"
import * as Cli from "../support/cli.ts"

test("cloud administration completes real socket commands with local files and remote authoritative status and purge, without SQLite", async () => {
  const directory = mkdtempSync(join(tmpdir(), "chad-cloud-admin-"))
  const requests: Array<string> = []
  const timezones: Array<string> = []
  let unavailable = false
  const remote = createServer(async (request, response) => {
    expect(request.headers.authorization).toBe("Bearer fixture-machine-token")
    expect(request.headers["x-chad-machine-id"]).toBe("machine")
    expect(request.headers["x-chad-execution"]).toBeUndefined()
    const chunks: Array<Buffer> = []
    for await (const chunk of request) chunks.push(Buffer.from(chunk))
    const body = Schema.decodeSync(Schema.fromJsonString(Schema.Unknown))(
      Buffer.concat(chunks).toString(),
    )
    expect(JSON.stringify(body)).not.toContain("local-admin-secret")
    expect(
      Schema.decodeUnknownSync(Schema.Struct({ workspaceId: Schema.String }))(
        body,
      ),
    ).toEqual({ workspaceId: "workspace" })
    const path = request.url ?? ""
    requests.push(path)
    response.setHeader("content-type", "application/json")
    if (path === "/api/admin/machine/status") {
      const input = Schema.decodeUnknownSync(
        Schema.Struct({ timezone: Schema.String }),
      )(body)
      timezones.push(input.timezone)
      response.statusCode = unavailable ? 503 : 200
      response.end(
        JSON.stringify({
          recent: {
            failed: [{ reason: "fixture failure", count: 2 }],
            last: [{ turn: "remote-turn", reason: "fixture failure", at: 123 }],
            today: 101,
            week: 202,
          },
          timers: [{ plugin: "removed", count: 3, overdue: 1 }],
        }),
      )
      return
    }
    expect(
      Schema.decodeUnknownSync(Schema.Struct({ plugin: Schema.String }))(body),
    ).toEqual({ plugin: "removed" })
    if (path.endsWith("/drop-plugin")) {
      response.end(JSON.stringify({ keys: 4 }))
      return
    }
    if (path.endsWith("/purge-timers")) {
      response.end(JSON.stringify({ count: 3 }))
      return
    }
    response.statusCode = 404
    response.end("{}")
  })
  await new Promise<void>((resolve) => remote.listen(0, "127.0.0.1", resolve))
  try {
    const address = remote.address()
    if (address === null || typeof address === "string")
      throw new Error("missing fixture address")
    await Effect.runPromise(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const volume = Volume.make(directory, join(directory, "run/chad.sock"))
        yield* fs.makeDirectory(join(directory, "run"), { recursive: true })
        yield* Repo.prepare(volume.repo)
        let stored: ReadonlyArray<Connections.Connection> = [
          { name: "local", kind: "local", owners: ["owner"] },
        ]
        yield* Connections.write(directory, stored)
        const state = Server.makeState()
        yield* Layer.build(Server.layer(volume, state))
        const protocol = yield* Layer.build(
          RpcClient.layerProtocolSocket().pipe(
            Layer.provide(NodeSocket.layerNet({ path: volume.socket })),
            Layer.provide(RpcSerialization.layerNdjson),
          ),
        )
        const client = yield* RpcClient.make(Rpcs).pipe(
          Effect.provide(protocol),
        )
        expect(
          yield* client.Backup().pipe(Stream.runCollect, Effect.result),
        ).toMatchObject({
          _tag: "Failure",
          failure: { _tag: "BackupRequiresOperator", backend: "pending" },
        })
        const notices = Notices.Notices.of({
          raise: () => Effect.void,
          record: () => Effect.void,
          clear: () => Effect.void,
          arrived: () => Effect.void,
          problems: () => [],
          held: Effect.succeed(["remote persisted notice"]),
          announce: () => Effect.undefined,
        })
        const scope = yield* Effect.scope
        const mcp = yield* Mcp.make({
          scope,
          lookup: () => Effect.succeedNone,
          home: directory,
          oauth: yield* McpOAuth.make({
            data: directory,
            timeout: defaults.mcpLogin,
          }),
          hidden: () => [],
        })
        let builds = 0
        const bundled = [
          {
            name: "fixture",
            plugin: Plugin.make(
              Layer.effectDiscard(
                Effect.sync(() => {
                  builds++
                }),
              ),
            ),
          },
        ]
        let zone = "UTC"
        const host = yield* Plugins.make({
          entries: bundled,
          owners: () => stored.flatMap((entry) => entry.owners),
          reserved: new Set(),
          timezone: () => zone,
          timings: defaults,
          stopping: () => state.stopping,
          notices,
          turns: () => ({
            start: () => Effect.die("not used by admin"),
            queue: () => Effect.die("not used by admin"),
            schedule: () => Effect.die("not used by admin"),
            cancel: () => Effect.die("not used by admin"),
            scheduled: () => Effect.succeed([]),
          }),
          scrubBuildError: (_, message) => Effect.succeed(message),
          persistence: {
            store: () => KeyValueStore.layerMemory,
            activity: Activity.Activity.of({
              recent: () => Effect.succeed({ turns: [], next: null }),
            }),
          },
        }).pipe(Effect.provide(Chat.layer))
        const repository = yield* Admin.make({
          config: {
            url: `http://127.0.0.1:${address.port}`,
            token: Redacted.make("fixture-machine-token"),
            machineId: "machine",
          },
          workspaceId: "workspace",
          volume,
          state,
          timezone: () => zone,
          validateConnections: (next) =>
            next.length > 0
              ? Effect.void
              : Effect.fail(
                  new Connections.Rejected({
                    reason: "malformed",
                    subject: "local",
                    detail: "fixture requires a connection",
                  }),
                ),
          running: {
            list: () => stored,
            set: (next) =>
              Effect.sync(() => {
                stored = next
              }),
          },
          apply: {
            scrubLoadError: (_, message) => Effect.succeed(message),
            repo: volume.repo,
            data: directory,
            formatDeadline: defaults.prettierFormat,
            forced: false,
            initial: "off",
            plugins: host,
            packages: Packages.make({
              repo: volume.repo,
              cache: join(directory, "cache"),
              deadline: defaults.packageInstall,
              stop: defaults.packageStop,
            }),
            mcp,
            bundled,
            settings: Settings.empty,
            persona: "",
            skills: {
              repo: Skills.none,
              bundled: Skills.none,
              bundledDirectory: "",
            },
            notices,
            scope,
            zoned: (next) => {
              zone = next
            },
            announce: () => Effect.void,
          },
        })
        state.phase = "ready"
        const repositoryCall = (
          request: Parameters<typeof client.Repository>[0]["request"],
        ) => client.Repository({ request }).pipe(Stream.runCollect)
        state.backend = "cloud"
        yield* client.Status()
        expect(yield* client.ConnectionList()).toEqual(stored)
        expect(
          yield* client
            .ConnectionChange({
              change: { _tag: "Remove", name: "local", force: true },
            })
            .pipe(Effect.result),
        ).toMatchObject({ _tag: "Failure" })
        expect(yield* Connections.read(directory)).toEqual(stored)
        expect(requests).not.toContain("/api/admin/machine/forget-connection")
        expect(
          yield* client.ConnectionChange({
            change: { _tag: "OwnerAdd", name: "local", id: "friend" },
          }),
        ).toEqual({ changed: true, policyGrantRequired: true })
        expect((yield* Connections.read(directory))[0]?.owners).toEqual([
          "owner",
          "friend",
        ])
        expect(yield* client.ConnectionCheck({})).toMatchObject([
          { name: "local", result: "no-platform" },
        ])
        expect(
          yield* client.ConnectionChange({
            change: {
              _tag: "OwnerRemove",
              name: "local",
              id: "friend",
              force: false,
            },
          }),
        ).toEqual({ changed: true, policyGrantRequired: true })
        expect(
          yield* repositoryCall({ _tag: "Safe", to: "on" }),
        ).toContainEqual(expect.objectContaining({ _tag: "Ended", code: 0 }))
        expect(repository.safe()).toBe("toggle")
        expect(
          yield* repositoryCall({ _tag: "Safe", to: "off" }),
        ).toContainEqual(expect.objectContaining({ _tag: "Ended", code: 0 }))
        expect(repository.safe()).toBe("off")
        expect(
          yield* repositoryCall({ _tag: "Timezone", zone: "Europe/London" }),
        ).toContainEqual(expect.objectContaining({ _tag: "Ended", code: 0 }))
        expect(zone).toBe("Europe/London")
        const beforeReload = builds
        expect(
          yield* repositoryCall({ _tag: "Reload", name: "fixture" }),
        ).toContainEqual(expect.objectContaining({ _tag: "Ended", code: 0 }))
        expect(builds).toBeGreaterThan(beforeReload)
        expect(
          yield* repositoryCall({
            _tag: "SecretSet",
            name: "FIXTURE_KEY",
            value: "local-admin-secret",
            note: undefined,
          }),
        ).toContainEqual(expect.objectContaining({ _tag: "Ended", code: 0 }))
        expect(
          yield* fs.readFileString(join(directory, "secrets/secrets.json")),
        ).toContain("local-admin-secret")
        expect(yield* repositoryCall({ _tag: "McpRestart" })).toContainEqual(
          expect.objectContaining({ _tag: "Ended", code: 0 }),
        )
        expect(
          yield* repositoryCall({ _tag: "Purge", name: "removed" }),
        ).toContainEqual(expect.objectContaining({ _tag: "Ended", code: 0 }))
        yield* fs.writeFileString(
          join(volume.repo, "work/persona.md"),
          "Cloud admin applied persona",
        )
        yield* fs.writeFileString(
          join(volume.repo, "work/chad.json"),
          JSON.stringify({ plugins: { fixture: { enabled: false } } }),
        )
        expect(yield* repositoryCall({ _tag: "Check" })).toContainEqual(
          expect.objectContaining({ _tag: "Ended", code: 0 }),
        )
        expect(
          yield* repositoryCall({
            _tag: "Apply",
            message: "Apply from cloud admin",
            expect: undefined,
          }),
        ).toContainEqual(expect.objectContaining({ _tag: "Ended", code: 0 }))
        expect(repository.persona()).toContain("Cloud admin applied persona")
        expect(host.active("fixture")).toBe(false)
        expect(
          yield* repositoryCall({ _tag: "Revert", commit: undefined }),
        ).toContainEqual(expect.objectContaining({ _tag: "Ended", code: 0 }))
        expect(repository.persona()).not.toContain(
          "Cloud admin applied persona",
        )
        expect(host.active("fixture")).toBe(true)
        const queue = yield* Deferred.await(state.queue)
        const held = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const hold = yield* queue
          .run(
            Deferred.succeed(held, undefined).pipe(
              Effect.andThen(Deferred.await(release)),
            ),
          )
          .pipe(Effect.forkScoped)
        yield* Deferred.await(held)
        let authorized = true
        const caller = {
          session: undefined,
          guard: () => authorized,
        }
        const secretWaiting = yield* Deferred.make<void>()
        const safeWaiting = yield* Deferred.make<void>()
        const beforeSecrets = yield* fs.readFileString(
          join(directory, "secrets/secrets.json"),
        )
        const secret = yield* repository
          .run(
            {
              _tag: "SecretSet",
              name: "REVOKED_KEY",
              value: "must-not-be-stored",
              note: undefined,
            },
            caller,
            () =>
              Deferred.succeed(secretWaiting, undefined).pipe(Effect.asVoid),
          )
          .pipe(Effect.forkScoped)
        const toggle = yield* repository
          .run({ _tag: "Safe", to: "on" }, caller, () =>
            Deferred.succeed(safeWaiting, undefined).pipe(Effect.asVoid),
          )
          .pipe(Effect.forkScoped)
        yield* Deferred.await(secretWaiting)
        yield* Deferred.await(safeWaiting)
        authorized = false
        yield* Deferred.succeed(release, undefined)
        yield* Fiber.join(hold)
        expect((yield* Fiber.join(secret)).code).toBe(1)
        expect((yield* Fiber.join(toggle)).code).toBe(1)
        expect(repository.safe()).toBe("off")
        expect(
          yield* fs.readFileString(join(directory, "secrets/secrets.json")),
        ).toBe(beforeSecrets)
        const status = yield* client.Status()
        expect(status.recent).toMatchObject({ today: 101, week: 202 })
        expect(status.problems).toContain("remote persisted notice")
        expect(status.held).toEqual([{ plugin: "removed", count: 3 }])
        expect(status.repository?.applied?.commit).toHaveLength(7)
        expect(
          yield* client.Backup().pipe(Stream.runCollect, Effect.result),
        ).toMatchObject({
          _tag: "Failure",
          failure: { _tag: "BackupRequiresOperator", backend: "cloud" },
        })
        const beforeBackupSecrets = yield* fs.readFileString(
          join(directory, "secrets/secrets.json"),
        )
        const backup = join(directory, "cloud-backup.tar")
        yield* fs.makeDirectory(join(directory, "state"), { recursive: true })
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            const unlock = Lock.take(volume.lock, Duration.zero)
            if (unlock === undefined)
              throw new Error("fixture lock unavailable")
            return unlock
          }),
          (unlock) => Effect.sync(unlock),
        )
        const inherited = Object.fromEntries(
          Object.keys(process.env)
            .filter((name) => name.startsWith("CHAD_CLOUD_"))
            .map((name) => [name, undefined]),
        )
        const refusedBackup = yield* Effect.promise(() =>
          Cli.chad(["backup", backup], {
            ...inherited,
            CHAD_DATA: directory,
            CHAD_SOCKET: volume.socket,
          }),
        )
        expect(refusedBackup.code).not.toBe(0)
        expect(refusedBackup.stderr).toContain(
          "authorized owner or operator export",
        )
        expect(yield* fs.exists(backup)).toBe(false)
        expect(yield* fs.exists(volume.database)).toBe(false)
        expect(
          yield* fs.readFileString(join(directory, "secrets/secrets.json")),
        ).toBe(beforeBackupSecrets)
        const ownerAdded = yield* Effect.promise(() =>
          Cli.chad(["owner", "add", "local", "third"], {
            ...inherited,
            CHAD_DATA: directory,
            CHAD_SOCKET: volume.socket,
          }),
        )
        expect(ownerAdded.code).toBe(0)
        expect(ownerAdded.stderr).toContain("Cloud access was not updated")
        expect((yield* Connections.read(directory))[0]?.owners).toContain(
          "third",
        )
        const ownerRemoved = yield* Effect.promise(() =>
          Cli.chad(["owner", "remove", "local", "third"], {
            ...inherited,
            CHAD_DATA: directory,
            CHAD_SOCKET: volume.socket,
          }),
        )
        expect(ownerRemoved.code).toBe(0)
        expect(ownerRemoved.stderr).toContain("Cloud access was not updated")
        expect((yield* Connections.read(directory))[0]?.owners).not.toContain(
          "third",
        )
        expect(
          requests.filter((path) =>
            /\/(connections|actors|policy)(\/|$)/.test(path),
          ),
        ).toEqual([])
        state.backend = "local"
        expect(
          yield* client.Backup().pipe(Stream.take(1), Stream.runCollect),
        ).toEqual([{ _tag: "Held" }])
        state.backend = "cloud"
        unavailable = true
        expect((yield* client.Status()).recent).toHaveProperty("unavailable")
      }).pipe(
        RpcClient.withHeaders({ "chad-version": version }),
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(NodeServices.layer, FetchHttpClient.layer),
        ),
      ),
    )
    expect(requests).toContain("/api/admin/machine/drop-plugin")
    expect(requests).toContain("/api/admin/machine/purge-timers")
    expect(timezones).toContain("Europe/London")
    expect(timezones).toContain("UTC")
    expect(existsSync(Volume.make(directory, "").database)).toBe(false)
    const partialBackup = join(directory, "partial-cloud-backup.tar")
    const partial = await Cli.chad(["backup", partialBackup], {
      CHAD_DATA: directory,
      CHAD_CLOUD_MACHINE_ID: "partial-cloud-configuration",
    })
    expect(partial.code).not.toBe(0)
    expect(partial.stderr).toContain("authorized owner or operator export")
    expect(existsSync(partialBackup)).toBe(false)
    expect(existsSync(Volume.make(directory, "").database)).toBe(false)
  } finally {
    remote.closeAllConnections()
    await new Promise<void>((resolve) => remote.close(() => resolve()))
    rmSync(directory, { recursive: true, force: true })
  }
})
