import { expect, it } from "vitest"
import {
  sanitizeUrl,
  summarizeIsolationConfig,
} from "../scripts/executor-isolation-config.ts"

const secret = "SENTINEL_SECRET_NEVER_PRINT"

it("whitelists runtime isolation metadata without exposing config secret values", () => {
  const summary = summarizeIsolationConfig({
    chad: {
      plugins: {
        asphodel: {
          enabled: true,
          settings: {
            url: `http://127.0.0.1:7720/?token=${secret}`,
            token: secret,
            bank: secret,
          },
        },
        todos: {
          enabled: true,
          settings: {
            http: {
              enabled: true,
              host: "0.0.0.0",
              port: 8788,
              allowedHosts: ["127.0.0.1:8788"],
              allowedOrigins: ["https://example.test"],
              browserLogin: secret,
            },
          },
        },
        custom: {
          settings: {
            endpoint: `https://example.test/api?token=${secret}`,
            token: secret,
          },
        },
      },
      unrelated: secret,
    },
    mcp: {
      mcpServers: {
        executor: {
          type: "http",
          url: `https://executor.test/mcp?token=${secret}`,
          headers: { Authorization: secret },
          oauth: { clientSecret: secret },
        },
        browse: {
          command: "/data/home/.local/bin/browse",
          args: ["mcp", secret],
          env: { SECRET_ENV: secret },
        },
      },
    },
    model: "openai/gpt-6.1-sol",
    env: {
      CHAD_CLOUD_URL: "https://chad.local.pxp.sh/?x=secret",
      CHAD_CLOUD_MACHINE_ID: "nix-desktop",
      CHAD_CLOUD_WORKSPACE_ID: "personal",
      CHAD_CLOUD_CONNECTOR_CONNECTIONS: "discord",
      CHAD_CLOUD_MACHINE_TOKEN: secret,
      CHAD_OPENAI_API_URL: `https://user:${secret}@openai.test/v1?key=${secret}`,
      NO_PROXY: `localhost,${secret}`,
      ASPHODEL_TOKEN: secret,
    },
  })
  const output = JSON.stringify(summary)
  expect(output).not.toContain(secret)
  expect(output).not.toContain("clientSecret")
  expect(output).not.toContain("browserLogin")
  expect(output).not.toContain("SENTINEL")
  expect(summary.cloud).toEqual({
    url: "https://chad.local.pxp.sh",
    machineId: "nix-desktop",
    workspaceId: "personal",
    connectorConnections: ["discord"],
  })
  expect(summary.model).toBe("openai/gpt-6.1-sol")
  expect(summary.chad?.plugins["asphodel"]).toMatchObject({
    enabled: true,
    urls: { url: "http://127.0.0.1:7720" },
    settingKeys: ["bank", "token", "url"],
    templateNames: [],
  })
  expect(summary.chad?.plugins["custom"]).toMatchObject({
    urls: { endpoint: "https://example.test/api" },
  })
  expect(summary.chad?.plugins["todos"]?.http).toEqual({
    enabled: true,
    host: "0.0.0.0",
    port: 8788,
    allowedHosts: ["127.0.0.1:8788"],
    allowedOrigins: ["https://example.test"],
  })
  expect(summary.mcp?.servers["executor"]).toEqual({
    kind: "http",
    url: "https://executor.test/mcp",
    command: null,
    argCount: 0,
    envKeys: [],
    headerKeys: ["Authorization"],
    oauth: true,
    templateNames: [],
  })
  expect(summary.mcp?.servers["browse"]).toMatchObject({
    kind: "stdio",
    command: "browse",
    argCount: 2,
    envKeys: ["SECRET_ENV"],
  })
  expect(summary.environment.secretPresence["CHAD_CLOUD_MACHINE_TOKEN"]).toBe(
    true,
  )
  expect(summary.environment.urls["NO_PROXY"]).toBe("configured")
  expect(summary.environment.keys).toContain("CHAD_CLOUD_MACHINE_TOKEN")
  expect(summary.environment.nonEmpty["CHAD_CLOUD_MACHINE_TOKEN"]).toBe(true)
  expect(summary.environment.unsafePreloadKeys).toEqual([])
  const unsafe = summarizeIsolationConfig({
    chad: {},
    mcp: {},
    env: { NODE_OPTIONS: secret, LD_PRELOAD: secret },
  })
  expect(unsafe.environment.unsafePreloadKeys).toEqual([
    "NODE_OPTIONS",
    "LD_PRELOAD",
  ])
  expect(JSON.stringify(unsafe)).not.toContain(secret)
  expect(sanitizeUrl("file:///etc/passwd")).toBeUndefined()
  expect(sanitizeUrl("not a url")).toBeUndefined()
  expect(sanitizeUrl(`https://user:${secret}@example.test/api`)).toBeUndefined()
})
