import Foundation

enum Capture: Codable, Equatable {
    case openComposer(id: String)
    case reminder(id: String, text: String)

    var id: String {
        switch self {
        case let .openComposer(id): id
        case let .reminder(id, _): id
        }
    }
}

enum CaptureStoreError: Error {
    case corrupt(any Error)
    case invalidLegacy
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
        var entries = try entriesLocked()
        entries.append(capture)
        try writeLocked(entries)
    }

    func acknowledge(_ ids: Set<String>) throws {
        lock.lock()
        defer { lock.unlock() }
        guard !ids.isEmpty else { return }
        let entries = try entriesLocked()
        let remaining = entries.filter { !ids.contains($0.id) }
        guard remaining.count != entries.count else { return }
        try writeLocked(remaining)
    }

    func reminderIDs() throws -> Set<String> {
        lock.lock()
        defer { lock.unlock() }
        return Set(try entriesLocked().compactMap { capture in
            guard case let .reminder(id, _) = capture else { return nil }
            return id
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
            return try JSONDecoder().decode([Capture].self, from: data)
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
    }
}
