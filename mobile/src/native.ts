import { defineNativeView } from "effect-swiftui"
import { defineNativeService } from "effect-swiftui/service"
import type { NoteRow, Reminder } from "./view"

export const Root = <Event>() =>
  defineNativeView<
    {
      reminders: ReadonlyArray<Reminder>
      completed: ReadonlyArray<Reminder>
      notes: ReadonlyArray<NoteRow>
      error: string
      loaded: boolean
    },
    Event
  >("Root")

export const StoreBridge = defineNativeView<
  Record<string, never>,
  { json: string }
>("StoreBridge")

export const saveStore = defineNativeService<
  { json: string },
  { saved: boolean }
>("SaveStore")
