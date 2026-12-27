# chad mobile

A single-user reminders and notes app. Data stays on the phone; it does not sync with chad yet.

- `src/` is state, rules and what each screen shows, in TypeScript with Effect SwiftUI.
- `ios/` is what only Swift can do: the screens (modelled on Reminders and Notes), the storage file and the nagging notifications.

On a Mac with Xcode, Bun and XcodeGen:

```sh
bun scripts/run.ts
bun scripts/import-reminders.ts ~/reminders.json
bun scripts/device.ts
bun scripts/import-reminders.ts ~/reminders.json <device-id>
```

`device.ts` installs on a real phone and needs `CHAD_MOBILE_DEVICE` and `CHAD_MOBILE_TEAM` in the untracked `.env.local`. Import before the first launch; it refuses to overwrite a phone that has data.

The app copies its data to Files > On My iPhone > chad > Backups before each day's first change and keeps 14 days.

Capture without opening the app first: "New Reminder" and "Remind Me" are available to Siri, Spotlight, Shortcuts and the Action button.

Text captures keep stable IDs in a local inbox until the reminder is written and
verified on disk. Restarting between save and acknowledgement replays the same ID
without creating a second reminder. A failed inbox write fails the capture
instead of reporting success. This does not enable cloud sync.

Run `bun run check` for the TypeScript state tests and `bun run test:ios` on a Mac
for capture-inbox persistence, acknowledgement failure and legacy migration tests.

`run.ts` builds, installs and launches on the booted `iPhone 18 Pro` simulator. The import takes a personal export and writes it into the app's container. Never commit that export.

Errors, traces, logs and metrics go to the Sentry project `chad-mobile` when `CHAD_MOBILE_SENTRY_DSN` is set in the untracked `.env.local`. Without it nothing is sent. Reminder titles and note text are never sent.

A reminder pings at its due time, then again at 2, 5, 10, 15, 25, 40, 60, 90, 120, 180 and 240 minutes until it is done or moved. iOS keeps 64 pending notifications per app, so every reminder gets its first ping before any gets a repeat.
