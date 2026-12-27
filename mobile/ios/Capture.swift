import AppIntents
import Foundation

@MainActor
enum CaptureInbox {
    static let changed = Notification.Name("chad.capture.changed")
    private static let store = CaptureStore(
        url: URL.applicationSupportDirectory.appending(path: "captures.json"),
        defaults: .standard,
        legacyKey: "capture.pending"
    )

    static func openComposer() throws {
        try add(.openComposer(id: newID()))
    }

    static func add(_ text: String) throws {
        try add(.reminder(id: newID(), text: text))
    }

    private static func add(_ capture: Capture) throws {
        try store.add(capture)
        NotificationCenter.default.post(name: changed, object: nil)
    }

    static func pending() throws -> [Capture] {
        try store.pending()
    }

    static func acknowledge(_ ids: Set<String>) throws {
        try store.acknowledge(ids)
    }

    static func acknowledgeCaptures(_ captures: Set<CaptureReference>) throws {
        try store.acknowledgeCaptures(captures)
    }

    static func reminderIDs() throws -> Set<String> {
        try store.reminderIDs()
    }

    static func noteIDs() throws -> Set<String> {
        try store.noteIDs()
    }

    static func appendReferences() throws -> Set<VoiceAppendReference> {
        try store.appendReferences()
    }

    static func addVoice(_ capture: Capture) throws {
        try store.addVoice(capture)
        NotificationCenter.default.post(name: changed, object: nil)
    }

    static func consumeVoiceReceipt(_ id: String) throws {
        try store.consumeVoiceReceipt(id)
    }

    static func addVoiceDiscardReceipt(_ id: String) throws {
        try store.addVoiceDiscardReceipt(id)
    }

    static func retry() {
        NotificationCenter.default.post(name: changed, object: nil)
    }
}

struct NewReminderIntent: AppIntent {
    static let title: LocalizedStringResource = "New Reminder"
    static let supportedModes: IntentModes = .foreground

    @MainActor func perform() async throws -> some IntentResult {
        try CaptureInbox.openComposer()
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
        if !trimmed.isEmpty { try CaptureInbox.add(trimmed) }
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
