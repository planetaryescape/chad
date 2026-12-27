import Foundation

struct CaptureReference: Codable, Equatable, Hashable {
    enum Kind: String, Codable { case reminder, note, append }
    enum Outcome: String, Codable { case saved, conflict }
    let id: String
    let kind: Kind
    let outcome: Outcome?

    init(id: String, kind: Kind, outcome: Outcome? = nil) {
        self.id = id
        self.kind = kind
        self.outcome = outcome
    }
}

struct VoiceAppendReference: Hashable {
    let id: String
    let noteId: String
}

enum Capture: Codable, Equatable {
    case openComposer(id: String)
    case reminder(id: String, text: String)
    case voiceReminder(id: String, text: String)
    case voiceNote(id: String, title: String, body: String)
    case voiceAppend(id: String, noteId: String, expectedTitle: String, expectedBody: String, text: String)
    case voiceReceipt(id: String)
    case voiceDiscardReceipt(id: String)
    case voiceConflict(id: String)

    var id: String {
        switch self {
        case let .openComposer(id): id
        case let .reminder(id, _): id
        case let .voiceReminder(id, _): id
        case let .voiceNote(id, _, _): id
        case let .voiceAppend(id, _, _, _, _): id
        case let .voiceReceipt(id): id
        case let .voiceDiscardReceipt(id): id
        case let .voiceConflict(id): id
        }
    }
}

enum CaptureStoreError: Error {
    case corrupt(any Error)
    case invalidLegacy
    case collision
    case unverified
}

final class CaptureStore {
    private let url: URL
    private let defaults: UserDefaults
    private let legacyKey: String
    private let lock = NSLock()

    init(url: URL, defaults: UserDefaults = .standard, legacyKey: String = "capture.pending") {
        self.url = url
        self.defaults = defaults
        self.legacyKey = legacyKey
    }

    func pending() throws -> [Capture] {
        lock.lock()
        defer { lock.unlock() }
        return try entriesLocked()
    }

    func add(_ capture: Capture) throws {
        lock.lock()
        defer { lock.unlock() }
        switch capture {
        case .openComposer, .reminder: break
        default: throw CaptureStoreError.collision
        }
        var entries = try entriesLocked()
        guard !entries.contains(where: { $0.id == capture.id }) else { throw CaptureStoreError.collision }
        entries.append(capture)
        try writeLocked(entries)
    }

    func addVoice(_ capture: Capture) throws {
        lock.lock()
        defer { lock.unlock() }
        let entries = try entriesLocked()
        if let existing = entries.first(where: { $0.id == capture.id }) {
            if existing == capture || existing == .voiceReceipt(id: capture.id) { return }
            throw CaptureStoreError.collision
        }
        switch capture {
        case .voiceReminder, .voiceNote, .voiceAppend:
            guard !entries.contains(where: { $0.voiceReference != nil }) else { throw CaptureStoreError.collision }
            try writeLocked(entries + [capture])
        default:
            throw CaptureStoreError.collision
        }
    }

    func acknowledge(_ ids: Set<String>) throws {
        lock.lock()
        defer { lock.unlock() }
        guard !ids.isEmpty else { return }
        let entries = try entriesLocked()
        let remaining = entries.compactMap { capture -> Capture? in
            guard ids.contains(capture.id) else { return capture }
            switch capture {
            case .voiceReminder, .voiceNote, .voiceAppend, .voiceReceipt, .voiceDiscardReceipt, .voiceConflict:
                return capture
            default:
                return nil
            }
        }
        guard remaining != entries else { return }
        try writeLocked(remaining)
    }

    func addVoiceDiscardReceipt(_ id: String) throws {
        lock.lock()
        defer { lock.unlock() }
        let entries = try entriesLocked()
        if entries.contains(.voiceDiscardReceipt(id: id)) { return }
        if entries.contains(.voiceConflict(id: id)) {
            try writeLocked(entries.map { $0 == .voiceConflict(id: id) ? .voiceDiscardReceipt(id: id) : $0 })
        } else {
            guard !entries.contains(where: { $0.id == id }) else { throw CaptureStoreError.collision }
            try writeLocked(entries + [.voiceDiscardReceipt(id: id)])
        }
    }

    func acknowledgeCaptures(_ captures: Set<CaptureReference>) throws {
        lock.lock()
        defer { lock.unlock() }
        guard !captures.isEmpty else { return }
        let entries = try entriesLocked()
        let remaining = entries.compactMap { capture -> Capture? in
            switch capture {
            case let .reminder(id, _):
                return captures.contains(CaptureReference(id: id, kind: .reminder)) ? nil : capture
            case let .voiceReminder(id, _):
                if captures.contains(CaptureReference(id: id, kind: .reminder, outcome: .saved)) { return .voiceReceipt(id: id) }
                if captures.contains(CaptureReference(id: id, kind: .reminder, outcome: .conflict)) { return .voiceConflict(id: id) }
                return capture
            case let .voiceNote(id, _, _):
                return captures.contains(CaptureReference(id: id, kind: .note, outcome: .saved)) ? .voiceReceipt(id: id) : capture
            case let .voiceAppend(id, _, _, _, _):
                if captures.contains(CaptureReference(id: id, kind: .append, outcome: .saved)) { return .voiceReceipt(id: id) }
                if captures.contains(CaptureReference(id: id, kind: .append, outcome: .conflict)) { return .voiceConflict(id: id) }
                return capture
            default:
                return capture
            }
        }
        guard remaining != entries else { return }
        try writeLocked(remaining)
    }

    func consumeVoiceReceipt(_ id: String) throws {
        lock.lock()
        defer { lock.unlock() }
        let entries = try entriesLocked()
        let remaining = entries.filter { $0 != .voiceReceipt(id: id) && $0 != .voiceDiscardReceipt(id: id) }
        guard remaining.count != entries.count else { return }
        try writeLocked(remaining)
    }

    func reminderIDs() throws -> Set<String> {
        lock.lock()
        defer { lock.unlock() }
        return Set(try entriesLocked().compactMap { capture in
            switch capture {
            case let .reminder(id, _), let .voiceReminder(id, _): return id
            default: return nil
            }
        })
    }

    func noteIDs() throws -> Set<String> {
        lock.lock()
        defer { lock.unlock() }
        return Set(try entriesLocked().compactMap { capture in
            guard case let .voiceNote(id, _, _) = capture else { return nil }
            return id
        })
    }

    func appendReferences() throws -> Set<VoiceAppendReference> {
        lock.lock()
        defer { lock.unlock() }
        return Set(try entriesLocked().compactMap { capture in
            guard case let .voiceAppend(id, noteId, _, _, _) = capture else { return nil }
            return VoiceAppendReference(id: id, noteId: noteId)
        })
    }

    private func entriesLocked() throws -> [Capture] {
        var entries = try readLocked() ?? []
        if let legacy = try legacyStringsLocked() {
            let merged = merge(entries: entries, legacy: legacy)
            try writeLocked(merged)
            defaults.removeObject(forKey: legacyKey)
            entries = merged
        }
        return entries
    }

    private func readLocked() throws -> [Capture]? {
        guard FileManager.default.fileExists(atPath: url.path) else { return nil }
        do {
            let data = try Data(contentsOf: url)
            let entries = try JSONDecoder().decode([Capture].self, from: data)
            guard Set(entries.map(\.id)).count == entries.count else { throw CaptureStoreError.collision }
            return entries
        } catch {
            throw CaptureStoreError.corrupt(error)
        }
    }

    private func legacyStringsLocked() throws -> [String]? {
        guard defaults.object(forKey: legacyKey) != nil else { return nil }
        guard let strings = defaults.stringArray(forKey: legacyKey) else {
            throw CaptureStoreError.invalidLegacy
        }
        return strings
    }

    private func merge(entries: [Capture], legacy: [String]) -> [Capture] {
        var merged = entries
        var known = Set(entries.map(\.id))
        for (index, text) in legacy.enumerated() {
            let id = "legacy-capture-\(index)"
            guard known.insert(id).inserted else { continue }
            merged.append(
                text.isEmpty
                    ? .openComposer(id: id)
                    : .reminder(id: id, text: text)
            )
        }
        return merged
    }

    private func writeLocked(_ entries: [Capture]) throws {
        try FileManager.default.createDirectory(
            at: url.deletingLastPathComponent(),
            withIntermediateDirectories: true
        )
        let data = try JSONEncoder().encode(entries)
        #if os(iOS)
        try data.write(to: url, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
        #else
        try data.write(to: url, options: .atomic)
        #endif
        guard try Data(contentsOf: url) == data else { throw CaptureStoreError.unverified }
    }
}

extension Capture {
    var voiceReference: CaptureReference? {
        switch self {
        case let .voiceReminder(id, _): CaptureReference(id: id, kind: .reminder)
        case let .voiceNote(id, _, _): CaptureReference(id: id, kind: .note)
        case let .voiceAppend(id, _, _, _, _): CaptureReference(id: id, kind: .append)
        default: nil
        }
    }
}
