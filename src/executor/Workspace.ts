import { ByteSize, Effect, Layer, Redacted, Schema } from "effect"
import { HttpClient, HttpClientRequest, HttpIncomingMessage } from "effect/http"
import * as Plugin from "../Plugin.ts"
import * as T from "../plugins/todos/Todos.ts"
import * as Note from "../plugins/todos/Note.ts"
import { Notes } from "../plugins/todos/Notes.ts"
import { Catalog } from "../plugins/todos/Catalog.ts"
import * as C from "../plugins/todos/CatalogModel.ts"
import * as TodoTools from "../plugins/todos/Tools.ts"
import * as NoteTools from "../plugins/todos/NoteTools.ts"
import * as CatalogTools from "../plugins/todos/CatalogTools.ts"
import { ActiveExecution, type Binding } from "./ActiveExecution.ts"
import type { Config } from "./Config.ts"
import { CloudError } from "./Protocol.ts"

const query = (input: Readonly<Record<string, string | number | undefined>>) =>
  Object.fromEntries(
    Object.entries(input)
      .filter((entry) => entry[1] !== undefined)
      .map(([key, value]) => [key, String(value)]),
  )

export const services = (
  config: Config,
  current: Effect.Effect<Binding, CloudError>,
) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const http = yield* HttpClient.HttpClient
      const request = Effect.fnUntraced(
        function* (
          path: string,
          body?: Schema.Json,
          parameters?: Record<string, string>,
        ) {
          const binding = yield* current
          yield* binding.authority.beforeAction
          let req =
            body === undefined
              ? HttpClientRequest.get(config.url + path)
              : HttpClientRequest.post(config.url + path).pipe(
                  HttpClientRequest.bodyJsonUnsafe(body),
                )
          req = req.pipe(
            HttpClientRequest.bearerToken(Redacted.value(config.token)),
            HttpClientRequest.setHeader("x-chad-machine-id", config.machineId),
            HttpClientRequest.setHeader(
              "x-chad-execution",
              JSON.stringify(binding.execution),
            ),
            HttpClientRequest.setHeader("x-chad-protocol-version", "1"),
            HttpClientRequest.acceptJson,
          )
          if (parameters !== undefined)
            req = HttpClientRequest.setUrlParams(req, parameters)
          const response = yield* http
            .execute(req)
            .pipe(
              Effect.mapError(
                () => new CloudError({ operation: path, reason: "Transport" }),
              ),
            )
          const json = yield* response.json.pipe(
            Effect.mapError(
              () =>
                new CloudError({ operation: path, reason: "InvalidResponse" }),
            ),
          )
          return { status: response.status, json }
        },
        Effect.timeoutOrElse({
          duration: "15 seconds",
          orElse: () =>
            new CloudError({ operation: "workspace", reason: "Transport" }),
        }),
        Effect.provideService(
          HttpIncomingMessage.MaxBodySize,
          ByteSize.mebibytes(2),
        ),
      )

      const call = <A, R extends string, E>(
        path: string,
        output: Schema.Codec<A>,
        reason: Schema.Codec<R>,
        makeError: (reason: R) => E,
        storage: () => E,
        body?: Schema.Json,
        parameters?: Record<string, string>,
      ) =>
        request(path, body, parameters).pipe(
          Effect.mapError(storage),
          Effect.flatMap((response) => {
            if (response.status >= 200 && response.status < 300) {
              return Schema.decodeUnknownEffect(output)(response.json).pipe(
                Effect.mapError(storage),
              )
            }
            return Schema.decodeUnknownEffect(
              Schema.Struct({
                error: Schema.Struct({ reason }),
              }),
            )(response.json).pipe(
              Effect.mapError(storage),
              Effect.flatMap((failure) =>
                Effect.fail(makeError(failure.error.reason)),
              ),
            )
          }),
        )
      const todo = <A>(
        path: string,
        output: Schema.Codec<A>,
        body?: Schema.Json,
        parameters?: Record<string, string>,
      ) =>
        call(
          path,
          output,
          T.TodoError.fields.reason,
          (reason) => new T.TodoError({ reason }),
          () => new T.TodoError({ reason: "storage" }),
          body,
          parameters,
        )
      const note = <A>(
        path: string,
        output: Schema.Codec<A>,
        body?: Schema.Json,
        parameters?: Record<string, string>,
      ) =>
        call(
          path,
          output,
          Note.NoteError.fields.reason,
          (reason) => new Note.NoteError({ reason }),
          () => new Note.NoteError({ reason: "storage" }),
          body,
          parameters,
        )
      const catalog = <A>(
        path: string,
        output: Schema.Codec<A>,
        body?: Schema.Json,
        parameters?: Record<string, string>,
      ) =>
        call(
          path,
          output,
          C.CatalogError.fields.reason,
          (reason) => new C.CatalogError({ reason }),
          () => new C.CatalogError({ reason: "storage" }),
          body,
          parameters,
        )
      return Layer.mergeAll(
        Layer.succeed(T.Todos, {
          capture: (input) => todo("/api/todos/capture", T.Todo, input),
          list: (input) => todo("/api/todos", T.Page, undefined, query(input)),
          edit: (input) => todo("/api/todos/edit", T.Todo, input),
          setStatus: (input) => todo("/api/todos/set-status", T.Todo, input),
          complete: (input) => todo("/api/todos/complete", T.Todo, input),
          cancel: (input) => todo("/api/todos/cancel", T.Todo, input),
          triage: (input) =>
            todo("/api/todos/triage", Schema.Array(T.Todo), input),
        }),
        Layer.succeed(Notes, {
          capture: (input) => note("/api/notes/capture", Note.Note, input),
          get: (input) =>
            note("/api/notes/get", Note.Note, undefined, query(input)),
          list: (input) =>
            note("/api/notes", Note.Page, undefined, query(input)),
          edit: (input) => note("/api/notes/edit", Note.Note, input),
          archive: (input) => note("/api/notes/archive", Note.Note, input),
          restore: (input) => note("/api/notes/restore", Note.Note, input),
        }),
        Layer.succeed(Catalog, {
          get: (input) =>
            catalog("/api/catalog", C.Snapshot, undefined, query(input)),
          query: (input) => catalog("/api/catalog/query", C.Page, input),
          neighborhood: (input) =>
            catalog("/api/catalog/neighborhood", C.Neighborhood, input),
          createProject: (input) =>
            catalog("/api/catalog/project-create", C.Snapshot, input),
          editProject: (input) =>
            catalog("/api/catalog/project-edit", C.Snapshot, input),
          archiveProject: (input) =>
            catalog("/api/catalog/project-archive", C.Snapshot, input),
          restoreProject: (input) =>
            catalog("/api/catalog/project-restore", C.Snapshot, input),
          createTag: (input) =>
            catalog("/api/catalog/tag-create", C.Snapshot, input),
          renameTag: (input) =>
            catalog("/api/catalog/tag-rename", C.Snapshot, input),
          attachProject: (input) =>
            catalog("/api/catalog/project-attach", C.Snapshot, input),
          detachProject: (input) =>
            catalog("/api/catalog/project-detach", C.Snapshot, input),
          attachTag: (input) =>
            catalog("/api/catalog/tag-attach", C.Snapshot, input),
          detachTag: (input) =>
            catalog("/api/catalog/tag-detach", C.Snapshot, input),
          attachRelationship: (input) =>
            catalog("/api/catalog/relationship-attach", C.Snapshot, input),
          detachRelationship: (input) =>
            catalog("/api/catalog/relationship-detach", C.Snapshot, input),
          mapLegacyProject: (input) =>
            catalog("/api/catalog/legacy-map", C.Snapshot, input),
          unmapLegacyProject: (input) =>
            catalog("/api/catalog/legacy-unmap", C.Snapshot, input),
        }),
      )
    }),
  )

export const plugin = Effect.fn("CloudExecutor.Workspace.plugin")(function* (
  config: Config,
) {
  const active = yield* ActiveExecution
  return Plugin.make(
    Layer.mergeAll(
      Plugin.toolkit(TodoTools.tools).pipe(Layer.provide(TodoTools.handlers)),
      Plugin.toolkit(NoteTools.tools).pipe(Layer.provide(NoteTools.handlers)),
      Plugin.toolkit(CatalogTools.tools).pipe(
        Layer.provide(CatalogTools.handlers),
      ),
    ).pipe(Layer.provide(services(config, active.current))),
  )
})
