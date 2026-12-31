import { Option } from "effect"
import { AsyncResult } from "effect/reactivity"
import { retainedResult } from "../lifecycle/refresh.ts"
import { Timestamp } from "../components/timestamp.ts"
import {
  contactState,
  failureText,
  readyNow,
  type PairDetail,
} from "./domain.ts"
import {
  Def,
  Message,
  pairWritable,
  registryWritable,
  type Model,
} from "./panel-state.ts"
import type { RegistrySnapshot } from "./queries.ts"

const capabilitiesText = (values: ReadonlyArray<string>) =>
  values.length === 0 ? "None" : values.join(", ")
const pairStatus = (pair: PairDetail, now: number) => {
  if (
    (pair.state === "Pending" || pair.state === "Approved") &&
    now >= pair.expiresAt
  )
    return "Expired — start a new join request on the worker."
  switch (pair.state) {
    case "Pending":
      return "Pending owner decision"
    case "Approved":
      return pair.connector === undefined
        ? "Approved — waiting for worker collection and first check-in. Approval is not readiness."
        : "Approved — waiting for connector collection. Connection ownership is a separate approval."
    case "Collected":
      return pair.connector === undefined
        ? "Collected — check the registry for fresh contact and reported readiness."
        : "Collected — communication requires current ownership. Check the registry for fresh cloud contact."
    case "Denied":
      return "Request denied. No access was approved by this decision."
    case "Expired":
      return "Expired — start a new join request on the worker."
  }
}

const Pairing = Def.fragment((h, model: Model) => {
  const pair = model.pair
  const disabled = !pairWritable(model) || h.props.active === false
  return h.section
    .class("worker-pairing")
    .attr("aria-label", "Pair a worker")
    .children(
      h.button
        .attr("type", "button")
        .class("btn-ghost")
        .disabled(model.busy)
        .on("click", Message.ClosedPairing())
        .children("‹ Workers"),
      h.h2.children("Pair a worker"),
      h.p
        .class("muted")
        .children(
          "Run this command on the machine you want to join, then enter the eight-character code it shows. Requests expire after 10 minutes.",
        ),
      model.origin !== ""
        ? h.pre
            .class("worker-join")
            .children(h.code.children(`chad worker join --url ${model.origin}`))
        : h.p
            .class("muted")
            .children(
              "Open this page in your browser to show the join command for this origin.",
            ),
      h.p
        .class("worker-callout")
        .children(
          "Approve only a request you just started. Deny unsolicited requests. The machine name and ID are self-reported, not proof of identity. Cloudflare remains authoritative; workers only execute approved work.",
        ),
      h.form
        .class("worker-code-form")
        .on("submit", Message.Reviewed())
        .children(
          h.label.children(
            h.span.children("Pairing code"),
            h.input
              .attr("aria-label", "Pairing code")
              .attr("autocomplete", "off")
              .attr("spellcheck", "false")
              .attr("maxlength", "8")
              .attr("pattern", "[0-9A-Fa-f]{8}")
              .attr("required", "")
              .value(model.code)
              .disabled(model.busy)
              .on("input", ({ value }) => Message.ChangedCode({ value })),
          ),
          h.button
            .attr("type", "submit")
            .disabled(model.busy || !/^[0-9A-F]{8}$/.test(model.code))
            .children("Review request"),
        ),
      pair !== null &&
        h.div.class("worker-review").children(
          h.h3.children("Review this machine"),
          h.dl
            .class("worker-facts")
            .children(
              h.div.children(h.dt.children("Code"), h.dd.children(pair.code)),
              h.div.children(
                h.dt.children("Reported name"),
                h.dd.children(pair.name),
              ),
              h.div.children(
                h.dt.children("Reported machine ID"),
                h.dd.children(pair.machineId),
              ),
              h.div.children(
                h.dt.children("Role"),
                h.dd.children(
                  pair.connector === undefined ? "Executor" : "Connector",
                ),
              ),
              pair.connector !== undefined &&
                h.div.children(
                  h.dt.children("Connection scope"),
                  h.dd.children(
                    `${pair.connector.workspaceId} / ${pair.connector.connectionId} · generation ${pair.connector.ownershipGeneration}`,
                  ),
                ),
              h.div.children(
                h.dt.children("Expires"),
                h.dd.children(Timestamp(h, pair.expiresAt)),
              ),
              h.div.children(
                h.dt.children("Advertised capabilities"),
                h.dd.children(capabilitiesText(pair.capabilities)),
              ),
              h.div.children(
                h.dt.children("Approved capabilities"),
                h.dd.children(capabilitiesText(pair.approvedCapabilities)),
              ),
            ),
          h.p
            .attr("role", "status")
            .class("worker-pair-status")
            .children(pairStatus(pair, model.now)),
          pair.state === "Pending" &&
            h.div.children(
              h.fieldset
                .class("worker-permissions")
                .disabled(disabled)
                .children(
                  h.legend.children("Allow on this worker"),
                  h.p
                    .class("muted")
                    .children(
                      pair.connector === undefined
                        ? "Choose only the capabilities you intend to authorize. Nothing is selected by default."
                        : "Communication for the connection and generation shown above only. No tasks, notes, executor or admin access. This approval does not transfer ownership or start Discord.",
                    ),
                  pair.capabilities.map((capability) =>
                    h.label
                      .key(capability)
                      .class("worker-check")
                      .children(
                        h.input
                          .attr("type", "checkbox")
                          .attr("aria-label", `Allow ${capability}`)
                          .checked(model.capabilities.includes(capability))
                          .disabled(disabled)
                          .on("change", () =>
                            Message.ToggledCapability({ capability }),
                          ),
                        h.span.children(capability),
                      ),
                  ),
                ),
              h.label.class("worker-check").children(
                h.input
                  .attr("type", "checkbox")
                  .attr("aria-label", "I checked the code, machine name and ID")
                  .checked(model.identityConfirmed)
                  .disabled(disabled)
                  .on("change", ({ checked }) =>
                    Message.ConfirmedIdentity({ checked }),
                  ),
                h.span.children(
                  "I checked the code, machine name, ID and permissions against the request I started.",
                ),
              ),
              h.div.class("worker-actions").children(
                h.button
                  .attr("type", "button")
                  .class("primary")
                  .disabled(disabled || !model.identityConfirmed)
                  .on("click", Message.Approved())
                  .children("Approve worker"),
                h.button
                  .attr("type", "button")
                  .disabled(disabled)
                  .on("click", Message.Denied())
                  .children("Deny request"),
              ),
            ),
        ),
    )
})

const Registry = Def.fragment(
  (h, model: Model, snapshot: typeof RegistrySnapshot.Type, stale: boolean) => {
    const page = snapshot.page
    const disabled =
      stale ||
      h.props.active === false ||
      !registryWritable(model, h.queries.registry)
    return h.div.class("projection-content").children(
      h.p
        .class("muted")
        .children(
          `Registry page ${model.history.length + 1} · Last read `,
          Timestamp(h, snapshot.readAt),
        ),
      page.machines.length === 0 &&
        h.p
          .class("worker-empty")
          .children("No workers on this page. Add a worker to request access."),
      h.div.class("worker-list").children(
        page.machines.map((machine) => {
          const contact = contactState(machine, model.now)
          const ready = readyNow(machine, model.now)
          const confirming = model.revokeId === machine.machineId
          let eligibility = capabilitiesText(ready)
          if (stale) eligibility = "Unknown — refresh required"
          if (machine.role === "Connector") eligibility = "Communication only"
          return h.article
            .key(machine.machineId)
            .class("worker-row")
            .attr("aria-label", `Worker ${machine.name}`)
            .children(
              h.div
                .class("worker-row-heading")
                .children(
                  h.h2.children(machine.name),
                  h.span
                    .class("worker-badge")
                    .children(machine.role ?? "Executor"),
                  machine.revoked &&
                    h.span.class("worker-badge is-revoked").children("Revoked"),
                  machine.draining &&
                    !machine.revoked &&
                    h.span
                      .class("worker-badge")
                      .children("Drained · no new assignments"),
                ),
              h.p
                .class(
                  contact === "Fresh contact" && !stale
                    ? "worker-contact is-fresh"
                    : "worker-contact",
                )
                .children(
                  stale
                    ? `Last observed: ${contact} (stale registry)`
                    : contact,
                ),
              h.dl
                .class("worker-facts")
                .children(
                  h.div.children(
                    h.dt.children("Machine ID"),
                    h.dd.children(machine.machineId),
                  ),
                  h.div.children(
                    h.dt.children("Last contact"),
                    h.dd.children(
                      machine.incarnationId === null &&
                        machine.role !== "Connector"
                        ? "Never"
                        : Timestamp(h, machine.lastSeenAt),
                    ),
                  ),
                  h.div.children(
                    h.dt.children("Approved capabilities"),
                    h.dd.children(capabilitiesText(machine.capabilities)),
                  ),
                  h.div.children(
                    h.dt.children("Reported ready capabilities"),
                    h.dd.children(capabilitiesText(machine.readyCapabilities)),
                  ),
                  h.div.children(
                    h.dt.children("Eligible now"),
                    h.dd.children(eligibility),
                  ),
                ),
              !machine.revoked &&
                h.div.class("worker-actions").children(
                  machine.role !== "Connector" &&
                    h.button
                      .attr("type", "button")
                      .disabled(disabled)
                      .on(
                        "click",
                        Message.ChangedDrain({ machineId: machine.machineId }),
                      )
                      .children(
                        machine.draining
                          ? `Resume ${machine.name}`
                          : `Drain ${machine.name}`,
                      ),
                  h.button
                    .attr("type", "button")
                    .class("worker-danger")
                    .disabled(disabled)
                    .on(
                      "click",
                      Message.RequestedRevoke({ machineId: machine.machineId }),
                    )
                    .children(`Revoke ${machine.name}…`),
                ),
              confirming &&
                !machine.revoked &&
                h.form
                  .class("worker-revoke")
                  .on("submit", Message.ConfirmedRevoke())
                  .children(
                    h.p.children(
                      "Revoking blocks cloud access. It cannot prove that a disconnected local process has stopped. Current work is not automatically moved.",
                    ),
                    h.label.children(
                      h.span.children(
                        `Type machine ID ${machine.machineId} to confirm`,
                      ),
                      h.input
                        .attr("aria-label", "Machine ID to revoke")
                        .attr("autocomplete", "off")
                        .value(model.confirmation)
                        .disabled(model.busy)
                        .on("input", ({ value }) =>
                          Message.ChangedConfirmation({ value }),
                        ),
                    ),
                    h.div.class("worker-actions").children(
                      h.button
                        .attr("type", "submit")
                        .class("worker-danger")
                        .disabled(
                          disabled || model.confirmation !== machine.machineId,
                        )
                        .children("Confirm revocation"),
                      h.button
                        .attr("type", "button")
                        .disabled(model.busy)
                        .on("click", Message.CancelledRevoke())
                        .children("Keep access"),
                    ),
                  ),
            )
        }),
      ),
      h.div.class("pagination").children(
        h.button
          .attr("type", "button")
          .disabled(disabled || model.history.length === 0)
          .on("click", Message.PreviousPage())
          .children("Previous workers"),
        h.button
          .attr("type", "button")
          .disabled(disabled || page.next === null)
          .on("click", Message.NextPage())
          .children("Next workers"),
      ),
    )
  },
)

/** Accessible production rendering; no simulated operations or status. */
export const View = Def.view((h, model) => {
  const result = retainedResult(h.queries.registry, model.retained)
  return h.section
    .class("read-panel workers-panel")
    .attr("aria-label", "Workers")
    .attr("aria-busy", String(model.busy))
    .children(
      !model.pairing &&
        h.div.class("worker-heading").children(
          h.p
            .class("muted")
            .children(
              "Who is connected, what they can do, and where work waits.",
            ),
          h.div.class("worker-actions").children(
            h.button
              .attr("type", "button")
              .class("btn-ghost")
              .disabled(model.busy || h.queries.registry.waiting)
              .on("click", Message.Refreshed())
              .children("Refresh workers"),
            h.button
              .attr("type", "button")
              .class("primary")
              .disabled(model.busy)
              .on("click", Message.OpenedPairing())
              .children("Add worker"),
          ),
        ),
      model.busy &&
        h.p.attr("role", "status").children("Waiting for cloud confirmation…"),
      model.error !== null &&
        h.p
          .attr("role", "alert")
          .class("worker-error")
          .children(failureText(model.error)),
      model.notice !== "" &&
        h.p
          .attr("role", "status")
          .class("worker-callout")
          .children(model.notice),
      model.pairing
        ? Pairing(h, model)
        : AsyncResult.match(result, {
            onInitial: () =>
              h.p.attr("role", "status").children("Reading worker registry…"),
            onFailure: ({ previousSuccess }) =>
              h.div.class("projection-content").children(
                h.p
                  .attr("role", "alert")
                  .class("worker-error")
                  .children(
                    "Could not refresh the registry. Any retained observations are stale; changes are disabled. Check owner authorization and refresh.",
                  ),
                Option.match(previousSuccess, {
                  onNone: () => null,
                  onSome: ({ value }) => Registry(h, model, value, true),
                }),
              ),
            onSuccess: ({ value }) => {
              const stale =
                model.now - value.readAt > 90_000 || model.registryBlocked
              return h.div
                .class("projection-content")
                .children(
                  stale &&
                    h.p
                      .attr("role", "status")
                      .children(
                        "Registry observations are stale; refresh before making changes.",
                      ),
                  h.queries.registry.waiting &&
                    h.p
                      .attr("role", "status")
                      .children("Refreshing worker registry…"),
                  Registry(h, model, value, stale),
                )
            },
          }),
      h.p
        .class("worker-footnote")
        .children(
          "A stored Connected value is not a health check. Contact is stale after 90 seconds. Draining prevents new assignments, not current work. Lost contact never automatically transfers a running job.",
        ),
    )
})
