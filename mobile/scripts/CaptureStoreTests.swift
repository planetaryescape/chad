import Foundation

struct TestFailure: Error, CustomStringConvertible {
    let description: String
}

func expect(_ condition: @autoclosure () throws -> Bool, _ message: String) throws {
    guard try condition() else { throw TestFailure(description: message) }
}

func expectThrows<T>(_ message: String, _ body: () throws -> T) throws {
    do {
        _ = try body()
    } catch {
        return
    }
    throw TestFailure(description: "\(message): expected an error")
}

func withStoreURL(_ body: (URL, UserDefaults, String) throws -> Void) throws {
    let root = FileManager.default.temporaryDirectory
        .appendingPathComponent("chad-capture-tests-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: root) }
    let suite = "chad.capture.tests.\(UUID().uuidString)"
    guard let defaults = UserDefaults(suiteName: suite) else {
        throw TestFailure(description: "could not create isolated defaults")
    }
    defer { defaults.removePersistentDomain(forName: suite) }
    try body(root.appendingPathComponent("captures.json"), defaults, "capture.pending")
}

func testRestartPreservesInbox() throws {
    try withStoreURL { url, defaults, key in
        let first = CaptureStore(url: url, defaults: defaults, legacyKey: key)
        try first.add(.reminder(id: "capture-a", text: "call mom"))
        try first.add(.openComposer(id: "capture-compose"))

        let restarted = CaptureStore(url: url, defaults: defaults, legacyKey: key)
        let pending = try restarted.pending()
        try expect(
            pending == [
                .reminder(id: "capture-a", text: "call mom"),
                .openComposer(id: "capture-compose"),
            ],
            "pending captures survive a new store instance"
        )
    }
}

func testCommitBeforeAckReplayAndSelectiveAck() throws {
    try withStoreURL { url, defaults, key in
        let first = CaptureStore(url: url, defaults: defaults, legacyKey: key)
        try first.add(.reminder(id: "capture-a", text: "first"))
        try first.add(.reminder(id: "capture-b", text: "second"))

        let storeURL = url.deletingLastPathComponent().appendingPathComponent("store.json")
        let committed = #"{"items":[{"id":"capture-a","title":"first"}],"notes":[]}"#
        try Data(committed.utf8).write(to: storeURL, options: .atomic)

        let restarted = CaptureStore(url: url, defaults: defaults, legacyKey: key)
        let pendingIDs = try restarted.reminderIDs()
        try expect(
            pendingIDs == Set(["capture-a", "capture-b"]),
            "committing the store does not clear the capture inbox"
        )

        let object = try JSONSerialization.jsonObject(with: Data(contentsOf: storeURL)) as? [String: Any]
        let items = object?["items"] as? [[String: Any]] ?? []
        let persistedIDs = Set(items.compactMap { $0["id"] as? String })
        try expect(
            persistedIDs == Set(["capture-a"]),
            "the committed store contains the replayable capture ID"
        )

        try restarted.acknowledge(["capture-a"])
        let afterFirstAck = CaptureStore(url: url, defaults: defaults, legacyKey: key)
        let firstRemaining = try afterFirstAck.pending()
        try expect(
            firstRemaining == [.reminder(id: "capture-b", text: "second")],
            "acknowledging one capture leaves the others pending"
        )

        try afterFirstAck.acknowledge(["capture-b"])
        let afterSecondAck = CaptureStore(url: url, defaults: defaults, legacyKey: key)
        let secondRemaining = try afterSecondAck.pending()
        try expect(secondRemaining.isEmpty, "acknowledging the last capture empties the inbox")
    }
}

func testCorruptStorageDoesNotOverwriteOrClearLegacy() throws {
    try withStoreURL { url, defaults, key in
        let corrupt = "not json"
        try Data(corrupt.utf8).write(to: url, options: .atomic)
        defaults.set(["legacy pending"], forKey: key)
        let store = CaptureStore(url: url, defaults: defaults, legacyKey: key)

        try expectThrows("pending rejects corrupt storage") { _ = try store.pending() }
        try expectThrows("add rejects corrupt storage") {
            try store.add(.reminder(id: "capture-new", text: "new"))
        }
        try expectThrows("acknowledge rejects corrupt storage") {
            try store.acknowledge(["legacy-capture-0"])
        }

        let stored = try String(contentsOf: url, encoding: .utf8)
        try expect(stored == corrupt, "corrupt storage is not overwritten")
        try expect(
            defaults.stringArray(forKey: key) == ["legacy pending"],
            "legacy entries remain when storage is corrupt"
        )
    }
}

func testWriteFailureLeavesInboxAndLegacyIntact() throws {
    try withStoreURL { url, defaults, key in
        let blocked = url.deletingLastPathComponent().appendingPathComponent("blocked")
        try Data("file".utf8).write(to: blocked, options: .atomic)
        let blockedURL = blocked.appendingPathComponent("captures.json")
        let store = CaptureStore(url: blockedURL, defaults: defaults, legacyKey: key)

        try expectThrows("add reports write failure") {
            try store.add(.reminder(id: "capture-a", text: "first"))
        }

        defaults.set(["legacy pending"], forKey: key)
        try expectThrows("legacy migration reports write failure") { _ = try store.pending() }
        try expect(
            defaults.stringArray(forKey: key) == ["legacy pending"],
            "failed migration keeps legacy entries"
        )
        defaults.removeObject(forKey: key)

        let directory = url.deletingLastPathComponent().appendingPathComponent("readonly", isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let readOnlyURL = directory.appendingPathComponent("captures.json")
        let readOnly = CaptureStore(url: readOnlyURL, defaults: defaults, legacyKey: key)
        try readOnly.add(.reminder(id: "capture-kept", text: "kept"))
        try FileManager.default.setAttributes([.posixPermissions: 0o555], ofItemAtPath: directory.path)
        do {
            try expectThrows("acknowledge reports write failure") {
                try readOnly.acknowledge(["capture-kept"])
            }
        } catch {
            try? FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: directory.path)
            throw error
        }
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: directory.path)
        let remaining = try readOnly.pending()
        try expect(
            remaining == [.reminder(id: "capture-kept", text: "kept")],
            "failed acknowledgement leaves the capture pending"
        )
    }
}

func testLegacyMigrationPreservesAllEntries() throws {
    try withStoreURL { url, defaults, key in
        defaults.set(["", "call mom", "call mom"], forKey: key)
        let store = CaptureStore(url: url, defaults: defaults, legacyKey: key)
        let expected: [Capture] = [
            .openComposer(id: "legacy-capture-0"),
            .reminder(id: "legacy-capture-1", text: "call mom"),
            .reminder(id: "legacy-capture-2", text: "call mom"),
        ]
        let migrated = try store.pending()
        try expect(migrated == expected, "legacy strings migrate with stable IDs")
        try expect(defaults.object(forKey: key) == nil, "legacy key is removed after the migrated write")
        let restarted = CaptureStore(url: url, defaults: defaults, legacyKey: key)
        let restartedEntries = try restarted.pending()
        try expect(restartedEntries == expected, "migrated entries survive a restart")
    }

    try withStoreURL { url, defaults, key in
        let existing: [Capture] = [
            .reminder(id: "capture-existing", text: "existing"),
            .reminder(id: "legacy-capture-0", text: "first"),
        ]
        try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        try JSONEncoder().encode(existing).write(to: url, options: .atomic)
        defaults.set(["first", "second", ""], forKey: key)
        let store = CaptureStore(url: url, defaults: defaults, legacyKey: key)
        let expected: [Capture] = existing + [
            .reminder(id: "legacy-capture-1", text: "second"),
            .openComposer(id: "legacy-capture-2"),
        ]
        let merged = try store.pending()
        try expect(
            merged == expected,
            "both identified and legacy entries survive without duplicates"
        )
        try expect(defaults.object(forKey: key) == nil, "legacy key clears only after both formats merge")
        let restarted = CaptureStore(url: url, defaults: defaults, legacyKey: key)
        let restartedEntries = try restarted.pending()
        try expect(restartedEntries == expected, "merged migration survives a restart")
    }
}

@main
struct CaptureStoreTests {
    static func main() throws {
        try testRestartPreservesInbox()
        try testCommitBeforeAckReplayAndSelectiveAck()
        try testCorruptStorageDoesNotOverwriteOrClearLegacy()
        try testWriteFailureLeavesInboxAndLegacyIntact()
        try testLegacyMigrationPreservesAllEntries()
        print("capture store tests passed")
    }
}
