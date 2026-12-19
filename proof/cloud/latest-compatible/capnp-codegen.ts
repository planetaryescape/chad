import { Message } from "capnp-es"
import { CodeGeneratorRequest } from "capnp-es/capnp/schema"
import { compileAll } from "capnp-es/compiler"
import ts from "typescript"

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

try {
  const compiled = await compileAll(Buffer.from(message.toArrayBuffer()), {
    ts: true,
  })
  console.log(
    JSON.stringify({
      typescript: ts.version,
      files: [...compiled.files.keys()],
    }),
  )
} catch (error) {
  console.log(
    JSON.stringify({
      typescript: ts.version,
      error:
        error instanceof Error
          ? error.message
          : "Unknown code generation failure",
    }),
  )
  process.exitCode = 1
}
