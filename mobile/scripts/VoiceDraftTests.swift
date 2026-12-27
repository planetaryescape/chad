import Foundation

enum Failure: Error { case assertion }

private struct RecordingFixtureManifest: Encodable {
    let version = 1
    let recordings: [Recording]
}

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
        let quickInbox = CaptureStore(url: inboxURL)
        let quick = VoiceDraft.make(id: UUID().uuidString.lowercased(), destination: .reminder, automatic: true)
        try check(quick.phase == .recording)
        try store.create(quick)
        try check(quick.isEmptyAutomaticHold && store.audioIsAbsent(quick))
        try quickInbox.addVoiceDiscardReceipt(quick.id)
        try store.clearAfterReceipt(quick.id)
        try quickInbox.consumeVoiceReceipt(quick.id)
        try check(try store.read() == nil)
        try check(try quickInbox.pending().isEmpty)
        let legacy = VoiceDraft.make(id: UUID().uuidString.lowercased(), destination: .note)
        try store.create(legacy)
        try check(legacy.isEmptyLegacySetup && store.audioIsAbsent(legacy))
        let legacyAudio = try store.audioURL(legacy)
        try Data("kept audio".utf8).write(to: legacyAudio)
        try check(!(try store.audioIsAbsent(legacy)))
        try FileManager.default.removeItem(at: legacyAudio)
        try quickInbox.addVoiceDiscardReceipt(legacy.id)
        try store.clearAfterReceipt(legacy.id)
        try quickInbox.consumeVoiceReceipt(legacy.id)
        try check(try store.read() == nil)
        var legacyWithText = legacy
        legacyWithText.transcript = "Keep"
        try check(!legacyWithText.isEmptyLegacySetup)
        let draft = VoiceDraft.make(id: UUID().uuidString.lowercased(), destination: .note)
        var automatic = VoiceDraft.make(id: UUID().uuidString.lowercased(), destination: .reminder, automatic: true)
        try check(!automatic.shouldResumeAutomatically)
        try check(automatic.phase == .recording)
        var notRecording = automatic
        notRecording.phase = .ready
        try check(!notRecording.releaseHold())
        try check(automatic.isEmptyAutomaticHold)
        try check(try store.audioIsAbsent(automatic))
        let earlyAudio = try store.audioURL(automatic)
        try FileManager.default.createDirectory(at: audio, withIntermediateDirectories: true)
        try Data("recording".utf8).write(to: earlyAudio)
        try check(!(try store.audioIsAbsent(automatic)))
        try FileManager.default.removeItem(at: earlyAudio)
        var capturedText = automatic
        capturedText.transcript = "Kept"
        try check(!capturedText.isEmptyAutomaticHold)
        var appendDraft = VoiceDraft.make(id: UUID().uuidString.lowercased(), destination: .appendToNote, target: VoiceNoteTarget(id: "note", title: "Title", body: "Body"), automatic: true)
        try check(appendDraft.phase == .recording)
        try check(appendDraft.isEmptyAutomaticHold)
        try store.create(appendDraft)
        let appendAudio = try store.audioURL(appendDraft)
        try Data("kept audio".utf8).write(to: appendAudio)
        try check(!(try store.audioIsAbsent(appendDraft)))
        try check(try store.read() == appendDraft)
        try FileManager.default.removeItem(at: appendAudio)
        try check(try store.audioIsAbsent(appendDraft))
        try quickInbox.addVoiceDiscardReceipt(appendDraft.id)
        try store.clearAfterReceipt(appendDraft.id)
        try quickInbox.consumeVoiceReceipt(appendDraft.id)
        try check(try store.read() == nil)
        try check(!appendDraft.recoverStoppedRecording(hasError: false, busy: false, isRecording: false))
        try check(!appendDraft.recoverStoppedRecording(hasError: true, busy: true, isRecording: false))
        try check(!appendDraft.recoverStoppedRecording(hasError: true, busy: false, isRecording: true))
        try store.create(appendDraft)
        try Data("kept audio".utf8).write(to: appendAudio)
        try check(appendDraft.recoverStoppedRecording(hasError: true, busy: false, isRecording: false))
        try check(appendDraft.phase == .failed && appendDraft.submission == nil)
        try store.update(appendDraft)
        try check(try store.read() == appendDraft)
        try check(FileManager.default.fileExists(atPath: appendAudio.path))
        try quickInbox.addVoiceDiscardReceipt(appendDraft.id)
        try store.clearAfterReceipt(appendDraft.id)
        try store.removeAudio(appendDraft.id)
        try quickInbox.consumeVoiceReceipt(appendDraft.id)
        appendDraft.phase = .ready
        try check(!appendDraft.isEmptyLegacySetup)
        try store.create(automatic)
        var interruptedAutomatic = try VoiceDraftStore(url: url, directory: audio).read()
        try check(interruptedAutomatic == automatic)
        interruptedAutomatic?.interruptHold()
        guard let interruptedAutomatic else { throw Failure.assertion }
        try store.update(interruptedAutomatic)
        try check(try VoiceDraftStore(url: url, directory: audio).read() == interruptedAutomatic)
        try check(interruptedAutomatic.phase == .failed && !interruptedAutomatic.shouldResumeAutomatically)
        try store.clearAfterReceipt(automatic.id)
        try check(automatic.releaseHold())
        try check(!automatic.isEmptyAutomaticHold)
        try check(automatic.shouldResumeAutomatically)
        try store.create(automatic)
        let restartedAutomatic = try VoiceDraftStore(url: url, directory: audio).read()
        try check(restartedAutomatic == automatic)
        try check(restartedAutomatic?.shouldResumeAutomatically == true)
        automatic.phase = .review
        automatic.transcript = "Call tomorrow"
        try store.update(automatic)
        try check(try VoiceDraftStore(url: url, directory: audio).read()?.shouldResumeAutomatically == true)
        automatic.phase = .queued
        try check(!automatic.shouldResumeAutomatically)
        automatic.phase = .review
        automatic.interruptHold()
        try store.update(automatic)
        try check(try VoiceDraftStore(url: url, directory: audio).read()?.shouldResumeAutomatically == false)
        try store.clearAfterReceipt(automatic.id)
        try store.create(draft)
        try check(!draft.isEmptyAutomaticHold)
        let originalDraft = try Data(contentsOf: url)
        guard var oldFormat = try JSONSerialization.jsonObject(with: originalDraft) as? [String: Any] else {
            throw Failure.assertion
        }
        oldFormat.removeValue(forKey: "createdAt")
        let oldBytes = try JSONSerialization.data(withJSONObject: oldFormat)
        try oldBytes.write(to: url, options: .atomic)
        try check(try store.read()?.createdAt == nil)
        try originalDraft.write(to: url, options: .atomic)
        let malformedSubmission = String(String(decoding: originalDraft, as: UTF8.self).dropLast()) + #","submission":null}"#
        try Data(malformedSubmission.utf8).write(to: url, options: .atomic)
        try fails { _ = try store.read() }
        try fails { try store.create(draft) }
        try check(try Data(contentsOf: url) == Data(malformedSubmission.utf8))
        try originalDraft.write(to: url, options: .atomic)
        let recording = try store.audioURL(draft)
        try Data("recording".utf8).write(to: recording)
        var review = draft
        review.phase = .review
        review.transcript = "Private words"
        try store.update(review)
        try check(try VoiceDraftStore(url: url, directory: audio).read() == review)
        try check(!review.shouldResumeAutomatically)
        var interruptedLegacy = review
        interruptedLegacy.phase = .failed
        try check(!interruptedLegacy.shouldResumeAutomatically)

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
        let recordings = root.appendingPathComponent("Recordings")
        let archive = RecordingStore(directory: recordings)
        let archiveID = UUID().uuidString.lowercased()
        let source = root.appendingPathComponent("source.wav")
        let bytes = Data(repeating: 42, count: 96)
        try bytes.write(to: source)
        let entry = Recording(id: archiveID, kind: .note, linkedID: archiveID, createdAt: 1, filename: "recording-\(archiveID).wav", type: "wav", duration: 1, transcript: nil, cloudState: .notConfigured)
        try archive.archive(entry, from: source)
        try archive.archive(entry, from: source)
        try check(try RecordingStore(directory: recordings).list() == [entry])
        let archived = try archive.playbackURL(for: entry)
        try check(try Data(contentsOf: archived) == bytes)
        let withTranscript = Recording(id: archiveID, kind: .note, linkedID: archiveID, createdAt: 1, filename: entry.filename, type: "wav", duration: 1, transcript: "Edited transcript", cloudState: .notConfigured)
        try archive.archive(withTranscript, from: source)
        try check(try archive.list() == [withTranscript])
        try check(try archive.playbackURL(for: entry) == archived)
        try Data(repeating: 7, count: 96).write(to: source)
        try fails { try archive.archive(entry, from: source) }
        try check(try Data(contentsOf: archived) == bytes)
        let tiny = root.appendingPathComponent("empty.wav")
        try Data().write(to: tiny)
        let tinyID = UUID().uuidString.lowercased()
        let tinyEntry = Recording(id: tinyID, kind: .reminder, linkedID: tinyID, createdAt: 1, filename: "recording-\(tinyID).wav", type: "wav", duration: nil, transcript: nil, cloudState: .notConfigured)
        try fails { try archive.archive(tinyEntry, from: tiny) }
        try check(try archive.list() == [withTranscript])
        let badPath = Recording(id: tinyID, kind: .memo, linkedID: nil, createdAt: 1, filename: "../outside.m4a", type: "m4a", duration: nil, transcript: nil, cloudState: .notConfigured)
        try fails { try archive.archive(badPath, from: source) }
        let memoID = UUID().uuidString.lowercased()
        let memoSource = root.appendingPathComponent("source.m4a")
        try bytes.write(to: memoSource)
        let memoEntry = Recording(id: memoID, kind: .memo, linkedID: nil, createdAt: 2, filename: "recording-\(memoID).m4a", type: "m4a", duration: 2, transcript: nil, cloudState: .notConfigured)
        try archive.archive(memoEntry, from: memoSource)
        try check(try RecordingStore(directory: recordings).list() == [withTranscript, memoEntry])
        try check(try Data(contentsOf: archive.playbackURL(for: memoEntry)) == bytes)
        let manifest = recordings.appendingPathComponent("manifest.json")
        let backup = RecordingBackup(sha256: String(repeating: "a", count: 64), bytes: 96, backedUpAt: 2_000)
        try archive.markBackedUp(id: archiveID, backup: backup)
        try bytes.write(to: source)
        let checkedTranscript = Recording(id: archiveID, kind: .note, linkedID: archiveID, createdAt: 1, filename: entry.filename, type: "wav", duration: 1, transcript: "Checked transcript", cloudState: .notConfigured)
        try archive.archive(checkedTranscript, from: source)
        guard let kept = try RecordingStore(directory: recordings).list().first else { throw Failure.assertion }
        try check(kept.backup == backup && kept.cloudState == .backedUp)
        try check(kept.transcript == "Checked transcript")
        try check(try Data(contentsOf: archive.playbackURL(for: kept)) == bytes)
        var pendingDelete = memoEntry
        pendingDelete.deleted = true
        try JSONEncoder().encode(RecordingFixtureManifest(recordings: [kept, pendingDelete])).write(to: manifest, options: .atomic)
        try check(try RecordingStore(directory: recordings).list() == [kept])
        try check(!FileManager.default.fileExists(atPath: recordings.appendingPathComponent(memoEntry.filename).path))
        try archive.delete(memoEntry)
        try fails { try archive.archive(memoEntry, from: memoSource) }
        try check(try Data(contentsOf: memoSource) == bytes)
        let corruptManifest = Data(#"{"version":1,"recordings":[],"unknown":true}"#.utf8)
        try corruptManifest.write(to: manifest)
        try fails { _ = try archive.list() }
        try fails { try archive.archive(entry, from: source) }
        try check(try Data(contentsOf: manifest) == corruptManifest)
        try check(try Data(contentsOf: archived) == bytes)
        try check(FileManager.default.fileExists(atPath: source.path))
        let memo = VoiceDraft.make(id: UUID().uuidString.lowercased(), destination: .memo, automatic: true)
        try check(memo.audioFilename == "voice-\(memo.id).m4a")
        print("voice draft tests passed")
    }
}
