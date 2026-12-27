import Foundation

struct VoiceGeneration {
    private var value = 0

    mutating func advance() -> Int {
        value += 1
        return value
    }

    func accepts(_ token: Int) -> Bool { value == token }
}

enum VoiceDestination: String, Codable {
    case reminder, note, appendToNote, memo
}

struct VoiceNoteTarget: Codable, Equatable {
    let id: String
    let title: String
    let body: String
}

enum VoicePhase: String, Codable {
    case ready, recording, review, queued, conflict, failed
}

enum VoiceSubmission: String, Codable {
    case holding, released
}

struct VoiceDraft: Codable, Equatable {
    let version: Int
    let id: String
    let destination: VoiceDestination
    let audioFilename: String
    let target: VoiceNoteTarget?
    var phase: VoicePhase
    var transcript: String
    var submission: VoiceSubmission?
    let createdAt: TimeInterval?

    static func make(id: String, destination: VoiceDestination, target: VoiceNoteTarget? = nil, automatic: Bool = false) -> VoiceDraft {
        VoiceDraft(version: 1, id: id, destination: destination, audioFilename: "voice-\(id).\(destination == .memo ? "m4a" : "wav")", target: target, phase: automatic ? .recording : .ready, transcript: "", submission: automatic ? .holding : nil, createdAt: Date().timeIntervalSince1970)
    }

    var shouldResumeAutomatically: Bool {
        submission == .released && (phase == .recording || phase == .failed || phase == .review)
    }

    var isEmptyAutomaticHold: Bool {
        submission == .holding && phase == .recording && transcript.isEmpty
    }

    var isEmptyLegacySetup: Bool {
        submission == nil && phase == .ready && target == nil && transcript.isEmpty
    }

    mutating func releaseHold() -> Bool {
        guard submission == .holding, phase == .recording else { return false }
        submission = .released
        return true
    }

    mutating func interruptHold() {
        submission = nil
        phase = .failed
    }

    mutating func recoverStoppedRecording(hasError: Bool, busy: Bool, isRecording: Bool) -> Bool {
        guard phase == .recording, hasError, !busy, !isRecording else { return false }
        interruptHold()
        return true
    }
}

enum VoiceDraftError: Error {
    case corrupt, exists, missing, mismatch, unverified
}

final class VoiceDraftStore {
    private let url: URL
    private let directory: URL
    private let lock = NSRecursiveLock()

    init(url: URL, directory: URL) {
        self.url = url
        self.directory = directory
    }

    func read() throws -> VoiceDraft? {
        lock.lock()
        defer { lock.unlock() }
        return try readLocked()
    }

    func create(_ draft: VoiceDraft) throws {
        lock.lock()
        defer { lock.unlock() }
        guard try readLocked() == nil else { throw VoiceDraftError.exists }
        try writeLocked(draft)
    }

    func update(_ draft: VoiceDraft) throws {
        lock.lock()
        defer { lock.unlock() }
        guard let current = try readLocked() else { throw VoiceDraftError.missing }
        guard current.id == draft.id, current.destination == draft.destination, current.target == draft.target,
              current.audioFilename == draft.audioFilename
        else { throw VoiceDraftError.mismatch }
        try writeLocked(draft)
    }

    func audioURL(_ draft: VoiceDraft) throws -> URL {
        try validate(draft)
        return directory.appendingPathComponent(draft.audioFilename)
    }

    func audioIsAbsent(_ draft: VoiceDraft) throws -> Bool {
        try audioIsAbsent(id: draft.id, type: draft.destination == .memo ? "m4a" : "wav")
    }

    func audioURL(id: String, type: String) throws -> URL {
        guard UUID(uuidString: id) != nil, type == "wav" || type == "m4a" else { throw VoiceDraftError.corrupt }
        return directory.appendingPathComponent("voice-\(id).\(type)")
    }

    func audioIsAbsent(id: String, type: String) throws -> Bool {
        let audio = try audioURL(id: id, type: type)
        do {
            _ = try FileManager.default.attributesOfItem(atPath: audio.path)
            return false
        } catch {
            let failure = error as NSError
            if (failure.domain == NSCocoaErrorDomain &&
                (failure.code == NSFileReadNoSuchFileError || failure.code == NSFileNoSuchFileError)) ||
                (failure.domain == NSPOSIXErrorDomain && failure.code == 2) {
                return true
            }
            throw error
        }
    }

    func clearAfterReceipt(_ id: String) throws {
        lock.lock()
        defer { lock.unlock() }
        guard let draft = try readLocked() else { throw VoiceDraftError.missing }
        guard draft.id == id else { throw VoiceDraftError.mismatch }
        try clearLocked()
    }

    func removeAudio(_ id: String, type: String = "wav") throws {
        let audio = try audioURL(id: id, type: type)
        if !(try audioIsAbsent(id: id, type: type)) {
            try FileManager.default.removeItem(at: audio)
            guard try audioIsAbsent(id: id, type: type) else { throw VoiceDraftError.unverified }
        }
    }

    func protectAudio(_ draft: VoiceDraft) throws {
        var audio = try audioURL(draft)
        #if os(iOS)
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try audio.setResourceValues(values)
        try FileManager.default.setAttributes([.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication], ofItemAtPath: audio.path)
        #endif
    }

    private func clearLocked() throws {
        try FileManager.default.removeItem(at: url)
        guard !FileManager.default.fileExists(atPath: url.path) else { throw VoiceDraftError.unverified }
    }

    private func validate(_ draft: VoiceDraft) throws {
        guard draft.version == 1, UUID(uuidString: draft.id) != nil,
              draft.audioFilename == "voice-\(draft.id).\(draft.destination == .memo ? "m4a" : "wav")",
              (draft.destination == .appendToNote) == (draft.target != nil),
              draft.createdAt?.isFinite != false,
              draft.target?.id.isEmpty != true
        else { throw VoiceDraftError.corrupt }
    }

    private func readLocked() throws -> VoiceDraft? {
        guard FileManager.default.fileExists(atPath: url.path) else { return nil }
        do {
            let data = try Data(contentsOf: url)
            guard let object = try JSONSerialization.jsonObject(with: data) as? [String: Any],
                  Set(object.keys).isSuperset(of: Set(["version", "id", "destination", "audioFilename", "phase", "transcript"])),
                  Set(object.keys).isSubset(of: Set(["version", "id", "destination", "audioFilename", "target", "phase", "transcript", "submission", "createdAt"]))
            else { throw VoiceDraftError.corrupt }
            if let rawTarget = object["target"] {
                guard let target = rawTarget as? [String: Any],
                      Set(target.keys) == Set(["id", "title", "body"])
                else { throw VoiceDraftError.corrupt }
            }
            if let submission = object["submission"] {
                guard let value = submission as? String, VoiceSubmission(rawValue: value) != nil else { throw VoiceDraftError.corrupt }
            }
            if let createdAt = object["createdAt"] {
                guard createdAt is NSNumber else { throw VoiceDraftError.corrupt }
            }
            let draft = try JSONDecoder().decode(VoiceDraft.self, from: data)
            try validate(draft)
            return draft
        } catch {
            throw VoiceDraftError.corrupt
        }
    }

    private func writeLocked(_ draft: VoiceDraft) throws {
        try validate(draft)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        #if os(iOS)
        var protectedDirectory = directory
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try protectedDirectory.setResourceValues(values)
        try FileManager.default.setAttributes([.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication], ofItemAtPath: directory.path)
        #endif
        try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        let data = try JSONEncoder().encode(draft)
        #if os(iOS)
        try data.write(to: url, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
        var protectedDraft = url
        var draftValues = URLResourceValues()
        draftValues.isExcludedFromBackup = true
        try protectedDraft.setResourceValues(draftValues)
        #else
        try data.write(to: url, options: .atomic)
        #endif
        guard try readLocked() == draft else { throw VoiceDraftError.unverified }
    }
}
