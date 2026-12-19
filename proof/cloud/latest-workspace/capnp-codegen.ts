import { createRequire } from "node:module"
import { Message } from "capnp-es"
import { CodeGeneratorRequest } from "capnp-es/capnp/schema"
import { compileAll } from "capnp-es/compiler"
import { Schema } from "effect"

const require = createRequire(import.meta.url)
const capnpRequire = createRequire(require.resolve("capnp-es/compiler"))
const runtime: unknown = capnpRequire("typescript")
const typescript = Schema.decodeUnknownSync(
  Schema.Struct({ version: Schema.String }),
)(runtime).version
const message = new Message()
const request = message.initRoot(CodeGeneratorRequest)
const id = 0xafc0bc6132a7bf01n
const node = request._initNodes(1).get(0)
node.id = id
node.displayName = "proof.capnp"
node.displayNamePrefixLength = 0
node.file = true
const file = request._initRequestedFiles(1).get(0)
file.id = id
file.filename = "proof.capnp"
const compiled = await compileAll(Buffer.from(message.toArrayBuffer()), {
  ts: true,
})
console.log(JSON.stringify({ typescript, files: [...compiled.files.keys()] }))
