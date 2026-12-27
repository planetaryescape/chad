import { $ } from "bun"
import { simulator } from "./simulator"

$.cwd(`${import.meta.dir}/..`)
$.env({
  ...process.env,
  CHAD_MOBILE_SENTRY_DSN: process.env.CHAD_MOBILE_SENTRY_DSN ?? "",
})

const device = await simulator()

await $`bun install --frozen-lockfile --ignore-scripts`
await $`bun build src/app.ts --target=browser --format=iife --conditions=production --minify --outfile=build/app.js`
await $`xcodegen generate --quiet`
await $`xcodebuild -project Chad.xcodeproj -scheme Chad -destination ${`platform=iOS Simulator,id=${device}`} -derivedDataPath build/derived -quiet build`
await $`xcrun simctl install ${device} build/derived/Build/Products/Debug-iphonesimulator/Chad.app`
await $`xcrun simctl launch --terminate-running-process ${device} dev.planetaryescape.chad`
