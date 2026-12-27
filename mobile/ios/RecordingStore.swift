import Foundation
#if canImport(Combine)
import Combine
#endif

enum RecordingKind: String, Codable {
    case reminder, note, append, memo
}

enum RecordingCloudState: String, Codable {
    case notConfigured = "not_configured"
    case pending
    case backedUp = "backed_up"
}

struct RecordingBackup: Codable, Equatable {
    let sha256: String
    let bytes: Int64
    let backedUpAt: Int64
}

enum RecordingBackupFailure: String, Codable {
    case tooLarge, conflict, unavailable, unauthorized
}

struct Recording: Codable, Equatable, Identifiable {
    let id: String
    let kind: RecordingKind
    let linkedID: String?
    let createdAt: TimeInterval
    let filename: String
    let type: String
    let duration: TimeInterval?
    let transcript: String?
    var cloudState: RecordingCloudState
    var backup: RecordingBackup? = nil
    var deleted: Bool? = nil
    var backupFailure: RecordingBackupFailure? = nil
}

enum RecordingStoreError: Error {
    case corrupt, collision, unverified, invalid
}

final class RecordingStore {
    private struct Manifest: Codable, Equatable {
        let version: Int
        var recordings: [Recording]
    }

    private let directory: URL
    private let manifestURL: URL
    private let lock = NSRecursiveLock()

    init(directory: URL) {
        self.directory = directory
        manifestURL = directory.appendingPathComponent("manifest.json")
    }

    func list() throws -> [Recording] {
        lock.lock()
        defer { lock.unlock() }
        let recordings = try readManifest().recordings
        for recording in recordings where recording.deleted == true {
            try removeDeletedAudio(recording)
        }
        return recordings.filter { $0.deleted != true }
    }

    func playbackURL(for recording: Recording) throws -> URL {
        lock.lock()
        defer { lock.unlock() }
        guard let current = try readManifest().recordings.first(where: { $0.id == recording.id }),
              current.filename == recording.filename, current.deleted != true
        else { throw RecordingStoreError.invalid }
        let url = directory.appendingPathComponent(current.filename)
        guard try exists(url) else { throw RecordingStoreError.unverified }
        return url
    }

    func verify(_ recording: Recording, source: URL) throws {
        lock.lock()
        defer { lock.unlock() }
        guard try readManifest().recordings.contains(recording) else { throw RecordingStoreError.invalid }
        let destination = directory.appendingPathComponent(recording.filename)
        guard try exists(destination), try equalBytes(source, destination) else { throw RecordingStoreError.unverified }
    }

    func archive(_ recording: Recording, from source: URL) throws {
        lock.lock()
        defer { lock.unlock() }
        try validate(recording)
        let attributes = try FileManager.default.attributesOfItem(atPath: source.path)
        guard let size = attributes[.size] as? NSNumber, size.int64Value > 0 else {
            throw RecordingStoreError.invalid
        }
        var manifest = try readManifest()
        let destination = directory.appendingPathComponent(recording.filename)
        try prepareDirectory()
        if let existing = manifest.recordings.first(where: { $0.id == recording.id }) {
            guard existing.deleted != true,
                  existing.kind == recording.kind, existing.linkedID == recording.linkedID,
                  existing.filename == recording.filename, existing.type == recording.type,
                  existing.createdAt == recording.createdAt,
                  try exists(destination), try equalBytes(source, destination)
            else { throw RecordingStoreError.collision }
            if let transcript = recording.transcript, existing.transcript != transcript {
                var updated = Recording(
                    id: existing.id, kind: existing.kind, linkedID: existing.linkedID,
                    createdAt: existing.createdAt, filename: existing.filename, type: existing.type,
                    duration: existing.duration ?? recording.duration, transcript: transcript,
                    cloudState: existing.cloudState
                )
                updated.backup = existing.backup
                updated.backupFailure = existing.backupFailure
                manifest.recordings = manifest.recordings.map { $0.id == existing.id ? updated : $0 }
                try writeManifest(manifest)
            }
            return
        }
        if try exists(destination) {
            guard try equalBytes(source, destination) else { throw RecordingStoreError.collision }
        } else {
            let temporary = directory.appendingPathComponent(".recording-\(UUID().uuidString).tmp")
            var ownsTemporary = false
            defer {
                if ownsTemporary { try? FileManager.default.removeItem(at: temporary) }
            }
            try FileManager.default.copyItem(at: source, to: temporary)
            ownsTemporary = true
            try protect(temporary)
            guard try equalBytes(source, temporary) else { throw RecordingStoreError.unverified }
            try FileManager.default.moveItem(at: temporary, to: destination)
            ownsTemporary = false
        }
        try protect(destination)
        guard try equalBytes(source, destination) else { throw RecordingStoreError.unverified }
        manifest.recordings.append(recording)
        try writeManifest(manifest)
    }

    func delete(_ recording: Recording) throws {
        lock.lock()
        defer { lock.unlock() }
        var manifest = try readManifest()
        guard let index = manifest.recordings.firstIndex(where: { $0.id == recording.id }),
              manifest.recordings[index].filename == recording.filename else {
            throw RecordingStoreError.invalid
        }
        if manifest.recordings[index].deleted != true {
            manifest.recordings[index].deleted = true
            try writeManifest(manifest)
        }
        try removeDeletedAudio(manifest.recordings[index])
    }

    private func removeDeletedAudio(_ recording: Recording) throws {
        guard recording.deleted == true else { throw RecordingStoreError.invalid }
        let url = directory.appendingPathComponent(recording.filename)
        if try exists(url) { try FileManager.default.removeItem(at: url) }
        guard !(try exists(url)) else { throw RecordingStoreError.unverified }
    }

    func markBackedUp(id: String, backup: RecordingBackup) throws {
        lock.lock()
        defer { lock.unlock() }
        guard backup.sha256.count == 64,
              backup.sha256.allSatisfy({ $0.isHexDigit && !$0.isUppercase }),
              backup.bytes > 0, backup.backedUpAt > 0 else {
            throw RecordingStoreError.invalid
        }
        var manifest = try readManifest()
        guard let index = manifest.recordings.firstIndex(where: { $0.id == id }),
              manifest.recordings[index].deleted != true else {
            throw RecordingStoreError.invalid
        }
        manifest.recordings[index].backup = backup
        manifest.recordings[index].cloudState = .backedUp
        manifest.recordings[index].backupFailure = nil
        try writeManifest(manifest)
    }

    func markBackupPending(id: String, failure: RecordingBackupFailure? = nil) throws {
        lock.lock()
        defer { lock.unlock() }
        var manifest = try readManifest()
        guard let index = manifest.recordings.firstIndex(where: { $0.id == id }),
              manifest.recordings[index].deleted != true else { throw RecordingStoreError.invalid }
        guard manifest.recordings[index].backup == nil else { return }
        manifest.recordings[index].cloudState = .pending
        manifest.recordings[index].backupFailure = failure
        try writeManifest(manifest)
    }

    private func readManifest() throws -> Manifest {
        guard try exists(manifestURL) else { return Manifest(version: 1, recordings: []) }
        do {
            let data = try Data(contentsOf: manifestURL)
            guard let object = try JSONSerialization.jsonObject(with: data) as? [String: Any],
                  Set(object.keys) == Set(["version", "recordings"]),
                  let rawRecordings = object["recordings"] as? [[String: Any]]
            else { throw RecordingStoreError.corrupt }
            let required = Set(["id", "kind", "createdAt", "filename", "type", "cloudState"])
            let allowed = required.union(["linkedID", "duration", "transcript", "backup", "deleted", "backupFailure"])
            for raw in rawRecordings {
                guard Set(raw.keys).isSuperset(of: required), Set(raw.keys).isSubset(of: allowed) else {
                    throw RecordingStoreError.corrupt
                }
                for key in ["linkedID", "duration", "transcript", "backup", "deleted", "backupFailure"] where raw[key] is NSNull {
                    throw RecordingStoreError.corrupt
                }
            }
            let manifest = try JSONDecoder().decode(Manifest.self, from: data)
            guard manifest.version == 1, Set(manifest.recordings.map(\.id)).count == manifest.recordings.count else {
                throw RecordingStoreError.corrupt
            }
            for recording in manifest.recordings { try validate(recording) }
            return manifest
        } catch {
            throw RecordingStoreError.corrupt
        }
    }

    private func writeManifest(_ manifest: Manifest) throws {
        let data = try JSONEncoder().encode(manifest)
        #if os(iOS)
        try data.write(to: manifestURL, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
        #else
        try data.write(to: manifestURL, options: .atomic)
        #endif
        try protect(manifestURL)
        guard try readManifest() == manifest else { throw RecordingStoreError.unverified }
    }

    private func validate(_ recording: Recording) throws {
        guard UUID(uuidString: recording.id) != nil,
              recording.createdAt.isFinite, recording.createdAt >= 0,
              recording.createdAt * 1_000 < Double(Int64.max),
              recording.duration.map({ $0.isFinite && $0 > 0 && $0 < Double(Int.max) }) ?? true,
              recording.linkedID?.isEmpty != true,
              (recording.kind != .append || recording.linkedID != nil),
              (recording.kind != .memo || recording.linkedID == nil),
              (recording.type == "wav" || recording.type == "m4a"),
              (recording.kind == .memo ? recording.type == "m4a" : recording.type == "wav"),
              recording.filename == "recording-\(recording.id).\(recording.type)"
        else { throw RecordingStoreError.invalid }
        if let backup = recording.backup {
            guard recording.cloudState == .backedUp, backup.sha256.count == 64,
                  backup.sha256.allSatisfy({ $0.isHexDigit && !$0.isUppercase }),
                  backup.bytes > 0, backup.backedUpAt > 0 else {
                throw RecordingStoreError.invalid
            }
        } else if recording.cloudState == .backedUp {
            throw RecordingStoreError.invalid
        }
    }

    private func prepareDirectory() throws {
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        try protect(directory)
    }

    private func protect(_ url: URL) throws {
        #if os(iOS)
        var protected = url
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try protected.setResourceValues(values)
        try FileManager.default.setAttributes([.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication], ofItemAtPath: url.path)
        #endif
    }

    private func exists(_ url: URL) throws -> Bool {
        do {
            _ = try FileManager.default.attributesOfItem(atPath: url.path)
            return true
        } catch {
            let failure = error as NSError
            if (failure.domain == NSCocoaErrorDomain &&
                (failure.code == NSFileReadNoSuchFileError || failure.code == NSFileNoSuchFileError)) ||
                (failure.domain == NSPOSIXErrorDomain && failure.code == 2) {
                return false
            }
            throw error
        }
    }

    private func equalBytes(_ first: URL, _ second: URL) throws -> Bool {
        let a = try FileHandle(forReadingFrom: first)
        defer { try? a.close() }
        let b = try FileHandle(forReadingFrom: second)
        defer { try? b.close() }
        while true {
            let left = try a.read(upToCount: 128 * 1024) ?? Data()
            let right = try b.read(upToCount: 128 * 1024) ?? Data()
            if left != right { return false }
            if left.isEmpty { return true }
        }
    }
}

#if canImport(Combine)
@MainActor
final class RecordingLibrary: ObservableObject {
    static let shared = RecordingLibrary()
    @Published private(set) var recordings: [Recording] = []
    @Published private(set) var error = ""
    private let store = RecordingStore(directory: URL.applicationSupportDirectory.appending(path: "Recordings", directoryHint: .isDirectory))

    func refresh() {
        do {
            recordings = try store.list().sorted { $0.createdAt > $1.createdAt }
            error = ""
        } catch {
            self.error = "Recordings could not be refreshed. Recovery records are kept."
        }
    }

    func playbackURL(for recording: Recording) throws -> URL {
        try store.playbackURL(for: recording)
    }

    func recording(id: String) throws -> Recording? {
        try store.list().first { $0.id == id }
    }

    func verify(_ recording: Recording, source: URL) throws {
        try store.verify(recording, source: source)
    }

    func archive(_ recording: Recording, from source: URL) throws {
        try store.archive(recording, from: source)
        refresh()
    }

    func markBackedUp(id: String, backup: RecordingBackup) throws {
        try store.markBackedUp(id: id, backup: backup)
        refresh()
    }

    func markBackupPending(id: String, failure: RecordingBackupFailure? = nil) throws {
        try store.markBackupPending(id: id, failure: failure)
        refresh()
    }

    func delete(_ recording: Recording) throws {
        try store.delete(recording)
        refresh()
    }
}
#endif
