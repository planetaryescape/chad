import { $ } from "bun"
import { prepare } from "./build"
import { simulator } from "./simulator"

const device = await simulator()

await prepare()
await $`xcodebuild -project Chad.xcodeproj -scheme Chad -destination ${`platform=iOS Simulator,id=${device}`} -derivedDataPath build/derived -quiet build`
await $`xcrun simctl install ${device} build/derived/Build/Products/Debug-iphonesimulator/Chad.app`
await $`xcrun simctl launch --terminate-running-process ${device} dev.planetaryescape.chad`
