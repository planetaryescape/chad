import Foundation

enum Failure: Error { case assertion }

func check(_ value: @autoclosure () throws -> Bool) throws {
    guard try value() else { throw Failure.assertion }
}

func fails(_ body: () throws -> Void) throws {
    do { try body() } catch { return }
    throw Failure.assertion
}

@main
struct VoiceDraftTests {
    static func main() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("chad-voice-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }
        try check(VoiceStoreGuard.matches(actual: #"{"notes":[],"items":[]}"#, expected: #"{"items":[],"notes":[]}"#))
        try check(!VoiceStoreGuard.matches(actual: #"{"notes":[{"id":"changed"}],"items":[]}"#, expected: #"{"items":[],"notes":[]}"#))
        try check(!VoiceStoreGuard.matches(actual: "broken", expected: #"{"items":[],"notes":[]}"#))
        var generation = VoiceGeneration()
        let old = generation.advance()
        let current = generation.advance()
        try check(!generation.accepts(old))
        try check(generation.accepts(current))
        let wrongKind = #"{"items":[{"id":"note-id"}],"notes":[{"id":"reminder-id"}]}"#
        try check(VoiceStoreGuard.captures(persisted: wrongKind, reminders: ["reminder-id"], notes: ["note-id"], appends: []).isEmpty)
        let rightKind = #"{"items":[{"id":"reminder-id"}],"notes":[{"id":"note-id"}]}"#
        try check(VoiceStoreGuard.captures(persisted: rightKind, reminders: ["reminder-id"], notes: ["note-id"], appends: []) == [
            CaptureReference(id: "note-id", kind: .note),
            CaptureReference(id: "reminder-id", kind: .reminder),
        ])
        let append = VoiceAppendReference(id: "append-id", noteId: "target")
        try check(VoiceStoreGuard.captures(
            persisted: #"{"items":[],"notes":[{"id":"other","lastVoiceCaptureId":"append-id"}]}"#,
            reminders: [], notes: [], appends: [append]
        ).isEmpty)
        try check(VoiceStoreGuard.captures(
            persisted: #"{"items":[],"notes":[{"id":"target","lastVoiceCaptureId":"append-id"}]}"#,
            reminders: [], notes: [], appends: [append]
        ) == [CaptureReference(id: "append-id", kind: .append)])
        let url = root.appendingPathComponent("draft.json")
        let audio = root.appendingPathComponent("audio")
        let inboxURL = root.appendingPathComponent("captures.json")
        let store = VoiceDraftStore(url: url, directory: audio)
        let draft = VoiceDraft.make(id: UUID().uuidString.lowercased(), destination: .note)
        try store.create(draft)
        let recording = try store.audioURL(draft)
        try Data("recording".utf8).write(to: recording)
        var review = draft
        review.phase = .review
        review.transcript = "Private words"
        try store.update(review)
        try check(try VoiceDraftStore(url: url, directory: audio).read() == review)

        let stale = VoiceDraft.make(id: UUID().uuidString.lowercased(), destination: .reminder)
        try fails { try store.update(stale) }
        try check(try store.read() == review)

        let corrupt = Data(#"{"version":1,"unexpected":"do not overwrite"}"#.utf8)
        try corrupt.write(to: url, options: .atomic)
        try fails { _ = try store.read() }
        try fails { try store.create(stale) }
        try fails { try store.clearAfterReceipt(draft.id) }
        try check(try Data(contentsOf: url) == corrupt)
        try check(FileManager.default.fileExists(atPath: recording.path))

        try JSONEncoder().encode(review).write(to: url, options: .atomic)
        let inbox = CaptureStore(url: inboxURL)
        let capture = Capture.voiceNote(id: draft.id, title: "", body: review.transcript)
        try fails { try inbox.add(capture) }
        try check(try inbox.pending().isEmpty)
        try inbox.addVoice(capture)
        try inbox.addVoice(capture)
        try check(try inbox.noteIDs() == Set([draft.id]))
        let pending = try Data(contentsOf: inboxURL)
        let brokenInbox = Data("broken inbox".utf8)
        try brokenInbox.write(to: inboxURL, options: .atomic)
        try fails { try inbox.acknowledgeCaptures([CaptureReference(id: draft.id, kind: .note)]) }
        try check(try Data(contentsOf: inboxURL) == brokenInbox)
        try check(try store.read() == review)
        try check(FileManager.default.fileExists(atPath: recording.path))
        try pending.write(to: inboxURL, options: .atomic)
        try inbox.acknowledgeCaptures([CaptureReference(id: draft.id, kind: .reminder)])
        try check(try inbox.pending() == [capture])
        try inbox.acknowledgeCaptures([CaptureReference(id: draft.id, kind: .note, outcome: .saved)])
        try check(try CaptureStore(url: inboxURL).pending() == [.voiceReceipt(id: draft.id)])
        try store.clearAfterReceipt(draft.id)
        try check(try VoiceDraftStore(url: url, directory: audio).read() == nil)
        try check(try CaptureStore(url: inboxURL).pending() == [.voiceReceipt(id: draft.id)])
        try check(FileManager.default.fileExists(atPath: recording.path))
        try store.removeAudio(draft.id)
        try inbox.consumeVoiceReceipt(draft.id)
        try check(try inbox.pending().isEmpty)
        try check(!FileManager.default.fileExists(atPath: recording.path))

        let discarded = VoiceDraft.make(id: UUID().uuidString.lowercased(), destination: .reminder)
        try store.create(discarded)
        let discardedAudio = try store.audioURL(discarded)
        try Data("recording".utf8).write(to: discardedAudio)
        try inbox.addVoiceDiscardReceipt(discarded.id)
        try store.clearAfterReceipt(discarded.id)
        try check(try VoiceDraftStore(url: url, directory: audio).read() == nil)
        try check(try CaptureStore(url: inboxURL).pending() == [.voiceDiscardReceipt(id: discarded.id)])
        try check(FileManager.default.fileExists(atPath: discardedAudio.path))
        try store.removeAudio(discarded.id)
        try inbox.consumeVoiceReceipt(discarded.id)
        try check(try inbox.pending().isEmpty)
        try check(!FileManager.default.fileExists(atPath: discardedAudio.path))
        let appendID = UUID().uuidString.lowercased()
        let appended = Capture.voiceAppend(id: appendID, noteId: "target", expectedTitle: "Title", expectedBody: "Before", text: "Added")
        try inbox.addVoice(appended)
        try inbox.acknowledgeCaptures([CaptureReference(id: appendID, kind: .note)])
        try check(try inbox.pending() == [appended])
        let activeAppend = CaptureReference(id: appendID, kind: .append)
        try check(VoiceStoreGuard.active(activeAppend, in: inbox.pending()))
        let savedAppendJSON = "{\"items\":[],\"notes\":[],\"voiceReceipt\":{\"id\":\"\(appendID)\",\"kind\":\"append\",\"outcome\":\"saved\"}}"
        try check(VoiceStoreGuard.voiceCaptures(persisted: savedAppendJSON, pending: inbox.pending()) == [
            CaptureReference(id: appendID, kind: .append, outcome: .saved),
        ])
        let conflictJSON = "{\"items\":[],\"notes\":[],\"voiceReceipt\":{\"id\":\"\(appendID)\",\"kind\":\"append\",\"outcome\":\"conflict\"}}"
        let conflict = VoiceStoreGuard.voiceCaptures(persisted: conflictJSON, pending: try inbox.pending())
        try check(conflict == [CaptureReference(id: appendID, kind: .append, outcome: .conflict)])
        try inbox.acknowledgeCaptures(Set(conflict))
        try check(try inbox.pending() == [.voiceConflict(id: appendID)])
        try check(!VoiceStoreGuard.active(activeAppend, in: inbox.pending()))
        try inbox.addVoiceDiscardReceipt(appendID)
        try check(try inbox.pending() == [.voiceDiscardReceipt(id: appendID)])
        try inbox.consumeVoiceReceipt(appendID)
        let nextID = UUID().uuidString.lowercased()
        try inbox.addVoice(.voiceNote(id: nextID, title: "", body: "Next"))
        try check(!VoiceStoreGuard.active(activeAppend, in: inbox.pending()))
        try check(VoiceStoreGuard.active(CaptureReference(id: nextID, kind: .note), in: inbox.pending()))
        try check(!VoiceStoreGuard.active(CaptureReference(id: nextID, kind: .reminder), in: inbox.pending()))
        try check(!VoiceStoreGuard.matches(actual: #"{"items":[],"notes":[]}"#, expected: conflictJSON))
        try fails { try inbox.addVoice(.voiceReminder(id: UUID().uuidString.lowercased(), text: "Other")) }
        let deletedJSON = "{\"items\":[],\"notes\":[],\"voiceReceipt\":{\"id\":\"\(nextID)\",\"kind\":\"note\",\"outcome\":\"saved\"}}"
        try check(VoiceStoreGuard.voiceCaptures(persisted: deletedJSON, pending: inbox.pending()) == [
            CaptureReference(id: nextID, kind: .note, outcome: .saved),
        ])
        try inbox.acknowledgeCaptures([CaptureReference(id: nextID, kind: .note, outcome: .saved)])
        try inbox.consumeVoiceReceipt(nextID)
        let reminderID = UUID().uuidString.lowercased()
        try inbox.addVoice(.voiceReminder(id: reminderID, text: "tomorrow"))
        let reminderJSON = "{\"items\":[],\"notes\":[],\"voiceReceipt\":{\"id\":\"\(reminderID)\",\"kind\":\"reminder\",\"outcome\":\"conflict\"}}"
        try inbox.acknowledgeCaptures(Set(VoiceStoreGuard.voiceCaptures(persisted: reminderJSON, pending: inbox.pending())))
        try check(try inbox.pending() == [.voiceConflict(id: reminderID)])
        try inbox.addVoiceDiscardReceipt(reminderID)
        try check(try inbox.pending() == [.voiceDiscardReceipt(id: reminderID)])
        print("voice draft tests passed")
    }
}
