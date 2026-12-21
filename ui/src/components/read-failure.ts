import type { ReadFailure } from "#domain/projection"
import type { Html } from "@effect/ui/html"
import { Cause, Option } from "effect"

const failureText: Record<ReadFailure, string> = {
  not_configured:
    "The server reports that this read projection is not configured.",
  unauthorized: "Access was refused. Check the private dashboard connection.",
  unavailable:
    "The read projection could not be reached. Refresh to try another read.",
  invalid_response:
    "The server response did not match this view's contract. No data was substituted.",
}

export const ReadFailureView = <M>(
  h: Html.H<M>,
  cause: Cause.Cause<ReadFailure>,
  stale: boolean,
  notConfiguredText?: string,
) => {
  const reason = Option.getOrElse(
    Cause.findErrorOption(cause),
    (): ReadFailure => "unavailable",
  )
  const message =
    reason === "not_configured"
      ? (notConfiguredText ?? failureText[reason])
      : failureText[reason]
  return h.div
    .class("read-failure")
    .children(
      h.h2.children(
        reason === "not_configured" ? "Not configured" : "Read unavailable",
      ),
      h.p.class("warning").attr("role", "alert").children(message),
      stale &&
        h.p
          .class("warning")
          .children(
            "Last successful read retained below. This snapshot is stale, not live status.",
          ),
    )
}
