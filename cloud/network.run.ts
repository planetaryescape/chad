import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Alchemy from "alchemy"
import * as Output from "alchemy/Output"
import { Effect } from "effect"

const hostname = "chad-alerts.planetaryescape.co.za"
const zoneId = "2885518c2f1b49b3598b4214005a447b"

export default Alchemy.Stack(
  "ChadNetwork",
  { providers: Cloudflare.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    const tunnel = yield* Cloudflare.Tunnel.Tunnel("AlertsTunnel", {
      name: "chad-desktop-alerts",
      configSrc: "cloudflare",
      ingress: [
        {
          hostname,
          path: "^/alerts/sentry$",
          service: "http://127.0.0.1:4101",
          originRequest: { connectTimeout: 5 },
        },
        { service: "http_status:404" },
      ],
      adopt: false,
    })
    yield* Cloudflare.DNS.Record("AlertsHostname", {
      zoneId,
      name: hostname,
      type: "CNAME",
      content: Output.map(tunnel.tunnelId, (id) => `${id}.cfargotunnel.com`),
      proxied: true,
      ttl: "1",
    })
    return { tunnelId: tunnel.tunnelId, hostname }
  }),
)
