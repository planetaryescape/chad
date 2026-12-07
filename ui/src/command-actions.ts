export interface Command {
  readonly label: string
  readonly hint: string
  readonly run: () => void
}

export const visible = (element: HTMLElement) =>
  element.isConnected &&
  element.closest("[hidden], [inert]") === null &&
  element.getClientRects().length > 0 &&
  element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })

const available = (element: HTMLElement) =>
  element.isConnected && element.closest("[hidden], [inert]") === null

export const currentPanel = (document: Document) =>
  document.querySelector<HTMLElement>(
    "#workspace > :not(.topbar, [hidden]) > *",
  ) ?? undefined

const currentSection = (document: Document) =>
  document.querySelector(".sidebar nav .selected")?.textContent?.trim() ?? ""

const safeActions = new Set([
  "New task",
  "New note",
  "New project",
  "Board",
  "List",
  "Refresh tasks",
  "Refresh notes",
  "Refresh catalog",
  "Refresh activity",
  "Refresh host",
  "Refresh Sentry",
])

export const commands = (
  document: Document,
  query: string,
): ReadonlyArray<Command> => {
  const panel = currentPanel(document)
  const section = currentSection(document)
  const pageActions = [
    ...(panel?.querySelectorAll<HTMLButtonElement>(
      "button[type='button']:not(:disabled)",
    ) ?? []),
  ]
    .filter(
      (button) =>
        available(button) &&
        safeActions.has(button.textContent?.trim() ?? "") &&
        button.closest(
          "article, li, form, .batch-bar, .task-column, .confirmation",
        ) === null,
    )
    .map((button) => ({
      label: button.textContent?.trim() ?? "",
      hint: section,
      run: () => {
        if (
          currentPanel(document) === panel &&
          available(button) &&
          !button.disabled
        )
          button.click()
      },
    }))
  const navigation = [
    ...document.querySelectorAll<HTMLButtonElement>(
      ".sidebar nav button:not(.selected):not(:disabled)",
    ),
  ]
    .filter(visible)
    .map((button) => ({
      label: `Go to ${button.textContent?.trim() ?? ""}`,
      hint: "Navigate",
      run: () => {
        if (visible(button) && !button.disabled) button.click()
      },
    }))
  const needle = query.trim()
  const matching = [...pageActions, ...navigation].filter((command) =>
    command.label.toLowerCase().includes(needle.toLowerCase()),
  )
  const input = [
    ...(panel?.querySelectorAll<HTMLInputElement>(
      "input[type='search'], .catalog-filters input[aria-label='Search catalog']",
    ) ?? []),
  ].find((input) => visible(input) && !input.disabled)
  if (input === undefined || needle === "") return matching
  return [
    ...matching,
    {
      label: `Search ${section.toLowerCase()} for “${needle}”`,
      hint: "Search",
      run: () => {
        if (
          currentPanel(document) !== panel ||
          !visible(input) ||
          input.disabled
        )
          return
        input.value = needle
        input.dispatchEvent(new Event("input", { bubbles: true }))
        if (
          input.form?.matches(
            "[aria-label='Note filters'], [aria-label='Catalog filters']",
          )
        )
          input.form.requestSubmit()
        input.focus()
      },
    },
  ]
}
