import { defineNativeView } from "effect-swiftui"
import { defineNativeService } from "effect-swiftui/service"
import type { Row } from "./rows"

export type ListKind = "open" | "done" | "notes"

export const ReminderList = defineNativeView<
  { kind: ListKind; rows: ReadonlyArray<Row> },
  { action: string; id: string }
>("ReminderList")

export const StoreBridge = defineNativeView<
  Record<string, never>,
  { json: string }
>("StoreBridge")

export const saveStore = defineNativeService<
  { json: string },
  { saved: boolean }
>("SaveStore")
