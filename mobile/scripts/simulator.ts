import { $ } from "bun"

const name = "iPhone 18 Pro"

export async function simulator(): Promise<string> {
  const listed: { devices: Record<string, { name: string; udid: string }[]> } =
    await $`xcrun simctl list devices booted --json`.json()
  const device = Object.values(listed.devices)
    .flat()
    .find((candidate) => candidate.name === name)
  if (!device) throw new Error(`Boot the ${name} simulator first`)
  return device.udid
}
