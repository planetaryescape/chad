import { FileChange } from "#domain/pull-requests"
import { Component, Mount } from "@effect/ui"
import { FileDiff, parsePatchFiles } from "@pierre/diffs"
import { FileTree, type GitStatus } from "@pierre/trees"
import { Effect, Match, Queue, Schema, Stream } from "effect"

const TreeFile = Schema.Struct({
  path: Schema.String,
  status: FileChange.fields.status,
})
const gitStatus = (status: FileChange["status"]): GitStatus =>
  Match.value(status).pipe(
    Match.when("added", (): GitStatus => "added"),
    Match.when("removed", (): GitStatus => "deleted"),
    Match.when("renamed", (): GitStatus => "renamed"),
    Match.whenOr(
      "modified",
      "copied",
      "changed",
      "unchanged",
      (): GitStatus => "modified",
    ),
    Match.exhaustive,
  )

export const AttachPullRequestTree = Mount.makeStream(
  "AttachPullRequestTree",
  {
    args: {
      files: Schema.Array(TreeFile),
      selected: Schema.NullOr(Schema.String),
    },
  },
  (node: HTMLElement, initial, changes) =>
    Stream.callback<string>(
      Effect.fn("PullRequests.attachTree")(function* (queue) {
        let paths = JSON.stringify(initial.files.map((file) => file.path))
        let filePaths = new Set(initial.files.map((file) => file.path))
        let selected = initial.selected
        const tree = yield* Effect.acquireRelease(
          Effect.sync(
            () =>
              new FileTree({
                paths: initial.files.map((file) => file.path),
                initialExpansion: "open",
                initialSelectedPaths:
                  initial.selected === null ? [] : [initial.selected],
                icons: "minimal",
                density: "compact",
                gitStatus: initial.files.map((file) => ({
                  path: file.path,
                  status: gitStatus(file.status),
                })),
                onSelectionChange: (selection) => {
                  const path = selection[0]
                  if (
                    path !== undefined &&
                    path !== selected &&
                    filePaths.has(path)
                  ) {
                    selected = path
                    Queue.offerUnsafe(queue, path)
                  }
                },
              }),
          ),
          (tree) => Effect.sync(() => tree.cleanUp()),
        )
        tree.render({ containerWrapper: node })
        yield* Stream.runForEach(changes, (current) =>
          Effect.sync(() => {
            const nextPaths = JSON.stringify(
              current.files.map((file) => file.path),
            )
            if (paths !== nextPaths) {
              filePaths = new Set(current.files.map((file) => file.path))
              tree.resetPaths(current.files.map((file) => file.path))
              tree.setGitStatus(
                current.files.map((file) => ({
                  path: file.path,
                  status: gitStatus(file.status),
                })),
              )
              paths = nextPaths
            }
            selected = current.selected
            if (selected !== null) tree.getItem(selected)?.select()
          }),
        ).pipe(Effect.forkScoped)
      }),
      { bufferSize: 1, strategy: "sliding" },
    ),
)

export const RenderPullRequestDiff = Mount.make(
  "RenderPullRequestDiff",
  { args: { file: FileChange, layout: Schema.Literals(["split", "unified"]) } },
  (node: HTMLElement, _initial, changes) =>
    Effect.gen(function* () {
      let renderer: FileDiff | undefined
      yield* Effect.addFinalizer(() => Effect.sync(() => renderer?.cleanUp()))
      yield* Stream.runForEach(changes, ({ file, layout }) =>
        Effect.sync(() => {
          renderer?.cleanUp()
          renderer = undefined
          node.replaceChildren()
          if (file.patch === null) {
            node.textContent =
              "GitHub did not provide a text patch for this file. It may be binary, unchanged or too large. Open the pull request on GitHub for the original."
            return
          }
          if (file.patch.length > 256 * 1024) {
            node.textContent =
              "This file exceeds the safe diff preview size. Open the pull request on GitHub."
            return
          }
          try {
            const before =
              file.status === "added"
                ? "/dev/null"
                : JSON.stringify(`a/${file.previousPath ?? file.path}`)
            const after =
              file.status === "removed"
                ? "/dev/null"
                : JSON.stringify(`b/${file.path}`)
            const patch = `diff --git ${JSON.stringify(`a/${file.previousPath ?? file.path}`)} ${JSON.stringify(`b/${file.path}`)}\n--- ${before}\n+++ ${after}\n${file.patch}\n`
            const metadata = parsePatchFiles(patch)[0]?.files[0]
            if (metadata === undefined) {
              node.textContent =
                "No text hunks were provided. Open the pull request on GitHub to inspect this change."
              return
            }
            renderer = new FileDiff({
              theme: "pierre-light",
              preferredHighlighter: "shiki-js",
              diffStyle: layout,
              overflow: "scroll",
            })
            renderer.render({ fileDiff: metadata, containerWrapper: node })
          } catch {
            renderer?.cleanUp()
            renderer = undefined
            node.replaceChildren()
            node.textContent =
              "This patch could not be rendered safely. Open the pull request on GitHub."
          }
        }),
      )
      return Component.noop
    }),
)
