import { $ } from "bun"
import { prepare } from "./build"

const device = process.env.CHAD_MOBILE_DEVICE
if (!device || !process.env.CHAD_MOBILE_TEAM)
  throw new Error("Set CHAD_MOBILE_DEVICE and CHAD_MOBILE_TEAM in .env.local")

// Copies the phone's reminders and notes to this Mac before replacing the
// app, so a bad build or a bad first sync can be undone from here. If the
// phone's data cannot be read, nothing is installed.
async function backup(phone: string) {
  const bundle = "dev.planetaryescape.chad"
  const scratch = (await $`mktemp -d`.text()).trim()
  try {
    const listing = `${scratch}/files.json`
    const listed =
      await $`xcrun devicectl device info files --device ${phone} --domain-type appDataContainer --domain-identifier ${bundle} --json-output ${listing} --quiet`
        .quiet()
        .nothrow()
    if (listed.exitCode !== 0 || !(await Bun.file(listing).exists())) {
      if (process.env.CHAD_MOBILE_FIRST_INSTALL === "1") return
      throw new Error(
        "Could not read the app's data on the phone, so nothing was installed. Unlock the phone and try again; for a first install, set CHAD_MOBILE_FIRST_INSTALL=1.",
      )
    }
    if (!(await Bun.file(listing).text()).includes("store.json")) return
    const target = `backups/store-${new Date().toISOString().replaceAll(":", "-")}.json`
    await $`mkdir -p backups`
    await $`xcrun devicectl device copy from --device ${phone} --domain-type appDataContainer --domain-identifier ${bundle} --source ${"Library/Application Support/store.json"} --destination ${target}`.quiet()
    JSON.parse(await Bun.file(target).text())
    console.log(`Backed up the phone's reminders and notes to mobile/${target}`)
  } finally {
    await $`rm -rf ${scratch}`
  }
}

await prepare()
await backup(device)
await $`xcodebuild -project Chad.xcodeproj -scheme Chad -configuration Release -destination ${`platform=iOS,id=${device}`} -derivedDataPath build/device -allowProvisioningUpdates -quiet build`
await $`xcrun devicectl device install app --device ${device} build/device/Build/Products/Release-iphoneos/Chad.app`
