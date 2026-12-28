export interface IsolationPolicy {
  readonly machineId: string
  readonly cloudOrigin: string
  readonly relay: { readonly host: string; readonly port: number }
  readonly dnsForwarder: { readonly host: string; readonly port: number }
  readonly markerPath: string
  readonly maxBodyBytes: number
}

export const isolation: IsolationPolicy = {
  machineId: "nix-desktop",
  cloudOrigin: "https://chad.local.pxp.sh",
  relay: { host: "100.110.29.82", port: 18443 },
  dnsForwarder: { host: "169.254.1.1", port: 53 },
  markerPath: "/run/chad-isolation/ready.json",
  maxBodyBytes: 8 * 1024 * 1024,
}

export const blockedIpv4: ReadonlyArray<string> = [
  "0.0.0.0/8",
  "10.0.0.0/8",
  "100.64.0.0/10",
  "127.0.0.0/8",
  "169.254.0.0/16",
  "172.16.0.0/12",
  "192.168.0.0/16",
]

export const blockedIpv6: ReadonlyArray<string> = [
  "fc00::/7",
  "fd7a:115c:a1e0::/48",
  "fe80::/10",
]

const parseIpv4 = (address: string) => {
  const parts = address.split(".")
  if (parts.length !== 4) return undefined
  const octets: Array<number> = []
  for (const part of parts) {
    if (!/^(0|[1-9][0-9]{0,2})$/.test(part)) return undefined
    const value = Number(part)
    if (value < 0 || value > 255) return undefined
    octets.push(value)
  }
  return octets
}

const matchesIpv4 = (address: Array<number>, cidr: string) => {
  const [base, bitsText] = cidr.split("/")
  if (base === undefined || bitsText === undefined) return false
  const network = parseIpv4(base)
  const bits = Number(bitsText)
  if (network === undefined || !Number.isInteger(bits)) return false
  if (bits < 0 || bits > 32) return false
  for (let bit = 0; bit < bits; bit++) {
    const index = Math.floor(bit / 8)
    const mask = 1 << (7 - (bit % 8))
    if (((address[index] ?? 0) & mask) !== ((network[index] ?? 0) & mask)) {
      return false
    }
  }
  return true
}

const parseIpv6 = (address: string) => {
  const lower = address.toLowerCase()
  if (lower.includes(".")) return undefined
  const halves = lower.split("::")
  if (halves.length > 2) return undefined
  const parseGroups = (part: string) =>
    part === ""
      ? []
      : part.split(":").map((group) => {
          if (!/^[0-9a-f]{1,4}$/.test(group)) return undefined
          return Number.parseInt(group, 16)
        })
  const left = parseGroups(halves[0] ?? "")
  const right = halves.length === 2 ? parseGroups(halves[1] ?? "") : []
  if (left.some((group) => group === undefined)) return undefined
  if (right.some((group) => group === undefined)) return undefined
  const leftGroups = left.map((group) => group ?? 0)
  const rightGroups = right.map((group) => group ?? 0)
  const zeros = 8 - leftGroups.length - rightGroups.length
  if (halves.length === 1) {
    if (leftGroups.length !== 8) return undefined
    return leftGroups
  }
  if (zeros < 0) return undefined
  return [
    ...leftGroups,
    ...Array.from({ length: zeros }, () => 0),
    ...rightGroups,
  ]
}

const matchesIpv6 = (address: Array<number>, cidr: string) => {
  const [base, bitsText] = cidr.split("/")
  if (base === undefined || bitsText === undefined) return false
  const network = parseIpv6(base)
  const bits = Number(bitsText)
  if (network === undefined || !Number.isInteger(bits)) return false
  if (bits < 0 || bits > 128) return false
  for (let bit = 0; bit < bits; bit++) {
    const index = Math.floor(bit / 16)
    const mask = 1 << (15 - (bit % 16))
    if (((address[index] ?? 0) & mask) !== ((network[index] ?? 0) & mask)) {
      return false
    }
  }
  return true
}

export type EgressDecision =
  | "allow-loopback"
  | "allow-established"
  | "allow-relay"
  | "allow-dns"
  | "deny-private"
  | "allow-public"

export interface EgressInput {
  readonly family: "ipv4" | "ipv6"
  readonly address: string
  readonly port: number
  readonly protocol?: "tcp" | "udp"
  readonly loopback?: boolean
  readonly established?: boolean
}

export const evaluateEgress = (input: EgressInput): EgressDecision => {
  if (input.family === "ipv4") {
    const parsed = parseIpv4(input.address)
    if (parsed === undefined) return "deny-private"
    const loopback =
      input.loopback === true ||
      (parsed[0] === 127 &&
        parsed[1] === 0 &&
        parsed[2] === 0 &&
        parsed[3] === 1)
    if (loopback) return "allow-loopback"
    if (input.established === true) return "allow-established"
    if (
      input.protocol === "tcp" &&
      input.address === isolation.relay.host &&
      input.port === isolation.relay.port
    ) {
      return "allow-relay"
    }
    if (
      (input.protocol === "tcp" || input.protocol === "udp") &&
      input.address === isolation.dnsForwarder.host &&
      input.port === isolation.dnsForwarder.port
    ) {
      return "allow-dns"
    }
    if (blockedIpv4.some((cidr) => matchesIpv4(parsed, cidr))) {
      return "deny-private"
    }
    return "allow-public"
  }
  const parsed = parseIpv6(input.address)
  if (parsed === undefined) return "deny-private"
  const loopback =
    input.loopback === true ||
    (parsed.slice(0, 7).every((group) => group === 0) && parsed[7] === 1)
  if (loopback) return "allow-loopback"
  if (input.established === true) return "allow-established"
  if (blockedIpv6.some((cidr) => matchesIpv6(parsed, cidr))) {
    return "deny-private"
  }
  return "allow-public"
}

const ipv4RuleLines = () => [
  "-P INPUT ACCEPT",
  "-P FORWARD ACCEPT",
  "-P OUTPUT ACCEPT",
  "-N CHAD_EGRESS",
  "-A OUTPUT -j CHAD_EGRESS",
  "-A CHAD_EGRESS -o lo -j RETURN",
  "-A CHAD_EGRESS -m conntrack --ctstate RELATED,ESTABLISHED -j RETURN",
  `-A CHAD_EGRESS -d ${isolation.relay.host}/32 -p tcp -m tcp --dport ${isolation.relay.port} -j RETURN`,
  `-A CHAD_EGRESS -d ${isolation.dnsForwarder.host}/32 -p udp -m udp --dport ${isolation.dnsForwarder.port} -j RETURN`,
  `-A CHAD_EGRESS -d ${isolation.dnsForwarder.host}/32 -p tcp -m tcp --dport ${isolation.dnsForwarder.port} -j RETURN`,
  ...blockedIpv4.map((cidr) => `-A CHAD_EGRESS -d ${cidr} -j DROP`),
]

const ipv6RuleLines = () => [
  "-P INPUT ACCEPT",
  "-P FORWARD ACCEPT",
  "-P OUTPUT ACCEPT",
  "-N CHAD_EGRESS",
  "-A OUTPUT -j CHAD_EGRESS",
  "-A CHAD_EGRESS -o lo -j RETURN",
  "-A CHAD_EGRESS -m conntrack --ctstate RELATED,ESTABLISHED -j RETURN",
  ...blockedIpv6.map((cidr) => `-A CHAD_EGRESS -d ${cidr} -j DROP`),
]

export const renderIpv4Firewall = () => `*filter
:INPUT ACCEPT [0:0]
:FORWARD ACCEPT [0:0]
:OUTPUT ACCEPT [0:0]
:CHAD_EGRESS - [0:0]
-A OUTPUT -j CHAD_EGRESS
-A CHAD_EGRESS -o lo -j RETURN
-A CHAD_EGRESS -m conntrack --ctstate RELATED,ESTABLISHED -j RETURN
-A CHAD_EGRESS -d ${isolation.relay.host}/32 -p tcp -m tcp --dport ${isolation.relay.port} -j RETURN
-A CHAD_EGRESS -d ${isolation.dnsForwarder.host}/32 -p udp -m udp --dport ${isolation.dnsForwarder.port} -j RETURN
-A CHAD_EGRESS -d ${isolation.dnsForwarder.host}/32 -p tcp -m tcp --dport ${isolation.dnsForwarder.port} -j RETURN
${blockedIpv4.map((cidr) => `-A CHAD_EGRESS -d ${cidr} -j DROP`).join("\n")}
COMMIT
`

export const renderIpv6Firewall = () => `*filter
:INPUT ACCEPT [0:0]
:FORWARD ACCEPT [0:0]
:OUTPUT ACCEPT [0:0]
:CHAD_EGRESS - [0:0]
-A OUTPUT -j CHAD_EGRESS
-A CHAD_EGRESS -o lo -j RETURN
-A CHAD_EGRESS -m conntrack --ctstate RELATED,ESTABLISHED -j RETURN
${blockedIpv6.map((cidr) => `-A CHAD_EGRESS -d ${cidr} -j DROP`).join("\n")}
COMMIT
`

export const normalizeRuleText = (text: string) =>
  text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)

const exactRules = (text: string, expected: ReadonlyArray<string>) => {
  const actual = normalizeRuleText(text)
  if (actual.length !== expected.length) return false
  return actual.every((line, index) => line === expected[index])
}

export const renderIpv4Summary = () => ipv4RuleLines().join("\n")
export const renderIpv6Summary = () => ipv6RuleLines().join("\n")

export const verifyIpv4FirewallText = (text: string) =>
  exactRules(text, ipv4RuleLines())

export const verifyIpv6FirewallText = (text: string) =>
  exactRules(text, ipv6RuleLines())
