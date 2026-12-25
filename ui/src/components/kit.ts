import { UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import {
  Autocomplete,
  AutocompleteItem,
  Checkbox,
  Select,
  SelectItem,
  ToggleGroup,
} from "@effect/ui-kit"
import { Schema } from "effect"
import "./kit.css"

const SelectEvents = UiSchema.TaggedEnum({
  Picked: { value: Schema.String },
})

const SelectMessage = UiSchema.TaggedEnum({
  Opened: {},
  Closed: {},
  Picked: { value: Schema.String },
})

export const AppSelect = Html.component({
  name: "AppSelect",
  props: Schema.Struct({
    value: Schema.String,
    items: Schema.Array(SelectItem),
    placeholder: Schema.optionalKey(Schema.String),
    label: Schema.optionalKey(Schema.String),
    ariaLabel: Schema.optionalKey(Schema.String),
    disabled: Schema.optionalKey(Schema.Boolean),
    compact: Schema.optionalKey(Schema.Boolean),
    name: Schema.optionalKey(Schema.String),
  }),
  model: Schema.Struct({
    open: Schema.Boolean,
  }),
  message: SelectMessage,
  events: SelectEvents,
}).make({
  init: () => ({ open: false }),
  update: {
    Opened: ($) => ($.props.disabled ? $.model : $.evolve({ open: true })),
    Closed: ($) => $.evolve({ open: false }),
    Picked: ($, { value }) =>
      $.evolve({ open: false }).emit(SelectEvents.Picked({ value })),
  },
  view: (h, model) => {
    const props = h.props
    return Select(h, {
      props: {
        open: model.open,
        value: props.value,
        items: props.items,
        ...(props.placeholder !== undefined
          ? { placeholder: props.placeholder }
          : {}),
        ...(props.disabled !== undefined ? { disabled: props.disabled } : {}),
        ...(props.name !== undefined ? { name: props.name } : {}),
        alignItemWithTrigger: false,
        side: "bottom",
        align: "start",
        sideOffset: 4,
      },
      onEmit: {
        RequestedOpen: () => SelectMessage.Opened(),
        RequestedClose: () => SelectMessage.Closed(),
        Picked: ({ value }) =>
          typeof value === "string"
            ? SelectMessage.Picked({ value })
            : undefined,
        Settled: () => undefined,
      },
      view: (select) => {
        const triggerBase = select.trigger(
          h.button.class(
            props.compact
              ? "kit-select-trigger is-compact"
              : "kit-select-trigger",
          ),
        )
        const trigger =
          props.ariaLabel !== undefined
            ? triggerBase.attr("aria-label", props.ariaLabel)
            : triggerBase
        return h.div
          .class(props.compact ? "kit-select is-compact" : "kit-select")
          .children(
            props.label !== undefined &&
              select
                .label(h.div.class("kit-select-label"))
                .children(props.label),
            trigger.children(
              select.value(h.span.class("kit-select-value")),
              select.icon(h.span.class("kit-select-icon")).children("▾"),
            ),
            select.positioner(h.div.class("kit-select-positioner")).children(
              select.popup(h.div.class("kit-select-popup")).children(
                props.items.map((item) =>
                  select
                    .item({
                      element: h.div.class("kit-select-item"),
                      value: item.value,
                    })
                    .children(
                      select
                        .itemText(h.div.class("kit-select-item-text"))
                        .children(item.label),
                      select
                        .itemIndicator({
                          element: h.span.class("kit-select-check"),
                          value: item.value,
                        })
                        ?.children("✓"),
                    ),
                ),
              ),
            ),
          )
      },
    })
  },
})

export const AppToggleGroup = <M, V extends string>(
  h: Html.H<M>,
  options: {
    readonly key: string
    readonly value: V
    readonly items: ReadonlyArray<{ readonly value: V; readonly label: string }>
    readonly ariaLabel: string
    readonly className?: string
    readonly disabled?: boolean
    readonly onChange: (value: V) => M
  },
) =>
  ToggleGroup(h, {
    key: options.key,
    props: {
      value: [options.value],
      items: options.items.map(({ value }) => ({ value })),
      ...(options.disabled !== undefined ? { disabled: options.disabled } : {}),
    },
    onEmit: {
      Toggled: ({ value }) => {
        const next = value[0]
        if (next === undefined || next === options.value) return undefined
        const match = options.items.find((item) => item.value === next)
        return match === undefined ? undefined : options.onChange(match.value)
      },
    },
    view: (group) =>
      group
        .root(
          h.div.class(
            options.className
              ? `kit-toggle-group ${options.className}`
              : "kit-toggle-group",
          ),
        )
        .attr("aria-label", options.ariaLabel)
        .children(
          options.items.map((item) =>
            group
              .item({
                element: h.button.class("kit-toggle-item"),
                value: item.value,
              })
              .children(item.label),
          ),
        ),
  })

export const AppCheckbox = <M>(
  h: Html.H<M>,
  options: {
    readonly key: string
    readonly checked: boolean
    readonly disabled?: boolean
    readonly ariaLabel: string
    readonly onToggle: () => M
  },
) =>
  Checkbox(h, {
    key: options.key,
    props: {
      checked: options.checked,
      ...(options.disabled !== undefined ? { disabled: options.disabled } : {}),
    },
    onEmit: {
      Toggled: () => options.onToggle(),
    },
    view: (checkbox) =>
      checkbox
        .root(h.button.class("kit-checkbox"))
        .attr("aria-label", options.ariaLabel)
        .children(
          checkbox
            .indicator(h.span.class("kit-checkbox-indicator"))
            .children(checkbox.checked ? "✓" : ""),
        ),
  })

const AutocompleteEvents = UiSchema.TaggedEnum({
  Updated: { value: Schema.String, picked: Schema.Boolean },
})

const AutocompleteMessage = UiSchema.TaggedEnum({
  Opened: {},
  Closed: {},
  Updated: { value: Schema.String, picked: Schema.Boolean },
})

export const AppAutocomplete = Html.component({
  name: "AppAutocomplete",
  props: Schema.Struct({
    value: Schema.String,
    items: Schema.Array(AutocompleteItem),
    label: Schema.optionalKey(Schema.String),
    ariaLabel: Schema.optionalKey(Schema.String),
    placeholder: Schema.optionalKey(Schema.String),
    emptyText: Schema.optionalKey(Schema.String),
    maxLength: Schema.optionalKey(Schema.Int),
    invalid: Schema.optionalKey(Schema.Boolean),
    disabled: Schema.optionalKey(Schema.Boolean),
  }),
  model: Schema.Struct({
    open: Schema.Boolean,
  }),
  message: AutocompleteMessage,
  events: AutocompleteEvents,
}).make({
  init: () => ({ open: false }),
  update: {
    Opened: ($) => ($.props.disabled ? $.model : $.evolve({ open: true })),
    Closed: ($) => $.evolve({ open: false }),
    Updated: ($, { value, picked }) =>
      $.evolve({ open: picked ? false : $.model.open }).emit(
        AutocompleteEvents.Updated({ value, picked }),
      ),
  },
  view: (h, model) => {
    const props = h.props
    return Autocomplete(h, {
      props: {
        open: model.open,
        value: props.value,
        items: props.items,
        ...(props.disabled !== undefined ? { disabled: props.disabled } : {}),
        openOnInputClick: true,
        autoHighlight: true,
        side: "bottom",
        align: "start",
        sideOffset: 4,
      },
      onEmit: {
        RequestedOpen: () => AutocompleteMessage.Opened(),
        RequestedClose: () => AutocompleteMessage.Closed(),
        Updated: ({ value, reason }) =>
          AutocompleteMessage.Updated({
            value,
            picked:
              reason === "item-press" ||
              reason === "clear-press" ||
              reason === "input-clear",
          }),
        Highlighted: () => undefined,
        Settled: () => undefined,
      },
      view: (autocomplete) => {
        const inputLabel = props.ariaLabel ?? props.label
        let input = autocomplete.input(h.input.class("kit-combobox-input"))
        if (inputLabel !== undefined)
          input = input.attr("aria-label", inputLabel)
        if (props.placeholder !== undefined)
          input = input.attr("placeholder", props.placeholder)
        if (props.maxLength !== undefined)
          input = input.attr("maxlength", String(props.maxLength))
        if (props.invalid !== undefined)
          input = input.attr("aria-invalid", String(props.invalid))
        let list = autocomplete.list(h.div.class("kit-combobox-list"))
        if (inputLabel !== undefined)
          list = list.attr("aria-label", `${inputLabel} options`)
        return h.div.class("kit-combobox").children(
          props.label !== undefined &&
            h.div.class("kit-select-label").children(props.label),
          autocomplete.inputGroup(h.div.class("kit-combobox-group")).children(
            input,
            autocomplete
              .clear({
                element: h.button
                  .class("kit-combobox-clear")
                  .attr("aria-label", "Clear"),
              })
              ?.children("×"),
            autocomplete
              .trigger(
                h.button
                  .class("kit-combobox-trigger")
                  .attr("aria-label", "Toggle options"),
              )
              .children(
                autocomplete
                  .icon(h.span.class("kit-select-icon"))
                  .children("▾"),
              ),
          ),
          autocomplete
            .positioner(h.div.class("kit-select-positioner"))
            .children(
              autocomplete.popup(h.div.class("kit-select-popup")).children(
                autocomplete
                  .empty(h.div.class("kit-combobox-empty"))
                  .children(props.emptyText ?? "No matching options"),
                list.children(
                  autocomplete.items.map(({ label, value }) =>
                    autocomplete
                      .item({
                        element: h.div.class("kit-select-item"),
                        value,
                      })
                      .children(
                        h.span.class("kit-select-item-text").children(label),
                        props.value === value &&
                          h.span.class("kit-select-check").children("✓"),
                      ),
                  ),
                ),
              ),
            ),
        )
      },
    })
  },
})
