import type * as P from "../execution/Protocol.ts"
import type { Admitted } from "./TimerProtocol.ts"

export const timerRequestPayload = (
  name: string,
  { run, occurrence }: Admitted,
): typeof P.RequestPayload.Type => ({
  _tag: "Plugin",
  plugin: run.plugin,
  input: {
    key: run.key,
    name,
    thread: run.thread,
    prompt: run.prompt,
    label: run.label,
    mention: run.mention,
    ...(occurrence === null ? {} : { scheduledAt: occurrence.scheduledAt }),
  },
})
