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
