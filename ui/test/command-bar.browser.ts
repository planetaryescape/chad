import { BrowserHost } from "@effect/ui/html"
import { Effect, Exit, Layer, Scope } from "effect"
import { FetchHttpClient } from "effect/http"
import { App } from "../src/app.ts"
import "../src/styles/shell.css"
import "../src/styles/projections.css"
import "../src/tasks/board.css"
import "../src/notes/notes.css"
import "../src/catalog/catalog.css"

const assert = (condition: boolean, message: string) => {
  if (!condition) throw new Error(message)
}
const shortcut = () => {
  const event = new KeyboardEvent("keydown", {
    key: "k",
    ctrlKey: true,
    bubbles: true,
    cancelable: true,
  })
  document.dispatchEvent(event)
  return event.defaultPrevented
}
const verifyReleasedListeners = () => {
  assert(!shortcut(), "Disposed root retained its shortcut listener")
  const trigger = document.createElement("button")
  trigger.className = "command-trigger"
  document.body.append(trigger)
  let clickError = false
  const failed = () => {
    clickError = true
  }
  window.addEventListener("error", failed)
  try {
    trigger.click()
    assert(
      !clickError && document.querySelector(".command-bar") === null,
      "Disposed root retained its trigger listener",
    )
  } finally {
    window.removeEventListener("error", failed)
    trigger.remove()
  }
}
const mount = async (root: HTMLElement) => {
  const scope = Effect.runSync(Scope.make())
  await Effect.runPromise(
    Layer.buildWithScope(
      BrowserHost.mount(App, {}, root).pipe(
        Layer.provide(FetchHttpClient.layer),
      ),
      scope,
    ),
  )
  return () => Effect.runPromise(Scope.close(scope, Exit.void))
}
const rendered = (predicate: () => boolean) =>
  new Promise<void>((resolve, reject) => {
    if (predicate()) return resolve()
    const observer = new MutationObserver(() => {
      if (!predicate()) return
      observer.disconnect()
      clearTimeout(timeout)
      resolve()
    })
    const timeout = setTimeout(() => {
      observer.disconnect()
      reject(new Error("Browser host did not settle"))
    }, 5000)
    observer.observe(document.body, { childList: true, subtree: true })
  })

export const verifyScopeLifecycle = async (root: HTMLElement) => {
  assert(
    document.querySelector(".command-bar") === null,
    "Import created an overlay",
  )
  assert(!shortcut(), "Import installed a global shortcut")
  let dispose = await mount(root)
  try {
    await rendered(() => document.querySelectorAll(".command-bar").length === 1)
    assert(shortcut(), "Mounted root did not own its shortcut")
    assert(
      document.querySelector("dialog.command-bar:modal") !== null,
      "Shortcut did not open one native modal",
    )
    await dispose()
    assert(
      document.querySelector(".command-bar") === null,
      "Disposed root retained the overlay",
    )
    verifyReleasedListeners()
    root.replaceChildren()
    dispose = await mount(root)
    await rendered(() => document.querySelectorAll(".command-bar").length === 1)
    assert(shortcut(), "Remounted shortcut was not installed")
    assert(
      document.querySelectorAll("dialog.command-bar:modal").length === 1,
      "Remount duplicated listeners or overlays",
    )
  } finally {
    await dispose()
  }
  assert(
    document.querySelector(".command-bar") === null,
    "Remount cleanup retained the overlay",
  )
  verifyReleasedListeners()
  return { importInert: true, scopedCleanup: true, remountSingle: true }
}

export const verifyPaletteSafety = () => {
  const dialog = document.querySelector("dialog.command-bar")
  assert(
    dialog instanceof HTMLDialogElement && dialog.matches(":modal"),
    "Command bar is not a native modal",
  )
  const labels = [
    ...document.querySelectorAll(
      "#command-list [role=option] > span:first-child",
    ),
  ].map((element) => element.textContent ?? "")
  assert(
    labels.every((label) =>
      /^(Go to |Search |New task$|New note$|New project$|Board$|List$)/.test(
        label,
      ),
    ),
    "Palette discovered a mutation or confirmation control",
  )
  assert(
    !labels
      .filter((label) => !label.startsWith("Search "))
      .some((label) =>
        /confirm|complete|cancel|archive|delete|save|restore|submit/i.test(
          label,
        ),
      ),
    "Palette exposes mutation controls",
  )
  return labels
}

export const verifyRecoveryControl = (section: "tasks" | "notes") => {
  const selector =
    section === "tasks"
      ? ".tasks-panel .toolbar > .actions > button:last-child"
      : ".notes-index > .actions > button:last-child"
  const button = document.querySelector(selector)
  if (!(button instanceof HTMLButtonElement))
    throw new Error("Recovery control is missing")
  assert(
    button.closest("[hidden]") === null &&
      button.checkVisibility({
        checkOpacity: true,
        checkVisibilityCSS: true,
      }),
    "Recovery control is CSS-hidden",
  )
  assert(
    !button.disabled && button.textContent?.startsWith("Refresh") === true,
    "Recovery control is not reachable after a conflict",
  )
  return { section, visible: true, enabled: true }
}

export const verifyModalFocus = () => {
  const dialog = document.querySelector("dialog.command-bar:modal")
  assert(
    dialog !== null && dialog.contains(document.activeElement),
    "Tab escaped the native modal",
  )
  document.querySelector<HTMLButtonElement>(".sidebar nav button")?.focus()
  assert(
    dialog !== null && dialog.contains(document.activeElement),
    "Background is not inert",
  )
  return { tabContained: true, backgroundInert: true }
}

export const verifyClosedDialog = () => {
  const dialog = document.querySelector("dialog.command-bar")
  assert(
    dialog instanceof HTMLDialogElement && !dialog.open,
    "Dialog did not close",
  )
  assert(
    document.activeElement?.matches(".command-trigger") === true,
    "Opener focus was not restored",
  )
  assert(
    document.querySelector("#command-list")?.children.length === 0,
    "Closed dialog retained commands",
  )
  return { closed: true, focusRestored: true, commandsCleared: true }
}
