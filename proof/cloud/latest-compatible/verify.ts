import { writeFile } from "node:fs/promises"

const commands = [
  { name: "peer-audit", argv: ["bun", "audit-peers.ts"] },
  { name: "typescript6", argv: ["bun", "run", "tsc", "--noEmit"] },
  {
    name: "typescript7",
    argv: ["bun", "node_modules/typescript7/bin/tsc", "--noEmit"],
  },
  { name: "bun-runtime", argv: ["bun", "entity-proof.ts"] },
  {
    name: "node-runtime",
    argv: ["node", "--import", "tsx", "entity-proof.ts"],
  },
  { name: "capnp-codegen", argv: ["bun", "capnp-codegen.ts"] },
  {
    name: "distilled-api",
    argv: [
      "bun",
      "api-comparison.ts",
      "../latest-proof/node_modules/.proof-artifacts",
    ],
  },
]
const results = []
for (const command of commands) {
  const child = Bun.spawn(command.argv, { stdout: "pipe", stderr: "pipe" })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  const result = { ...command, exitCode, stdout, stderr }
  results.push(result)
  await writeFile(`${command.name}.log`, JSON.stringify(result, null, 2))
  console.log(JSON.stringify(result))
}
await writeFile("verification.json", JSON.stringify(results, null, 2))
if (results.some((result) => result.exitCode !== 0)) process.exitCode = 1
