import ts from "typescript"
import { compileAll } from "capnp-es/compiler"

console.log(
  JSON.stringify({
    typescript: ts.version,
    createSourceFile:
      "createSourceFile" in ts ? typeof ts.createSourceFile : "missing",
    createPrinter: "createPrinter" in ts ? typeof ts.createPrinter : "missing",
    createCompilerHost:
      "createCompilerHost" in ts ? typeof ts.createCompilerHost : "missing",
    createProgram: "createProgram" in ts ? typeof ts.createProgram : "missing",
    capnpCompiler: typeof compileAll,
  }),
)
