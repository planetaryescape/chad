# chad mobile

A single-user reminders and notes app. Data stays on the phone; it does not sync with chad yet.

- `src/` is state, rules and what each screen shows, in TypeScript with Effect SwiftUI.
- `ios/` is what only Swift can do: the screens (modelled on Reminders and Notes), the storage file and the nagging notifications.

On a Mac with Xcode, Bun and XcodeGen:

```sh
bun scripts/run.ts
bun scripts/import-reminders.ts ~/reminders.json
```

`run.ts` builds, installs and launches on the booted `iPhone 18 Pro` simulator. The import takes a personal export and writes it into the app's container. Never commit that export.

A reminder pings at its due time, then again at 2, 5, 10, 15, 25, 40, 60, 90, 120, 180 and 240 minutes until it is done or moved. iOS keeps 64 pending notifications per app, so every reminder gets its first ping before any gets a repeat.
