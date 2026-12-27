import { $ } from "bun"

$.cwd(`${import.meta.dir}/..`)

await $`bun install --frozen-lockfile --ignore-scripts`
await $`bun build src/app.ts --target=browser --format=iife --conditions=production --minify --outfile=build/app.js`
await $`xcodegen generate --quiet`
await $`xcodebuild -project Chad.xcodeproj -scheme Chad -destination ${"platform=iOS Simulator,name=iPhone 18 Pro"} -derivedDataPath build/derived -quiet build`
await $`xcrun simctl install booted build/derived/Build/Products/Debug-iphonesimulator/Chad.app`
await $`xcrun simctl launch --terminate-running-process booted dev.planetaryescape.chad`
