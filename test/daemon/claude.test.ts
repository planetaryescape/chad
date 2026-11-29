import { readFileSync, existsSync } from "node:fs"
import { join } from "node:path"
import { Effect } from "effect"
import { expect, test } from "vitest"
import * as Format from "../../dist/daemon/Format.js"
import * as Messages from "../../dist/Messages.js"
import { query } from "../support/database.ts"
import { fakeClaude } from "../support/claude.ts"
import { owner, scenario } from "../support/driver.ts"
import { says, statusMessages, stoppedNotices } from "../support/owner.ts"

test("Claude runs native tools, continues its history, cleans up an actively stopped query and answers the next turn on a fresh Claude query", async () => {
  const claude = fakeClaude()
  const running = await scenario({
    claude: claude.runtime,
    env: { CHAD_MODEL: "claude/claude-fake", CHAD_OPENAI_API_KEY: undefined },
  })
  const thread = await running.fakes.chat.makeThread("direct")
  for (const text of ["Run a native tool", "Continue the conversation"]) {
    const event = await running.fakes.chat.userPosts(thread, {
      text,
      authorId: owner,
    })
    await running.fakes.chat.deliver(event)
    await running.fakes.chat.answers(
      thread,
      text === "Run a native tool" ? 1 : 2,
    )
  }
  const answers = await running.fakes.chat.answers(thread, 2)
  expect(answers.map((answer) => answer.text)).toEqual([
    "Executed native tool.",
    "History continued.",
  ])
  const conversations = claude.sessions.filter((session) => session.withTools)
  expect(conversations).toHaveLength(1)
  expect(conversations[0]?.inputs).toHaveLength(2)
  expect(JSON.stringify(conversations[0]?.inputs.at(-1))).toContain(
    "Continue the conversation",
  )
  expect(JSON.stringify(conversations[0]?.results)).toContain(
    "claude-native-proof",
  )
  expect(query(running.data, "SELECT model FROM turns")).toEqual([
    { model: "claude/claude-fake" },
    { model: "claude/claude-fake" },
  ])
  expect(running.model.calls()).toEqual([])
  expect(running.model.deviceCodes()).toBe(0)
  const shown = await running.chad(["model"])
  expect(shown.stdout).toContain("authentication managed by Claude Code")
  const held = claude.holdNextTurn()
  await says(running, thread, "Keep working until I stop you")
  const interrupted = await held.reached
  expect(interrupted).toBe(conversations[0])
  expect(interrupted.closed).toBe(false)
  const status = (await running.fakes.chat.statuses()).at(-1)
  if (status === undefined) throw new Error("No active turn status")
  const stopped = await Effect.runPromise(
    running.click(status, "stop-turn", owner),
  )
  expect(stopped._tag).toBe("Ack")
  const notices = await running.fakes.chat.answers(thread, 3)
  expect(
    stoppedNotices((milliseconds) =>
      Messages.stopped(Format.local, milliseconds),
    ),
  ).toContain(notices[2]?.text)
  await held.closed
  await held.cleaned
  expect(interrupted.closed).toBe(true)
  expect(await statusMessages(running, thread)).toEqual([])
  expect(
    query(running.data, "SELECT model, outcome FROM turns ORDER BY rowid"),
  ).toEqual([
    { model: "claude/claude-fake", outcome: "answered" },
    { model: "claude/claude-fake", outcome: "answered" },
    { model: "claude/claude-fake", outcome: "stopped" },
  ])

  await says(running, thread, "Now answer a new turn")
  const recovered = await running.fakes.chat.answers(thread, 4)
  expect(recovered[3]?.text).toBe("Executed native tool.")
  const restarted = claude.sessions.filter((session) => session.withTools)
  expect(restarted).toHaveLength(2)
  expect(restarted[0]).toBe(interrupted)
  expect(restarted[1]?.closed).toBe(false)
  expect(JSON.stringify(restarted[1]?.inputs)).toContain(
    "Now answer a new turn",
  )
  expect(
    query(running.data, "SELECT model, outcome FROM turns ORDER BY rowid"),
  ).toEqual([
    { model: "claude/claude-fake", outcome: "answered" },
    { model: "claude/claude-fake", outcome: "answered" },
    { model: "claude/claude-fake", outcome: "stopped" },
    { model: "claude/claude-fake", outcome: "answered" },
  ])
  expect(running.model.calls()).toEqual([])
  expect(running.model.deviceCodes()).toBe(0)
  await running.stop()
  expect(claude.sessions.every((session) => session.closed)).toBe(true)
})

test("a failed Claude trial preserves the selected model and never starts a Codex login", async () => {
  const claude = fakeClaude()
  const running = await scenario({ claude: claude.runtime })
  expect((await running.chad(["model", "claude/claude-fake"])).code).toBe(0)
  const path = join(running.data, "state/model")
  expect(readFileSync(path, "utf8")).toBe("claude/claude-fake\n")
  claude.reject("claude-rejected")
  const refused = await running.chad(["model", "claude/claude-rejected"])
  expect(refused.code).toBe(1)
  expect(refused.stderr).toContain("Fake Claude authentication failed")
  expect(readFileSync(path, "utf8")).toBe("claude/claude-fake\n")
  expect(running.model.deviceCodes()).toBe(0)
  expect(
    existsSync(
      join(
        running.data,
        "secrets/auth",
        encodeURIComponent("codex.auth/token"),
      ),
    ),
  ).toBe(false)
  const shown = await running.chad(["model"])
  expect(shown.stdout).toContain("model: claude/claude-fake")
  expect(shown.stdout).not.toContain("openai/")
  for (const command of ["login", "logout"]) {
    const managed = await running.chad([command])
    expect(managed.code).toBe(0)
    expect(managed.stdout).toContain("Claude Code and its authentication")
  }
  expect(running.model.deviceCodes()).toBe(0)
})
