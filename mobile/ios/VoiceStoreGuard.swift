import Foundation

enum VoiceStoreGuard {
    static func active(_ reference: CaptureReference, in captures: [Capture]) -> Bool {
        reference.outcome == nil && captures.contains { $0.voiceReference == reference }
    }

    static func voiceCaptures(persisted: String, pending: [Capture]) -> [CaptureReference] {
        guard let store = try? JSONSerialization.jsonObject(with: Data(persisted.utf8)) as? [String: Any],
              let receipt = store["voiceReceipt"] as? [String: Any],
              let id = receipt["id"] as? String,
              let kindValue = receipt["kind"] as? String,
              let kind = CaptureReference.Kind(rawValue: kindValue),
              let outcomeValue = receipt["outcome"] as? String,
              let outcome = CaptureReference.Outcome(rawValue: outcomeValue),
              outcome == .saved || kind == .append || kind == .reminder
        else { return [] }
        let reference = CaptureReference(id: id, kind: kind)
        guard active(reference, in: pending) else { return [] }
        return [CaptureReference(id: id, kind: kind, outcome: outcome)]
    }

    static func matches(actual: String, expected: String) -> Bool {
        guard let current = try? JSONSerialization.jsonObject(with: Data(actual.utf8)) as? [String: Any],
              let previous = try? JSONSerialization.jsonObject(with: Data(expected.utf8)) as? [String: Any]
        else { return false }
        return NSDictionary(dictionary: current).isEqual(to: previous)
    }

    static func captures(persisted: String, reminders: Set<String>, notes: Set<String>, appends: Set<VoiceAppendReference>) -> [CaptureReference] {
        guard let store = try? JSONSerialization.jsonObject(with: Data(persisted.utf8)) as? [String: Any],
              let items = store["items"] as? [[String: Any]],
              let storedNotes = store["notes"] as? [[String: Any]]
        else { return [] }
        let reminderIDs = Set(items.compactMap { $0["id"] as? String })
        let noteIDs = Set(storedNotes.compactMap { $0["id"] as? String })
        let reminderCaptures = reminders.intersection(reminderIDs).map { CaptureReference(id: $0, kind: .reminder) }
        let noteCaptures = notes.intersection(noteIDs).map { CaptureReference(id: $0, kind: .note) }
        let appendCaptures = appends.filter { capture in
            storedNotes.contains { note in
                note["id"] as? String == capture.noteId && note["lastVoiceCaptureId"] as? String == capture.id
            }
        }.map { CaptureReference(id: $0.id, kind: .append) }
        return (reminderCaptures + noteCaptures + appendCaptures).sorted {
            if $0.id != $1.id { return $0.id < $1.id }
            return $0.kind.rawValue < $1.kind.rawValue
        }
    }
}
