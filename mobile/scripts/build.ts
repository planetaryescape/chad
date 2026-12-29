import { $ } from "bun"

$.cwd(`${import.meta.dir}/..`)
$.env({
  ...process.env,
  CHAD_MOBILE_SENTRY_DSN: process.env.CHAD_MOBILE_SENTRY_DSN ?? "",
  CHAD_MOBILE_TEAM: process.env.CHAD_MOBILE_TEAM ?? "",
  CHAD_WORKSPACE_URL: process.env.CHAD_WORKSPACE_URL ?? "",
})

export async function prepare(): Promise<void> {
  await $`bun install --frozen-lockfile --ignore-scripts`
  await $`bun build src/app.ts --target=browser --format=iife --conditions=production --minify --outfile=build/app.js`
  await $`xcodegen generate --quiet`
}
