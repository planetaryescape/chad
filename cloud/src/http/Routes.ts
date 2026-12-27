import { Effect, Redacted, Schema } from "effect"
import {
  Authentication,
  AuthenticationError,
  CredentialCrypto,
} from "../auth/Authentication.ts"
import { credentialsFromRequest, sameOriginMutation } from "../auth/Http.ts"
import * as P from "../execution/Protocol.ts"
import { Execution, Machines, Sessions } from "../execution/Services.ts"
import { makePersistenceHandler } from "../persistence/Http.ts"
import { Catalog } from "../workspace/Catalog.ts"
import { Metadata } from "../workspace/Metadata.ts"
import * as M from "../workspace/MetadataModel.ts"
import * as C from "../workspace/CatalogModel.ts"
import * as N from "../workspace/Note.ts"
import { Notes } from "../workspace/Notes.ts"
import * as T from "../workspace/TodoModel.ts"
import { Todos } from "../workspace/Todos.ts"
import { InputError, jsonInput } from "./Input.ts"
import * as Mcp from "./Mcp.ts"

export interface Options {
  readonly allowedOrigins: ReadonlyArray<string>
}

export const jsonResponse = (value: unknown, status = 200) =>
  Response.json(value, {
    status,
    headers: {
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  })

const failureResponse = (reason: string, status: number) =>
  jsonResponse({ error: { reason } }, status)

export const errorResponse = (error: {
  readonly _tag: string
  readonly reason?: unknown
}) => {
  const reason = typeof error.reason === "string" ? error.reason : undefined
  if (error._tag === "HttpServerError")
    return failureResponse("invalid_request", 400)
  if (error._tag === "IllegalArgumentError")
    return failureResponse("unavailable", 503)
  if (error._tag === "AuthenticationError") {
    if (reason === "forbidden") return failureResponse("forbidden", 403)
    if (reason === "unauthenticated")
      return failureResponse("unauthenticated", 401)
    return failureResponse("unavailable", 503)
  }
  if (reason === "body_too_large") return failureResponse(reason, 413)
  if (reason === "unsupported_media_type") return failureResponse(reason, 415)
  if (reason === "not_found" || reason === "NotFound")
    return failureResponse(reason, 404)
  if (
    reason === "forbidden" ||
    reason === "Forbidden" ||
    reason === "WrongMachine"
  )
    return failureResponse("forbidden", 403)
  if (reason === "invalid_input" || reason === "InvalidInput")
    return failureResponse("invalid_input", 400)
  if (error._tag === "ExecutionStorageError")
    return failureResponse("unavailable", 503)
  if (
    reason === "storage" ||
    reason === "corrupt_store" ||
    reason === "capacity"
  )
    return failureResponse(reason, 503)
  return failureResponse(reason ?? "unavailable", 409)
}

export const authorizeWorkspace = Effect.fnUntraced(function* (
  request: Request,
  options: Options,
) {
  const auth = yield* Authentication
  const credentials = yield* credentialsFromRequest(request)
  if (credentials.machineId !== undefined) {
    const principal = yield* auth.machine(credentials)
    if (principal._tag !== "Machine")
      return yield* new AuthenticationError({ reason: "forbidden" })
    const machineId = yield* Schema.decodeUnknownEffect(P.MachineId)(
      principal.machineId,
    ).pipe(
      Effect.mapError(() => new AuthenticationError({ reason: "forbidden" })),
    )
    const header = request.headers.get("x-chad-execution")
    if (
      header === null ||
      header.length > 4096 ||
      new TextEncoder().encode(header).byteLength > 4096
    )
      return yield* new AuthenticationError({ reason: "forbidden" })
    const input: unknown = yield* Effect.try({
      try: () => JSON.parse(header),
      catch: () => new AuthenticationError({ reason: "forbidden" }),
    })
    const reference = yield* Schema.decodeUnknownEffect(P.ExecutionRef, {
      onExcessProperty: "error",
    })(input).pipe(
      Effect.mapError(() => new AuthenticationError({ reason: "forbidden" })),
    )
    const execution = yield* Execution
    const attempt = yield* execution.getAttempt(machineId, reference).pipe(
      Effect.catchTag("ExecutionError", () =>
        Effect.fail(new AuthenticationError({ reason: "forbidden" })),
      ),
      Effect.catchTag("ExecutionStorageError", () =>
        Effect.fail(new AuthenticationError({ reason: "unavailable" })),
      ),
    )
    if (attempt.state !== "Running")
      return yield* new AuthenticationError({ reason: "forbidden" })
    return principal
  }
  const principal = yield* auth.dashboard(credentials)
  if (
    principal._tag === "Dashboard" &&
    !sameOriginMutation(request, options.allowedOrigins)
  ) {
    return yield* new AuthenticationError({ reason: "forbidden" })
  }
  return principal
})

const decode = <A>(schema: Schema.ConstraintDecoder<A>, value: unknown) =>
  Schema.decodeUnknownEffect(schema, { onExcessProperty: "error" })(value).pipe(
    Effect.mapError(() => new InputError({ reason: "invalid_input" })),
  )

const RegisterMachine = Schema.Struct({
  machineId: P.MachineId,
  name: P.RegisterMachineInput.fields.name,
  capabilities: P.Capabilities,
})
const MachinePage = Schema.Struct({
  after: Schema.NullOr(P.MachineId),
  limit: P.PageSize,
})
const MachineTarget = Schema.Struct({ machineId: P.MachineId })
const SessionTarget = Schema.Struct({ sessionId: P.SessionId })
const RequestTarget = Schema.Struct({ requestKey: P.RequestKey })
const EventsInput = Schema.Struct({
  execution: P.ExecutionRef,
  afterSequence: Schema.Int.check(Schema.isGreaterThanOrEqualTo(-1)),
  limit: P.PageSize,
})

const make = Effect.fnUntraced(function* (options: Options) {
  const auth = yield* Authentication
  const crypto = yield* CredentialCrypto
  const todos = yield* Todos
  const notes = yield* Notes
  const catalog = yield* Catalog
  const metadata = yield* Metadata
  const machines = yield* Machines
  const sessions = yield* Sessions
  const execution = yield* Execution

  const command =
    <A, B, E>(
      schema: Schema.ConstraintDecoder<A>,
      run: (input: A) => Effect.Effect<B, E>,
      maximum?: number,
    ) =>
    (request: Request) =>
      jsonInput(request, schema, maximum).pipe(
        Effect.flatMap(run),
        Effect.map((value) => jsonResponse(value ?? null)),
      )

  const workspace = {
    "/api/todos/capture": command(T.Capture, todos.capture),
    "/api/todos/list": command(T.List, todos.list),
    "/api/todos/edit": command(T.Edit, todos.edit),
    "/api/todos/set-status": command(T.SetStatus, todos.setStatus),
    "/api/todos/complete": command(T.Target, todos.complete),
    "/api/todos/cancel": command(T.Target, todos.cancel),
    "/api/todos/triage": command(T.Triage, todos.triage, 8 * 1024 * 1024),
    "/api/notes/capture": command(N.Capture, notes.capture),
    "/api/notes/get": command(N.Get, notes.get),
    "/api/notes/list": command(N.List, notes.list),
    "/api/notes/edit": command(N.Edit, notes.edit),
    "/api/notes/archive": command(N.Target, notes.archive),
    "/api/notes/restore": command(N.Target, notes.restore),
    "/api/metadata/get": command(M.Target, metadata.get),
    "/api/metadata/list": command(M.List, metadata.list),
    "/api/metadata/set-handoff": command(M.SetHandoff, metadata.setHandoff),
    "/api/catalog/get": command(C.Get, catalog.get),
    "/api/catalog/query": command(C.Query, catalog.query),
    "/api/catalog/neighborhood": command(
      C.NeighborhoodInput,
      catalog.neighborhood,
    ),
    "/api/catalog/project-create": command(
      C.CreateProject,
      catalog.createProject,
    ),
    "/api/catalog/project-edit": command(C.CreateProject, catalog.editProject),
    "/api/catalog/project-archive": command(
      C.ProjectTarget,
      catalog.archiveProject,
    ),
    "/api/catalog/project-restore": command(
      C.ProjectTarget,
      catalog.restoreProject,
    ),
    "/api/catalog/tag-create": command(C.CreateTag, catalog.createTag),
    "/api/catalog/tag-rename": command(C.CreateTag, catalog.renameTag),
    "/api/catalog/project-attach": command(
      C.ProjectAssociation,
      catalog.attachProject,
    ),
    "/api/catalog/project-detach": command(
      C.ProjectAssociation,
      catalog.detachProject,
    ),
    "/api/catalog/tag-attach": command(C.TagAssociation, catalog.attachTag),
    "/api/catalog/tag-detach": command(C.TagAssociation, catalog.detachTag),
    "/api/catalog/relationship-attach": command(
      C.RelationshipAssociation,
      catalog.attachRelationship,
    ),
    "/api/catalog/relationship-detach": command(
      C.RelationshipAssociation,
      catalog.detachRelationship,
    ),
    "/api/catalog/legacy-map": command(
      C.LegacyAssociation,
      catalog.mapLegacyProject,
    ),
    "/api/catalog/legacy-unmap": command(
      C.LegacyAssociation,
      catalog.unmapLegacyProject,
    ),
  }
  const owner = {
    "/api/machines/register": command(
      RegisterMachine,
      Effect.fnUntraced(function* (input) {
        const credential = yield* crypto.issue
        const machine = yield* machines.register({
          ...input,
          credentialHash: credential.hash,
        })
        return { machine, token: Redacted.value(credential.token) }
      }),
    ),
    "/api/machines/list": command(MachinePage, machines.list),
    "/api/machines/revoke": command(MachineTarget, ({ machineId }) =>
      machines.revoke(machineId),
    ),
    "/api/sessions/create": command(
      P.CreateSessionInput,
      sessions.create,
      2 * 1024 * 1024,
    ),
    "/api/sessions/get": command(SessionTarget, ({ sessionId }) =>
      sessions.get(sessionId),
    ),
    "/api/sessions/active": command(SessionTarget, ({ sessionId }) =>
      sessions.active(sessionId),
    ),
    "/api/sessions/resolve-stopped": command(
      P.ResolveStoppedInput,
      sessions.resolveStopped,
    ),
    "/api/sessions/admit": command(
      P.AdmitInput,
      sessions.admit,
      2 * 1024 * 1024,
    ),
    "/api/sessions/reassign": command(P.ReassignInput, sessions.reassign),
    "/api/sessions/control": command(P.ControlInput, sessions.control),
    "/api/sessions/cancel-pending": command(RequestTarget, ({ requestKey }) =>
      sessions.cancelPending(requestKey),
    ),
    "/api/sessions/reset": command(P.ResetInput, sessions.reset),
    "/api/sessions/reconcile": command(
      P.ReconcileInput,
      Effect.fnUntraced(function* (input) {
        if (input.authorization._tag !== "OwnerConfirmedStopped") {
          return yield* new AuthenticationError({ reason: "forbidden" })
        }
        return yield* execution.reconcile(
          input.execution.machine.machineId,
          input,
        )
      }),
    ),
  }
  const machineRoutes = (principal: P.MachineId) => ({
    "/api/machines/connect": command(P.ConnectInput, (input) =>
      machines.connect(principal, input),
    ),
    "/api/machines/heartbeat": command(P.MachineIdentity, (input) =>
      machines.heartbeat(principal, input),
    ),
    "/api/machines/capabilities": command(P.ReportCapabilitiesInput, (input) =>
      machines.reportCapabilities(principal, input),
    ),
    "/api/execution/work": command(P.ListWorkInput, (input) =>
      execution.listWork(principal, input),
    ),
    "/api/execution/claim": command(P.ClaimInput, (input) =>
      execution.claim(principal, input),
    ),
    "/api/execution/checkpoint": command(
      P.CheckpointInput,
      (input) => execution.checkpoint(principal, input),
      1024 * 1024,
    ),
    "/api/execution/complete": command(
      P.CompleteInput,
      (input) => execution.complete(principal, input),
      1024 * 1024,
    ),
    "/api/execution/interrupt": command(P.InterruptInput, (input) =>
      execution.interrupt(principal, input),
    ),
    "/api/execution/reconcile": command(
      P.ReconcileInput,
      Effect.fnUntraced(function* (input) {
        if (input.authorization._tag !== "PredecessorStopped") {
          return yield* new AuthenticationError({ reason: "forbidden" })
        }
        return yield* execution.reconcile(principal, input)
      }),
    ),
    "/api/execution/attempt": command(P.ExecutionRef, (input) =>
      execution.getAttempt(principal, input),
    ),
    "/api/execution/attempts": command(P.ListAttemptsInput, (input) =>
      execution.listAttempts(principal, input),
    ),
    "/api/execution/snapshot": command(P.SnapshotInput, (input) =>
      execution.snapshot(principal, input.execution, input),
    ),
    "/api/execution/controls": command(P.ListControlsInput, (input) =>
      execution.listControls(principal, input),
    ),
    "/api/execution/acknowledge-control": command(
      P.AcknowledgeControlInput,
      (input) => execution.acknowledgeControl(principal, input),
    ),
    "/api/execution/events": command(EventsInput, (input) =>
      execution.events(principal, input),
    ),
  })

  const dispatch = Effect.fnUntraced(function* (request: Request) {
    const url = new URL(request.url)
    const path = url.pathname
    if (
      path === "/api/host" ||
      path === "/api/activity" ||
      path === "/api/sentry" ||
      path === "/api/memory"
    ) {
      yield* authorizeWorkspace(request, options)
      if (request.method !== "GET")
        return failureResponse("method_not_allowed", 405)
      return failureResponse("not_configured", 503)
    }
    if (
      path === "/api/memory/add" ||
      path === "/api/memory/action" ||
      path === "/api/memory/notes/sync" ||
      path === "/api/memory/notes/unsync"
    ) {
      yield* authorizeWorkspace(request, options)
      if (request.method !== "POST")
        return failureResponse("method_not_allowed", 405)
      return failureResponse("not_configured", 503)
    }
    if (
      path.startsWith("/api/todos") ||
      path.startsWith("/api/notes") ||
      path.startsWith("/api/metadata") ||
      path.startsWith("/api/catalog")
    ) {
      yield* authorizeWorkspace(request, options)
      if (request.method === "GET") {
        const query: Record<string, unknown> = Object.fromEntries(
          url.searchParams,
        )
        if (query.limit !== undefined) query.limit = Number(query.limit)
        if (path === "/api/todos")
          return jsonResponse(
            yield* todos.list(yield* decode(T.List, { limit: 50, ...query })),
          )
        if (path === "/api/notes")
          return jsonResponse(
            yield* notes.list(yield* decode(N.List, { limit: 50, ...query })),
          )
        if (path === "/api/notes/get")
          return jsonResponse(yield* notes.get(yield* decode(N.Get, query)))
        if (path === "/api/catalog")
          return jsonResponse(yield* catalog.get(yield* decode(C.Get, query)))
      }
      if (request.method === "POST") {
        if (path === "/api/todos")
          return yield* workspace["/api/todos/capture"](request)
        if (path === "/api/notes")
          return yield* workspace["/api/notes/capture"](request)
        if (Object.hasOwn(workspace, path)) {
          const entry = Object.entries(workspace).find(([key]) => key === path)
          if (entry !== undefined) return yield* entry[1](request)
        }
      }
      return failureResponse("not_found", 404)
    }
    if (Object.hasOwn(owner, path)) {
      yield* auth.owner(yield* credentialsFromRequest(request))
      if (request.method !== "POST")
        return failureResponse("method_not_allowed", 405)
      const entry = Object.entries(owner).find(([key]) => key === path)
      if (entry !== undefined) return yield* entry[1](request)
    }
    if (
      path.startsWith("/api/execution/") ||
      path === "/api/machines/connect" ||
      path === "/api/machines/heartbeat" ||
      path === "/api/machines/capabilities"
    ) {
      const principal = yield* auth.machine(
        yield* credentialsFromRequest(request),
      )
      if (principal._tag !== "Machine")
        return yield* new AuthenticationError({ reason: "forbidden" })
      const machineId = yield* decode(P.MachineId, principal.machineId)
      if (request.method !== "POST")
        return failureResponse("method_not_allowed", 405)
      const entry = Object.entries(machineRoutes(machineId)).find(
        ([key]) => key === path,
      )
      if (entry !== undefined) return yield* entry[1](request)
    }
    return failureResponse("not_found", 404)
  })

  return {
    handle: (request: Request) =>
      dispatch(request).pipe(
        Effect.catch((error) => Effect.succeed(errorResponse(error))),
      ),
  }
})

export const makeHandler = Effect.fnUntraced(function* (options: Options) {
  const routes = yield* make(options)
  const persistence = yield* makePersistenceHandler
  return Effect.fnUntraced(function* (request: Request) {
    if (new URL(request.url).pathname === "/mcp")
      return yield* Mcp.handle(request, options)
    const persisted = yield* persistence(request)
    if (persisted !== undefined) return persisted
    return yield* routes.handle(request)
  })
})
