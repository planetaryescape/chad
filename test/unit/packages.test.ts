import * as NodeServices from "@effect/platform-node/NodeServices"
import { Duration, Effect, Result } from "effect"
import { Json5 } from "effect/encoding"
import { execFileSync } from "node:child_process"
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, onTestFinished, test } from "vitest"
import * as Packages from "../../src/daemon/Packages.ts"
import { path } from "../support/repo.ts"

test("a real local archive lock installs without trusted lifecycle scripts and leaves the source worktree unchanged", async () => {
  const directory = mkdtempSync(join(tmpdir(), "chad-archive-"))
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }))
  const source = join(directory, "source")
  cpSync(path("test/fixtures/packages/words-1.0.0"), source, {
    recursive: true,
  })
  const manifest = JSON.parse(
    readFileSync(join(source, "package.json"), "utf8"),
  )
  writeFileSync(
    join(source, "package.json"),
    JSON.stringify({
      ...manifest,
      scripts: {
        postinstall:
          "node -e \"require('fs').writeFileSync('postinstall-ran', '')\"",
      },
    }),
  )
  const archive = join(directory, "words.tgz")
  execFileSync(
    "bun",
    ["pm", "pack", "--ignore-scripts", "--filename", archive],
    {
      cwd: source,
      stdio: "ignore",
    },
  )
  const work = join(directory, "work")
  mkdirSync(work)
  writeFileSync(
    join(work, "package.json"),
    JSON.stringify({
      type: "module",
      dependencies: { words: `file:${archive}` },
      trustedDependencies: ["words"],
    }),
  )
  execFileSync("bun", ["install", "--lockfile-only", "--ignore-scripts"], {
    cwd: work,
    stdio: "ignore",
  })
  const original = readFileSync(join(work, "bun.lock"), "utf8")
  const lock = Result.getOrThrow(Json5.parse(original))
  expect(lock).toMatchObject({
    packages: {
      words: [
        expect.stringContaining(archive),
        expect.any(Object),
        expect.stringMatching(/^sha512-/),
      ],
    },
  })
  const repo = join(directory, "repo")
  const tree = join(repo, "versions", "tree")
  mkdirSync(tree, { recursive: true })
  for (const file of ["package.json", "bun.lock"]) {
    cpSync(join(work, file), join(tree, file))
  }
  const packages = Packages.make({
    repo,
    cache: join(directory, "cache"),
    deadline: Duration.seconds(15),
    stop: Duration.seconds(1),
  })
  const ready = await Effect.runPromise(
    packages.ready(tree).pipe(Effect.provide(NodeServices.layer)),
  )
  expect(ready.installed).toBe(true)
  expect(ready.packages.get("words")).toBe("1.0.0")
  expect(existsSync(join(tree, "node_modules", "words", "index.js"))).toBe(true)
  expect(
    existsSync(join(tree, "node_modules", "words", "postinstall-ran")),
  ).toBe(false)
  expect(readFileSync(join(work, "bun.lock"), "utf8")).toBe(original)
  expect(existsSync(join(work, "node_modules"))).toBe(false)
  writeFileSync(
    join(tree, "bun.lock"),
    original.replace(/"sha512-[^"]+"/, "42"),
  )
  await expect(
    Effect.runPromise(
      Packages.read(tree).pipe(Effect.provide(NodeServices.layer)),
    ),
  ).rejects.toMatchObject({ _tag: "PackagesError" })
})
