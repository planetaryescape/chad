import EffectSwiftUI
import Foundation
import SwiftUI

enum StoreFile {
    enum WriteError: LocalizedError {
        case unverified, changed, staleVoice
        var errorDescription: String? {
            switch self {
            case .unverified: "The save could not be verified."
            case .changed: "The saved data changed. Pending changes need attention."
            case .staleVoice: "The voice capture is no longer pending."
            }
        }
    }
    static let changed = Notification.Name("chad.store.changed")
    static let empty = #"{"items":[],"notes":[]}"#
    private static let lock = NSRecursiveLock()

    static var url: URL {
        URL.applicationSupportDirectory.appending(path: "store.json")
    }

    static func read() -> String {
        lock.lock()
        defer { lock.unlock() }
        return readUnlocked()
    }

    private static func readUnlocked() -> String {
        guard FileManager.default.fileExists(atPath: url.path) else { return empty }
        do {
            return try String(contentsOf: url, encoding: .utf8)
        } catch {
            Telemetry.failure("store.read", error)
            return ""
        }
    }

    /// Keeps the file as it stood before each day's first write. Visible in the Files app.
    private static func backUp() {
        let files = FileManager.default
        guard files.fileExists(atPath: url.path) else { return }
        let folder = URL.documentsDirectory.appending(path: "Backups")
        let day = Date.now.formatted(.iso8601.year().month().day())
        let copy = folder.appending(path: "store-\(day).json")
        guard !files.fileExists(atPath: copy.path) else { return }
        do {
            try files.createDirectory(at: folder, withIntermediateDirectories: true)
            try files.copyItem(at: url, to: copy)
            let copies = try files.contentsOfDirectory(at: folder, includingPropertiesForKeys: nil)
                .sorted { $0.lastPathComponent < $1.lastPathComponent }
            for old in copies.dropLast(14) { try files.removeItem(at: old) }
        } catch {
            Telemetry.failure("store.backup", error)
        }
    }

    @discardableResult
    static func write(_ json: String, expected: String) throws -> String {
        lock.lock()
        defer { lock.unlock() }
        guard VoiceStoreGuard.matches(actual: readUnlocked(), expected: expected) else { throw WriteError.changed }
        return try writeUnlocked(json)
    }

    private static func writeUnlocked(_ json: String) throws -> String {
        try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        backUp()
        try Data(json.utf8).write(to: url, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
        let persisted = try String(contentsOf: url, encoding: .utf8)
        guard persisted == json else { throw WriteError.unverified }
        return persisted
    }

    static func itemIDs(in json: String) -> Set<String> {
        guard let store = try? JSONSerialization.jsonObject(with: Data(json.utf8)) as? [String: Any],
              let items = store["items"] as? [[String: Any]]
        else { return [] }
        return Set(items.compactMap { $0["id"] as? String })
    }

    static func noteIDs(in json: String) -> Set<String> {
        guard let store = try? JSONSerialization.jsonObject(with: Data(json.utf8)) as? [String: Any],
              let notes = store["notes"] as? [[String: Any]]
        else { return [] }
        return Set(notes.compactMap { $0["id"] as? String })
    }

    /// Applies a lock screen action while the Effect runtime may not be running.
    /// Repeat handling mirrors `toggleDone` in src/domain.ts; change both together.
    static func apply(_ action: Nags.Action, to id: String, now: Date = .now) {
        lock.lock()
        defer { lock.unlock() }
        guard var store = try? JSONSerialization.jsonObject(with: Data(readUnlocked().utf8)) as? [String: Any],
              var items = store["items"] as? [[String: Any]],
              let index = items.firstIndex(where: { $0["id"] as? String == id }),
              items[index]["doneAt"] is NSNull
        else { return }
        let millis = (now.timeIntervalSince1970 * 1000).rounded()
        var item = items[index]
        if let due = item["due"] as? Double {
            Telemetry.distribution("nag.minutes_late", (millis - due) / 60_000, unit: .minute)
        }
        switch action {
        case .done:
            if let repeats = item["repeat"] as? String, let due = item["due"] as? Double {
                var copy = item
                copy["id"] = UUID().uuidString
                copy.removeValue(forKey: "revision")
                copy["repeat"] = NSNull()
                copy["doneAt"] = millis
                items.append(copy)
                let component: Calendar.Component = repeats == "daily" ? .day : repeats == "weekly" ? .weekOfYear : .month
                let start = Date(timeIntervalSince1970: due / 1000)
                var step = 1
                var next = start
                while next <= now, let date = Calendar.current.date(byAdding: component, value: step, to: start) {
                    next = date
                    step += 1
                }
                item["due"] = (next.timeIntervalSince1970 * 1000).rounded()
            } else {
                item["doneAt"] = millis
            }
        case .tenMinutes:
            item["due"] = millis + 600_000
        case .hour:
            item["due"] = millis + 3_600_000
        case .tomorrow:
            let tomorrow = Calendar.current.date(byAdding: .day, value: 1, to: now) ?? now
            let morning = Calendar.current.date(bySettingHour: 9, minute: 0, second: 0, of: tomorrow) ?? tomorrow
            item["due"] = morning.timeIntervalSince1970 * 1000
        }
        items[index] = item
        store["items"] = items
        do {
            let data = try JSONSerialization.data(withJSONObject: store)
            _ = try writeUnlocked(String(decoding: data, as: UTF8.self))
        } catch {
            Telemetry.failure("store.apply", error)
        }
    }
}

enum StoreBridge {
    private struct Props: Decodable {}
    private struct Loaded: Encodable { let json: String }
    private struct SaveInput: Decodable {
        let json: String
        let expectedJson: String
        let saveId: Int
        let voice: CaptureReference?
    }
    private struct SaveOutput: Encodable {
        let saved: Bool
        let saveId: Int
        let captures: [CaptureReference]
    }
    private struct AckInput: Decodable { let captures: [CaptureReference] }
    private struct AckOutput: Encodable { let acknowledged: Bool }
    private struct ReadInput: Decodable {}
    private struct ReadOutput: Encodable { let json: String }

    private struct Bridge: View {
        let emit: @MainActor (Loaded) -> Void
        @Environment(\.scenePhase) private var phase

        var body: some View {
            Color.clear
                .frame(width: 0, height: 0)
                .task { load() }
                .onChange(of: phase) { _, next in
                    if next == .active { load() }
                }
                .onReceive(NotificationCenter.default.publisher(for: StoreFile.changed)) { _ in load() }
        }

        private func load() {
            emit(Loaded(json: StoreFile.read()))
        }
    }

    @MainActor static let registration = NativeViewRegistration(name: "StoreBridge") {
        (_: Props, emit: @escaping @MainActor (Loaded) -> Void) in
        Bridge(emit: emit)
    }

    @MainActor static let saveService = NativeServiceRegistration(name: "SaveStore") { (input: SaveInput) in
        let pending = try CaptureInbox.pending()
        if let voice = input.voice, !VoiceStoreGuard.active(voice, in: pending) {
            throw StoreFile.WriteError.staleVoice
        }
        let persisted = try Telemetry.traced("store.save") { try StoreFile.write(input.json, expected: input.expectedJson) }
        Telemetry.distribution("store.size", Double(persisted.utf8.count), unit: .byte)
        Nags.schedule(persisted)
        let reminders = Set(pending.compactMap { capture -> String? in
            guard case let .reminder(id, _) = capture else { return nil }
            return id
        })
        let captures = VoiceStoreGuard.captures(persisted: persisted, reminders: reminders, notes: [], appends: [])
            + VoiceStoreGuard.voiceCaptures(persisted: persisted, pending: pending)
        return SaveOutput(saved: true, saveId: input.saveId, captures: captures)
    }

    @MainActor static let ackService = NativeServiceRegistration(name: "AcknowledgeCaptures") { (input: AckInput) in
        try CaptureInbox.acknowledgeCaptures(Set(input.captures))
        NotificationCenter.default.post(name: CaptureInbox.changed, object: nil)
        return AckOutput(acknowledged: true)
    }

    @MainActor static let readService = NativeServiceRegistration(name: "ReadStore") { (_: ReadInput) in
        ReadOutput(json: StoreFile.read())
    }
}
