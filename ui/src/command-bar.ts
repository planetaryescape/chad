import { Effect, Stream } from "effect"
import {
  commands,
  currentPanel,
  visible,
  type Command,
} from "./command-actions.ts"

export const installCommandBar = (document: Document) => {
  const listeners = new AbortController()
  const options = { signal: listeners.signal }
  const overlay = document.createElement("dialog")
  overlay.className = "command-bar"
  overlay.setAttribute("aria-label", "Command bar")
  const panel = document.createElement("div")
  panel.className = "command-panel"
  const input = document.createElement("input")
  input.type = "text"
  input.placeholder = "Type a command or search"
  input.autocomplete = "off"
  input.spellcheck = false
  input.setAttribute("role", "combobox")
  input.setAttribute("aria-label", "Command")
  input.setAttribute("aria-expanded", "true")
  input.setAttribute("aria-controls", "command-list")
  input.setAttribute("aria-autocomplete", "list")
  const list = document.createElement("ul")
  list.id = "command-list"
  list.setAttribute("role", "listbox")
  const status = document.createElement("p")
  status.className = "command-status"
  status.setAttribute("role", "status")
  panel.append(input, list, status)
  overlay.append(panel)
  let shown: ReadonlyArray<Command> = []
  let active = 0
  let opener: HTMLElement | null = null

  const reset = () => {
    shown = []
    list.replaceChildren()
    status.textContent = ""
    input.value = ""
    input.removeAttribute("aria-activedescendant")
  }
  const close = () => {
    if (overlay.open) overlay.close()
    reset()
    if (opener !== null && visible(opener)) opener.focus()
    opener = null
  }
  const execute = (index: number) => {
    const command = shown[index]
    close()
    command?.run()
  }
  const syncSelection = () => {
    const items = list.querySelectorAll<HTMLLIElement>("[role='option']")
    items.forEach((item, index) => {
      item.setAttribute("aria-selected", String(index === active))
    })
    if (shown.length === 0) {
      input.removeAttribute("aria-activedescendant")
    } else {
      input.setAttribute("aria-activedescendant", `command-${active}`)
      items[active]?.scrollIntoView({ block: "nearest" })
    }
  }
  const render = () => {
    shown = commands(document, input.value)
    active = Math.min(active, Math.max(0, shown.length - 1))
    list.replaceChildren(
      ...shown.map((command, index) => {
        const item = document.createElement("li")
        item.id = `command-${index}`
        item.setAttribute("role", "option")
        item.setAttribute("aria-selected", String(index === active))
        const label = document.createElement("span")
        label.textContent = command.label
        const hint = document.createElement("span")
        hint.className = "command-hint"
        hint.textContent = command.hint
        item.append(label, hint)
        item.addEventListener("mousemove", () => {
          if (active === index) return
          active = index
          syncSelection()
        })
        item.addEventListener("click", () => execute(index))
        return item
      }),
    )
    if (shown.length === 0) {
      const empty = document.createElement("li")
      empty.className = "command-empty"
      empty.textContent = "No matching commands"
      list.append(empty)
      input.removeAttribute("aria-activedescendant")
    } else {
      syncSelection()
    }
  }
  const describeStatus = () => {
    const section =
      document.querySelector(".sidebar nav .selected")?.textContent?.trim() ??
      ""
    const messages = [
      ...(currentPanel(document)?.querySelectorAll<HTMLElement>(
        "[role='alert'], [role='status'], .warning, .notice",
      ) ?? []),
    ].filter(visible)
    const unique = [
      ...new Set(
        messages
          .map((element) => element.textContent?.trim() ?? "")
          .filter(
            (text) => text !== "" && !/^(Activity|Sentry) page \d+$/.test(text),
          ),
      ),
    ]
    status.textContent =
      unique.length === 0
        ? `${section} · up to date`
        : `${section} · ${unique.join(" · ")}`
    status.classList.toggle(
      "has-issue",
      messages.some((element) => element.matches("[role='alert'], .warning")),
    )
  }
  const open = () => {
    if (overlay.open) return
    opener =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null
    input.value = ""
    active = 0
    describeStatus()
    render()
    overlay.showModal()
    input.focus()
  }
  input.addEventListener(
    "input",
    () => {
      active = 0
      render()
    },
    options,
  )
  input.addEventListener(
    "keydown",
    (event) => {
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault()
        const step = event.key === "ArrowDown" ? 1 : -1
        active = (active + step + shown.length) % Math.max(1, shown.length)
        syncSelection()
      } else if (event.key === "Enter") {
        event.preventDefault()
        execute(active)
      }
    },
    options,
  )
  overlay.addEventListener(
    "cancel",
    (event) => {
      event.preventDefault()
      close()
    },
    options,
  )
  overlay.addEventListener(
    "keydown",
    (event) => {
      if (event.key === "Tab") {
        event.preventDefault()
        input.focus()
      }
    },
    options,
  )
  overlay.addEventListener(
    "close",
    () => {
      if (!overlay.open) reset()
    },
    options,
  )
  overlay.addEventListener(
    "mousedown",
    (event) => {
      if (event.target === overlay) {
        event.preventDefault()
        close()
      }
    },
    options,
  )
  document.addEventListener(
    "keydown",
    (event) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault()
        if (overlay.open) close()
        else open()
        return
      }
      if (
        event.key === "/" &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey &&
        !overlay.open
      ) {
        const target = event.target
        if (
          target instanceof HTMLElement &&
          (target.matches("input, textarea, select") ||
            target.isContentEditable)
        ) {
          return
        }
        const search = [
          ...(currentPanel(document)?.querySelectorAll<HTMLInputElement>(
            "input[type='search']",
          ) ?? []),
        ].find((element) => visible(element) && !element.disabled)
        if (search !== undefined) {
          event.preventDefault()
          search.focus()
          search.select()
        }
      }
    },
    options,
  )
  document.addEventListener(
    "click",
    (event) => {
      if (
        event.target instanceof Element &&
        event.target.closest(".command-trigger") !== null
      )
        open()
    },
    options,
  )
  document.body.append(overlay)
  return () => {
    close()
    listeners.abort()
    overlay.remove()
  }
}

export const commandBar = Stream.callback<never>(
  Effect.fnUntraced(function* () {
    if (typeof document === "undefined") return
    yield* Effect.acquireRelease(
      Effect.sync(() => installCommandBar(document)),
      (dispose) => Effect.sync(dispose),
    )
  }),
)
