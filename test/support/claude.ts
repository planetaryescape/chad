import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import type { ModelOptions } from "clanka/ClaudeAgent"

type QueryFunction = NonNullable<ModelOptions["query"]>
type Query = ReturnType<QueryFunction>
type Message = Query extends AsyncGenerator<infer A, void> ? A : never
type Input =
  Parameters<Query["streamInput"]>[0] extends AsyncIterable<infer A> ? A : never
type Assistant = Extract<Message, { type: "assistant" }>
type Result = Extract<Message, { type: "result"; subtype: "success" }>

const usage: Result["usage"] = {
  input_tokens: 10,
  output_tokens: 2,
  cache_creation_input_tokens: 0,
  cache_read_input_tokens: 0,
  cache_creation: {
    ephemeral_1h_input_tokens: 0,
    ephemeral_5m_input_tokens: 0,
  },
  fallback_credit: null,
  inference_geo: "",
  iterations: [],
  output_tokens_details: { thinking_tokens: 0 },
  server_tool_use: { web_fetch_requests: 0, web_search_requests: 0 },
  service_tier: "standard",
  speed: "standard",
}

const frame = {
  uuid: "00000000-0000-4000-8000-000000000001",
  session_id: "claude-fake",
  parent_tool_use_id: null,
} as const

const assistant = (content: Assistant["message"]["content"]): Assistant => ({
  ...frame,
  type: "assistant",
  message: {
    id: "msg_fake",
    type: "message",
    role: "assistant",
    model: "claude-fake",
    content,
    container: null,
    context_management: null,
    diagnostics: null,
    stop_details: null,
    stop_reason: null,
    stop_sequence: null,
    usage,
  },
})

const result = (text: string, failed: boolean): Result => ({
  ...frame,
  type: "result",
  subtype: "success",
  is_error: failed,
  ...(failed ? { api_error_status: 401 } : {}),
  result: text,
  stop_reason: "end_turn",
  duration_ms: 1,
  duration_api_ms: 1,
  num_turns: 1,
  total_cost_usd: 0,
  usage,
  modelUsage: {},
  permission_denials: [],
})

interface Session {
  readonly withTools: boolean
  readonly inputs: Array<Input>
  readonly results: Array<unknown>
  closed: boolean
}

interface HeldTurn {
  readonly reached: PromiseWithResolvers<Session>
  readonly closed: PromiseWithResolvers<void>
  readonly cleaned: PromiseWithResolvers<void>
}

const unsupported = () =>
  Promise.reject(new Error("Unexpected Claude SDK control request"))

export const fakeClaude = () => {
  const sessions: Array<Session> = []
  let rejected: string | undefined
  let heldTurn: HeldTurn | undefined
  const query: QueryFunction = ({ prompt, options }) => {
    if (typeof prompt === "string" || options === undefined) {
      throw new Error("Expected a streaming Claude SDK query")
    }
    const session: Session = {
      withTools: options.mcpServers?.["clanka"]?.type === "sdk",
      inputs: [],
      results: [],
      closed: false,
    }
    sessions.push(session)
    const closed = Promise.withResolvers<void>()
    let holding: HeldTurn | undefined
    const iterator = prompt[Symbol.asyncIterator]()
    const run = async function* (): AsyncGenerator<Message, void> {
      let client: Client | undefined
      let turns = 0
      try {
        for (;;) {
          const next = await Promise.race([
            iterator.next(),
            closed.promise.then(() => undefined),
          ])
          if (next === undefined || next.done) return
          session.inputs.push(next.value)
          const server = options.mcpServers?.["clanka"]
          if (server?.type === "sdk" && heldTurn !== undefined) {
            holding = heldTurn
            heldTurn = undefined
            yield {
              ...frame,
              type: "stream_event",
              event: {
                type: "content_block_start",
                index: 0,
                content_block: { type: "text", text: "", citations: null },
              },
            }
            yield {
              ...frame,
              type: "stream_event",
              event: {
                type: "content_block_delta",
                index: 0,
                delta: { type: "text_delta", text: "Still working" },
              },
            }
            holding.reached.resolve(session)
            await closed.promise
            return
          }
          if (server?.type === "sdk" && turns === 0) {
            const [local, remote] = InMemoryTransport.createLinkedPair()
            await server.instance.connect(remote)
            client = new Client({ name: "claude-fake", version: "0.0.0" })
            await client.connect(local)
            const pending = client.callTool({
              name: "execute",
              arguments: { script: 'console.log("claude-native-proof")' },
              _meta: { "claudecode/toolUseId": "toolu_fake" },
            })
            yield assistant([
              {
                type: "tool_use",
                id: "toolu_fake",
                name: "mcp__clanka__execute",
                input: { script: 'console.log("claude-native-proof")' },
              },
            ])
            yield {
              ...frame,
              type: "stream_event",
              event: { type: "message_stop" },
            }
            session.results.push(await pending)
          }
          const failed = options.model === rejected
          let text = "OK"
          if (server?.type === "sdk") {
            text = turns === 0 ? "Executed native tool." : "History continued."
          }
          if (failed) text = "Fake Claude authentication failed"
          yield assistant([{ type: "text", text, citations: null }])
          yield result(text, failed)
          turns++
          if (server?.type !== "sdk") return
        }
      } finally {
        await client?.close()
        holding?.cleaned.resolve()
      }
    }
    return Object.assign(run(), {
      initializationResult: async () => ({
        commands: [],
        agents: [],
        output_style: "default",
        available_output_styles: [],
        models: [],
        account: {},
        claude_code_version: "2.1.248",
      }),
      close: () => {
        session.closed = true
        closed.resolve()
        holding?.closed.resolve()
      },
      interrupt: unsupported,
      setPermissionMode: unsupported,
      setMcpPermissionModeOverride: unsupported,
      setModel: unsupported,
      setMaxThinkingTokens: unsupported,
      applyFlagSettings: unsupported,
      updateSettings: unsupported,
      reinitialize: unsupported,
      supportedCommands: unsupported,
      supportedModels: unsupported,
      supportedAgents: unsupported,
      mcpServerStatus: unsupported,
      getContextUsage: unsupported,
      usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: unsupported,
      readFile: unsupported,
      reloadPlugins: unsupported,
      reloadSkills: unsupported,
      reloadOutputStyles: unsupported,
      accountInfo: unsupported,
      rewindFiles: unsupported,
      seedReadState: unsupported,
      reconnectMcpServer: unsupported,
      toggleMcpServer: unsupported,
      readMcpResource: unsupported,
      setMcpServers: unsupported,
      streamInput: unsupported,
      stopTask: unsupported,
      backgroundTasks: unsupported,
    })
  }
  return {
    sessions,
    runtime: { query, executable: "/fake/claude" },
    reject: (model: string) => {
      rejected = model
    },
    holdNextTurn: () => {
      if (heldTurn !== undefined) {
        throw new Error("A Claude turn is already waiting to be held")
      }
      const held: HeldTurn = {
        reached: Promise.withResolvers<Session>(),
        closed: Promise.withResolvers<void>(),
        cleaned: Promise.withResolvers<void>(),
      }
      heldTurn = held
      return {
        reached: held.reached.promise,
        closed: held.closed.promise,
        cleaned: held.cleaned.promise,
      }
    },
  }
}
