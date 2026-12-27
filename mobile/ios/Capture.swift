import AppIntents
import Foundation

/// Captures wait here until the app has loaded its data, so a cold start cannot drop one.
/// An empty entry means "open the composer".
enum CaptureInbox {
    static let changed = Notification.Name("chad.capture.changed")
    private static let key = "capture.pending"

    static func add(_ text: String) {
        let pending = UserDefaults.standard.stringArray(forKey: key) ?? []
        UserDefaults.standard.set(pending + [text], forKey: key)
        NotificationCenter.default.post(name: changed, object: nil)
    }

    static func take() -> [String] {
        let pending = UserDefaults.standard.stringArray(forKey: key) ?? []
        UserDefaults.standard.removeObject(forKey: key)
        return pending
    }
}

struct NewReminderIntent: AppIntent {
    static let title: LocalizedStringResource = "New Reminder"
    static let supportedModes: IntentModes = .foreground

    @MainActor func perform() async throws -> some IntentResult {
        CaptureInbox.add("")
        return .result()
    }
}

struct RemindMeIntent: AppIntent {
    static let title: LocalizedStringResource = "Remind Me"
    static let supportedModes: IntentModes = .foreground

    @Parameter(title: "Reminder", requestValueDialog: "What should I remind you about?")
    var text: String

    @MainActor func perform() async throws -> some IntentResult {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty { CaptureInbox.add(trimmed) }
        return .result()
    }
}

struct ChadShortcuts: AppShortcutsProvider {
    static var appShortcuts: [AppShortcut] {
        AppShortcut(
            intent: NewReminderIntent(),
            phrases: ["New reminder in \(.applicationName)"],
            shortTitle: "New Reminder",
            systemImageName: "plus"
        )
        AppShortcut(
            intent: RemindMeIntent(),
            phrases: ["Remind me in \(.applicationName)", "Add to \(.applicationName)"],
            shortTitle: "Remind Me",
            systemImageName: "bell"
        )
    }
}
