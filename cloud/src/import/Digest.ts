import { Effect } from "effect"
import { ImportInvalid } from "./Envelope.ts"

export const sha256 = (text: string) =>
  Effect.tryPromise({
    try: async () => {
      const bytes = await crypto.subtle.digest(
        "SHA-256",
        new TextEncoder().encode(text),
      )
      return Array.from(new Uint8Array(bytes), (byte) =>
        byte.toString(16).padStart(2, "0"),
      ).join("")
    },
    catch: () => new ImportInvalid({ reason: "Target" }),
  })
