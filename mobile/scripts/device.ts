import { $ } from "bun"
import { prepare } from "./build"

const device = process.env.CHAD_MOBILE_DEVICE
if (!device || !process.env.CHAD_MOBILE_TEAM)
  throw new Error("Set CHAD_MOBILE_DEVICE and CHAD_MOBILE_TEAM in .env.local")

await prepare()
await $`xcodebuild -project Chad.xcodeproj -scheme Chad -configuration Release -destination ${`platform=iOS,id=${device}`} -derivedDataPath build/device -allowProvisioningUpdates -quiet build`
await $`xcrun devicectl device install app --device ${device} build/device/Build/Products/Release-iphoneos/Chad.app`
