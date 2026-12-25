import { UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Checkbox, Select, SelectItem, ToggleGroup } from "@effect/ui-kit"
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
