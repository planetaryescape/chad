import { expect, test } from "bun:test"
import { ChadMobile, Message } from "./app"

const empty = `{"items":[],"notes":[]}`

const modelOf = (
  next:
    ReturnType<typeof ChadMobile.update> | ReturnType<typeof ChadMobile.init>,
) => ("model" in next ? next.model : next)

const commandsOf = (next: ReturnType<typeof ChadMobile.update>) =>
  "commands" in next ? next.commands : []

test("a corrupt refresh blocks edits until a later valid load", () => {
  const initial = modelOf(ChadMobile.init({}))
  const loaded = modelOf(
    ChadMobile.update(initial, Message.Loaded({ json: empty }), {}),
  )
  expect(loaded.loaded).toBe(true)

  const corrupt = modelOf(
    ChadMobile.update(loaded, Message.Loaded({ json: "not json" }), {}),
  )
  expect(corrupt.loaded).toBe(false)
  expect(corrupt.error).toContain("could not be read")

  const edits = [
    Message.Add({ id: "blocked", title: "blocked", slot: "next" }),
    Message.Toggle({ id: "existing" }),
    Message.Delete({ id: "existing" }),
    Message.Rename({ id: "existing", title: "changed" }),
    Message.AddNote({ id: "note" }),
    Message.EditNote({ id: "note", title: "changed", body: "changed" }),
  ]
  for (const edit of edits) {
    const blocked = ChadMobile.update(corrupt, edit, {})
    expect(commandsOf(blocked)).toHaveLength(0)
    expect(modelOf(blocked).store).toEqual(corrupt.store)
    expect(modelOf(blocked).saveSeq).toBe(corrupt.saveSeq)
  }

  const recovered = modelOf(
    ChadMobile.update(corrupt, Message.Loaded({ json: empty }), {}),
  )
  expect(recovered.loaded).toBe(true)
  expect(recovered.error).toBe("")
})

test("capture cleanup failure records saved progress and allows reload", () => {
  const initial = modelOf(ChadMobile.init({}))
  const loaded = modelOf(
    ChadMobile.update(initial, Message.Loaded({ json: empty }), {}),
  )
  const added = ChadMobile.update(
    loaded,
    Message.Add({ id: "capture-1", title: "call mom", slot: "next" }),
    {},
  )
  const addedModel = modelOf(added)
  expect(commandsOf(added)).toHaveLength(1)
  expect(addedModel.saveSeq).toBe(1)

  const ackFailed = modelOf(
    ChadMobile.update(
      addedModel,
      Message.CaptureAckFailed({ saveId: 1, reason: "disk full" }),
      {},
    ),
  )
  expect(ackFailed.savedSeq).toBe(1)
  expect(ackFailed.error).toContain("could not be cleared")

  const reloaded = modelOf(
    ChadMobile.update(
      ackFailed,
      Message.Loaded({
        json: `{"items":[{"id":"capture-1","title":"call mom","due":null,"repeat":null,"doneAt":null,"createdAt":1,"noteId":null}],"notes":[]}`,
      }),
      {},
    ),
  )
  expect(reloaded.loaded).toBe(true)
  expect(reloaded.store.items.map((item) => item.id)).toEqual(["capture-1"])
})

test("note capture uses the queued save and replay preserves existing edits", () => {
  const loaded = modelOf(
    ChadMobile.update(
      modelOf(ChadMobile.init({})),
      Message.Loaded({ json: empty }),
      {},
    ),
  )
  const first = ChadMobile.update(
    loaded,
    Message.CaptureNote({ id: "voice-note", title: "", body: "Captured" }),
    {},
  )
  expect(commandsOf(first)).toHaveLength(1)
  expect(commandsOf(first)).toEqual([
    expect.objectContaining({
      args: expect.objectContaining({
        voice: { id: "voice-note", kind: "note" },
      }),
    }),
  ])
  const edited = modelOf(first)
  const replay = ChadMobile.update(
    {
      ...edited,
      store: {
        ...edited.store,
        notes: [
          { id: "voice-note", title: "Edited", body: "Kept", updatedAt: 1 },
        ],
      },
    },
    Message.CaptureNote({ id: "voice-note", title: "", body: "Captured" }),
    {},
  )
  expect(modelOf(replay).store.notes[0]?.body).toBe("Kept")
  expect(commandsOf(replay)).toEqual([
    expect.objectContaining({
      args: expect.objectContaining({
        voice: { id: "voice-note", kind: "note" },
      }),
    }),
  ])
})

test("voice reload requires drained failures and never discards unrelated edits", () => {
  const loaded = modelOf(
    ChadMobile.update(
      modelOf(ChadMobile.init({})),
      Message.Loaded({ json: empty }),
      {},
    ),
  )
  const voice = modelOf(
    ChadMobile.update(
      loaded,
      Message.VoiceReminder({ id: "voice", title: "Call", slot: "next" }),
      {},
    ),
  )
  const failed = modelOf(
    ChadMobile.update(
      voice,
      Message.SaveFailed({ saveId: 1, reason: "changed" }),
      {},
    ),
  )
  const reload = ChadMobile.update(failed, Message.ReloadVoice(), {})
  expect(commandsOf(reload)).toHaveLength(1)
  const refreshed = modelOf(
    ChadMobile.update(
      modelOf(reload),
      Message.VoiceReloaded({ saveId: 1, json: empty }),
      {},
    ),
  )
  expect(refreshed.store.items).toEqual([])
  expect(refreshed.captureRetry).toBe(1)

  const unrelated = modelOf(
    ChadMobile.update(
      loaded,
      Message.Add({ id: "other", title: "Other", slot: "next" }),
      {},
    ),
  )
  const both = modelOf(
    ChadMobile.update(
      unrelated,
      Message.VoiceReminder({ id: "voice", title: "Call", slot: "next" }),
      {},
    ),
  )
  const firstFailed = modelOf(
    ChadMobile.update(
      both,
      Message.SaveFailed({ saveId: 1, reason: "changed" }),
      {},
    ),
  )
  const bothFailed = modelOf(
    ChadMobile.update(
      firstFailed,
      Message.SaveFailed({ saveId: 2, reason: "changed" }),
      {},
    ),
  )
  const blocked = ChadMobile.update(bothFailed, Message.ReloadVoice(), {})
  expect(commandsOf(blocked)).toHaveLength(0)
  expect(modelOf(blocked).store.items.map((item) => item.id)).toEqual([
    "other",
    "voice",
  ])
})

test("stale empty editor cleanup keeps a note with saved voice text", () => {
  const loaded = modelOf(
    ChadMobile.update(
      modelOf(ChadMobile.init({})),
      Message.Loaded({ json: empty }),
      {},
    ),
  )
  const added = modelOf(
    ChadMobile.update(loaded, Message.AddNote({ id: "note" }), {}),
  )
  const appended = modelOf(
    ChadMobile.update(
      added,
      Message.AppendVoiceNote({
        id: "voice",
        noteId: "note",
        expectedTitle: "",
        expectedBody: "",
        body: "Saved voice",
      }),
      {},
    ),
  )
  const staleDelete = ChadMobile.update(
    appended,
    Message.DeleteNote({ id: "note", onlyIfEmpty: true }),
    {},
  )
  expect(commandsOf(staleDelete)).toHaveLength(0)
  expect(modelOf(staleDelete).store.notes[0]?.body).toBe("Saved voice")

  const explicitDelete = ChadMobile.update(
    appended,
    Message.DeleteNote({ id: "note" }),
    {},
  )
  expect(commandsOf(explicitDelete)).toHaveLength(1)
  expect(modelOf(explicitDelete).store.notes).toHaveLength(0)
})

test("phone changes, including lock-screen ones, are sent as sync commands", () => {
  const task = {
    id: "walk",
    title: "walk",
    description: "",
    project: null,
    priority: 0,
    due: null,
    repeat: null,
    status: "todo" as const,
    revision: 2,
    createdAt: 1,
    updatedAt: 1,
    sources: [],
  }
  const sent = (next: ReturnType<typeof ChadMobile.update>) =>
    commandsOf(next).flatMap((command) =>
      "args" in command && command.name === "Enqueue"
        ? (
            command.args as {
              commands: ReadonlyArray<{ payload: { _tag?: string } }>
            }
          ).commands.map(({ payload }) => payload._tag ?? "capture")
        : [],
    )
  const initial = modelOf(ChadMobile.init({}))
  const loaded = modelOf(
    ChadMobile.update(initial, Message.Loaded({ json: empty }), {}),
  )
  const synced = modelOf(
    ChadMobile.update(
      loaded,
      Message.Synced({ tasks: [task], notes: [], rejected: 0, offline: false }),
      {},
    ),
  )
  const saved = modelOf(
    ChadMobile.update(synced, Message.Saved({ saveId: synced.saveSeq }), {}),
  )
  expect(synced.store.items.map(({ id, revision }) => [id, revision])).toEqual([
    ["walk", 2],
  ])
  expect(
    sent(ChadMobile.update(synced, Message.Toggle({ id: "walk" }), {})),
  ).toEqual(["Complete"])
  // Swift marked it done from the lock screen while the app was closed.
  const lockScreen = JSON.stringify({
    items: [{ ...synced.store.items[0], doneAt: 5 }],
    notes: [],
  })
  expect(
    sent(ChadMobile.update(saved, Message.Loaded({ json: lockScreen }), {})),
  ).toEqual(["Complete"])
  // The same change against an older copy is stale and not sent.
  const stale = JSON.stringify({
    items: [{ ...synced.store.items[0], doneAt: 5, revision: 1 }],
    notes: [],
  })
  expect(
    sent(ChadMobile.update(saved, Message.Loaded({ json: stale }), {})),
  ).toEqual([])
})

test("cloud projections carry displaced phone data into the durable recovery save", () => {
  const local = {
    items: [],
    notes: [
      {
        id: "note",
        title: "Phone",
        body: "Only on phone",
        revision: 1,
        updatedAt: 2,
        lastVoiceCaptureId: "voice",
      },
    ],
  }
  const loaded = modelOf(
    ChadMobile.update(
      modelOf(ChadMobile.init({})),
      Message.Loaded({ json: JSON.stringify(local) }),
      {},
    ),
  )
  for (const notes of [
    [],
    [
      {
        id: "note",
        title: "Cloud",
        body: "New cloud version",
        revision: 2,
        state: "active" as const,
        project: null,
        createdAt: 1,
        updatedAt: 3,
      },
    ],
  ]) {
    const next = ChadMobile.update(
      loaded,
      Message.Synced({
        tasks: [],
        notes,
        rejected: 1,
        offline: true,
        recoveryCopies: 2,
      }),
      {},
    )
    expect(commandsOf(next)).toContainEqual(
      expect.objectContaining({
        name: "Save",
        args: expect.objectContaining({ recovery: local }),
      }),
    )
    expect(
      commandsOf(next).some(
        (command) => "name" in command && command.name === "Enqueue",
      ),
    ).toBe(false)
    const model = modelOf(next)
    const saved = modelOf(
      ChadMobile.update(model, Message.Saved({ saveId: model.saveSeq }), {}),
    )
    expect(saved.syncStatus).toBe(model.syncStatus)
    expect(saved.syncStatus).toContain("Offline")
    expect(saved.syncStatus).toContain("Recovery")
  }
})
