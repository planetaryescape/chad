import { Context } from "effect"

export class D1Binding extends Context.Service<D1Binding, D1Database>()(
  "chad/cloud/storage/D1Binding",
) {}
