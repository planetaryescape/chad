import { expect, test } from "bun:test"
import { Effect } from "effect"
import { acknowledgeCaptures, readStore, saveStore } from "./native"

test("native failures expose fixed categories without response contents", async () => {
  const start = Object.getOwnPropertyDescriptor(globalThis, "__suServiceStart")
  const stop = Object.getOwnPropertyDescriptor(globalThis, "__suServiceStop")
  let event = "error"
  let payload = "private transcript and native error"
  Reflect.set(
    globalThis,
    "__suServiceStart",
    (
      _name: string,
      _input: string,
      receive: (event: string, payload: string) => void,
    ) => {
      receive(event, payload)
      return 1
    },
  )
  Reflect.set(globalThis, "__suServiceStop", () => {})
  try {
    const save = await Effect.runPromise(
      Effect.flip(saveStore({ json: "{}", expectedJson: "{}", saveId: 7 })),
    )
    expect([save._tag, save.operation, save.category]).toEqual([
      "MobileNativeFailure",
      "save",
      "bridge",
    ])
    expect(save.message).not.toContain(payload)

    event = "result"
    payload = JSON.stringify({
      saved: "private transcript",
      saveId: 7,
      captures: [],
    })
    const invalid = await Effect.runPromise(
      Effect.flip(saveStore({ json: "{}", expectedJson: "{}", saveId: 7 })),
    )
    expect([invalid.operation, invalid.category]).toEqual([
      "save",
      "invalid-response",
    ])
    expect(invalid.message).not.toContain("private transcript")

    const ack = await Effect.runPromise(
      Effect.flip(acknowledgeCaptures({ captures: [] })),
    )
    expect([ack.operation, ack.category]).toEqual(["ack", "invalid-response"])
    const read = await Effect.runPromise(Effect.flip(readStore()))
    expect([read.operation, read.category]).toEqual([
      "read",
      "invalid-response",
    ])
  } finally {
    if (start) Object.defineProperty(globalThis, "__suServiceStart", start)
    else Reflect.deleteProperty(globalThis, "__suServiceStart")
    if (stop) Object.defineProperty(globalThis, "__suServiceStop", stop)
    else Reflect.deleteProperty(globalThis, "__suServiceStop")
  }
})
