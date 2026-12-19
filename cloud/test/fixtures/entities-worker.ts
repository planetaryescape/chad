import {
  makeDurableObjectBridge,
  makeWorkerBridge,
} from "@alchemy.run/cloudflare/Bridge"
import { DurableObject, WorkerEntrypoint } from "cloudflare:workers"
import { Context, Effect } from "effect"
import entrypoint from "./entities-pool.ts"

const meta = {
  entrypoint: Effect.gen(function* () {
    const context = yield* Effect.context<never>()
    // SAFETY: The generated bridge supplies this complete context; its service map is preserved unchanged.
    return yield* Effect.setContext(
      entrypoint,
      Context.makeUnsafe<unknown>(context.mapUnsafe),
    )
  }),
  stack: { name: "chad-entities-proof", stage: "test" },
}
const bridge = makeDurableObjectBridge(DurableObject, meta)

const EntityBridge = bridge("ClusterEntity")

export class ClusterEntity extends DurableObject {
  readonly #inner: object

  constructor(state: DurableObjectState, bindings: Cloudflare.Env) {
    super(state, bindings)
    this.#inner = new EntityBridge(state, bindings)
  }

  async #call(name: string, ...args: ReadonlyArray<unknown>): Promise<unknown> {
    const method: unknown = Reflect.get(this.#inner, name)
    if (typeof method !== "function") {
      throw new Error(`Alchemy bridge does not implement ${name}`)
    }
    return Reflect.apply(method, this.#inner, args)
  }

  ask(payload: string) {
    return this.#call("ask", payload)
  }

  tell(payload: string) {
    return this.#call("tell", payload)
  }

  interrupt(requestId: string) {
    return this.#call("interrupt", requestId)
  }

  stream(payload: string) {
    return this.#call("stream", payload)
  }

  async fetch(request: Request) {
    const response = await this.#call("fetch", request)
    if (!(response instanceof Response)) {
      throw new Error("Alchemy bridge returned an invalid response")
    }
    return response
  }

  async alarm() {
    await this.#call("alarm")
  }
}
export class ClusterScheduled extends bridge("ClusterScheduled") {}
export class ClusterWorkflow extends bridge("ClusterWorkflow") {}
export default makeWorkerBridge(WorkerEntrypoint, meta)
