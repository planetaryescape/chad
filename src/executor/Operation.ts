import { createHash } from "node:crypto"

export const id = (kind: string, ...parts: ReadonlyArray<string | number>) =>
  `${kind}/${createHash("sha256").update(JSON.stringify(parts)).digest("hex")}`
