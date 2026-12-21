import { Router } from "@effect/ui"
import { BrowserHost, BrowserRouter } from "@effect/ui/html"
import { Effect, Exit, Layer, Scope } from "effect"
import { FetchHttpClient } from "effect/http"
import { App } from "../src/app.ts"
import { AppRoute } from "../src/routes.ts"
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
      BrowserHost.mount(App, Router.props(AppRoute), root).pipe(
        Layer.provide(
          Layer.mergeAll(
            FetchHttpClient.layer,
            BrowserRouter.layer({ routes: AppRoute }),
          ),
        ),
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
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
    })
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
      /^(Go to |Search |New task$|New note$|New project$|Board$|List$|Refresh (tasks|notes|catalog|activity|host|Sentry)$)/.test(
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

export const verifyHealthyRefresh = async (
  observe: () => Promise<
    ReadonlyArray<{
      readonly method: string
      readonly path: string
    }>
  >,
) => {
  const sections = [
    { name: "Tasks", refresh: "Refresh tasks", paths: ["/api/todos"] },
    { name: "Notes", refresh: "Refresh notes", paths: ["/api/notes"] },
    {
      name: "Catalog",
      refresh: "Refresh catalog",
      paths: ["/api/catalog", "/api/catalog/query"],
    },
    { name: "Activity", refresh: "Refresh activity", paths: ["/api/activity"] },
    { name: "Host", refresh: "Refresh host", paths: ["/api/host"] },
    { name: "Sentry", refresh: "Refresh Sentry", paths: ["/api/sentry"] },
  ]
  const panel = () =>
    document.querySelector<HTMLElement>(
      "#workspace > div:not([hidden]) > section",
    )
  const button = (label: string) =>
    [...(panel()?.querySelectorAll<HTMLButtonElement>("button") ?? [])].find(
      (element) => element.textContent?.trim() === label,
    )
  const evidence: Array<{
    readonly section: string
    readonly hidden: boolean
    readonly commands: ReadonlyArray<string>
    readonly requests: ReadonlyArray<{
      readonly method: string
      readonly path: string
    }>
  }> = []
  for (const section of sections) {
    const navigation = [
      ...document.querySelectorAll<HTMLAnchorElement>(".sidebar nav a"),
    ].find((element) => element.textContent?.trim() === section.name)
    if (navigation === undefined)
      throw new Error(`Missing ${section.name} navigation`)
    navigation.click()
    await rendered(
      () =>
        document
          .querySelector(".sidebar nav .selected")
          ?.textContent?.trim() === section.name &&
        button(section.refresh)?.disabled === false &&
        (section.name !== "Catalog" ||
          panel()?.querySelector(".catalog-results") !== null),
    )
    const refresh = button(section.refresh)
    if (refresh === undefined) throw new Error(`Missing ${section.refresh}`)
    assert(!refresh.checkVisibility(), `${section.refresh} is not CSS-hidden`)
    if (section.name === "Tasks") {
      const selection = panel()?.querySelector<HTMLInputElement>(
        "input[type=checkbox]",
      )
      if (selection === undefined || selection === null)
        throw new Error("Fixture needs one selectable task")
      selection.click()
      await rendered(() => button("Complete selected")?.disabled === false)
      button("Complete selected")?.click()
      await rendered(() => panel()?.querySelector(".confirmation") !== null)
      assert(
        button("Confirm change")?.disabled === false,
        "Confirmation was not prepared",
      )
    }
    const before = await observe()
    assert(shortcut(), "Mounted shortcut was not handled")
    const labels = verifyPaletteSafety()
    assert(
      JSON.stringify(labels.filter((label) => label.startsWith("Refresh "))) ===
        JSON.stringify([section.refresh]),
      `${section.name} discovered another panel's refresh`,
    )
    const option = [
      ...document.querySelectorAll<HTMLElement>("#command-list [role=option]"),
    ].find(
      (element) => element.firstElementChild?.textContent === section.refresh,
    )
    if (option === undefined)
      throw new Error(`Missing command ${section.refresh}`)
    option.click()
    await rendered(() => button(section.refresh)?.disabled === true)
    await rendered(() => button(section.refresh)?.disabled === false)
    assert(panel()?.querySelector("[role=alert]") === null, "Refresh failed")
    const after = await observe()
    const requests = after.slice(before.length)
    assert(
      requests.length === section.paths.length &&
        section.paths.every(
          (path) =>
            requests.filter((request) => request.path === path).length === 1,
        ),
      `${section.refresh} did not dispatch exactly one selected-panel read`,
    )
    evidence.push({
      section: section.name,
      hidden: true,
      commands: labels,
      requests,
    })
  }
  const mutations = (await observe()).filter(
    (request) =>
      request.method !== "GET" &&
      request.path !== "/api/catalog/query" &&
      request.path !== "/api/catalog/neighborhood",
  )
  assert(mutations.length === 0, "Browser scenario submitted a mutation")
  return { evidence, mutations: mutations.length, confirmationExcluded: true }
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
  document.querySelector<HTMLAnchorElement>(".sidebar nav a")?.focus()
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
