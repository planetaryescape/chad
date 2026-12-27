import Foundation

struct LocalStoreTestFailure: Error, CustomStringConvertible {
    let description: String
}

func expect(_ condition: @autoclosure () throws -> Bool, _ message: String) throws {
    guard try condition() else { throw LocalStoreTestFailure(description: message) }
}

func expectThrows<T>(_ message: String, _ body: () throws -> T) throws {
    do {
        _ = try body()
    } catch {
        return
    }
    throw LocalStoreTestFailure(description: "\(message): expected an error")
}

func withPaths(_ body: (URL, URL) throws -> Void) throws {
    let root = FileManager.default.temporaryDirectory
        .appendingPathComponent("chad-local-store-tests-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: root) }
    try body(
        root.appendingPathComponent("journal.json"),
        root.appendingPathComponent("store.json")
    )
}

func json(_ text: String) throws -> JSONValue {
    try JSONDecoder().decode(JSONValue.self, from: Data(text.utf8))
}

let legacyFixture = """
{
  "items": [
    {
      "id": "apple-item-1",
      "title": "Call mom",
      "due": 1720000000123,
      "repeat": null,
      "doneAt": null,
      "createdAt": 1719990000000,
      "noteId": null,
      "apple": {"uuid": "A1", "flags": ["flagged"]}
    },
    {
      "id": "apple-item-2",
      "title": "Pay rent",
      "due": 1720003600000,
      "repeat": "monthly",
      "doneAt": null,
      "createdAt": 1719990000001,
      "noteId": "apple-note-1",
      "extraNumber": 1.5
    }
  ],
  "notes": [
    {
      "id": "apple-note-1",
      "title": "List",
      "body": "Milk\\nEggs",
      "updatedAt": 1720000000456,
      "appleFolder": "Inbox"
    }
  ],
  "importedFrom": "apple",
  "schema": "legacy-custom"
}
"""

func item(_ id: String, title: String) -> JSONValue {
    .object([
        "id": .string(id),
        "title": .string(title),
        "due": .int(1_720_000_000_123),
        "repeat": .null,
        "doneAt": .null,
        "createdAt": .int(1_719_990_000_000),
        "noteId": .null,
        "apple": .object(["uuid": .string("A1"), "flags": .array([.string("flagged")])]),
    ])
}

func changing(_ value: JSONValue, _ fields: [String: JSONValue]) -> JSONValue {
    guard case var .object(object) = value else { return value }
    for (key, field) in fields { object[key] = field }
    return .object(object)
}

func objectFields(_ value: JSONValue) -> [String: JSONValue]? {
    guard case let .object(object) = value else { return nil }
    return object
}

func arrayValues(_ value: JSONValue?) -> [JSONValue]? {
    guard case let .array(array)? = value else { return nil }
    return array
}

func stringValue(_ value: JSONValue?) -> String? {
    guard case let .string(string)? = value else { return nil }
    return string
}

func intValue(_ value: JSONValue?) -> Int? {
    switch value {
    case let .int(number)?:
        return Int(exactly: number)
    case let .uint(number)?:
        return Int(exactly: number)
    default:
        return nil
    }
}

func recordFields(_ record: JSONValue) -> [String: JSONValue]? {
    objectFields(record)
}

func recordID(_ record: JSONValue) -> String? {
    stringValue(recordFields(record)?["id"])
}

func records(_ store: JSONValue, kind: RecordChange.Kind) -> [JSONValue] {
    arrayValues(objectFields(store)?[kind.storeKey]) ?? []
}

func record(_ store: JSONValue, id: String) -> JSONValue? {
    for kind in [RecordChange.Kind.item, .note] {
        if let found = records(store, kind: kind).first(where: { recordID($0) == id }) {
            return found
        }
    }
    return nil
}

func editEnvelope(_ url: URL, _ body: (inout [String: JSONValue]) throws -> Void) throws {
    let decoded = try JSONDecoder().decode(JSONValue.self, from: Data(contentsOf: url))
    guard case let .object(existing) = decoded else {
        throw LocalStoreTestFailure(description: "envelope should be an object")
    }
    var root = existing
    try body(&root)
    try JSONEncoder().encode(JSONValue.object(root)).write(to: url, options: .atomic)
}

func testLegacyMigrationPreservesStoreAndOriginal() throws {
    try withPaths { envelope, legacy in
        let original = Data(legacyFixture.utf8)
        try original.write(to: legacy)
        let store = try LocalStore(
            envelopeURL: envelope,
            legacyStoreURL: legacy,
            newStoreId: "store-a"
        )
        let state = try store.state()
        let expected = try json(legacyFixture)
        try expect(state.storeId == "store-a", "migration uses the supplied store id")
        try expect(state.revision == 0, "migration starts at revision zero")
        try expect(state.operations.isEmpty, "migration has no mutation receipts")
        try expect(state.conflicts.isEmpty, "migration has no conflicts")
        try expect(state.store == expected, "migration preserves every store field and value")
        try expect(try Data(contentsOf: legacy) == original, "migration leaves the legacy file untouched")

        let reopened = try LocalStore(
            envelopeURL: envelope,
            legacyStoreURL: legacy,
            newStoreId: "different-store-id"
        )
        let again = try reopened.state()
        try expect(again.storeId == "store-a", "an existing envelope keeps its store id")
        try expect(again.store == expected, "an existing envelope keeps migrated records")
        try expect(try Data(contentsOf: legacy) == original, "reopening does not rewrite the legacy file")
    }
}

func testCorruptEnvelopeBlocksMigrationFallback() throws {
    try withPaths { envelope, legacy in
        let legacyData = Data(legacyFixture.utf8)
        let corrupt = Data("not an envelope".utf8)
        try legacyData.write(to: legacy)
        try corrupt.write(to: envelope)

        try expectThrows("opening refuses a corrupt envelope") {
            _ = try LocalStore(
                envelopeURL: envelope,
                legacyStoreURL: legacy,
                newStoreId: "store-a"
            )
        }
        try expect(try Data(contentsOf: envelope) == corrupt, "corrupt envelope is not overwritten")
        try expect(try Data(contentsOf: legacy) == legacyData, "legacy store is not used as fallback")
    }
}

func testWriteFailureKeepsOldAuthoritativeData() throws {
    try withPaths { envelope, legacy in
        let original = item("apple-item-1", title: "Call mom")
        let initialStore = JSONValue.object(["items": .array([original]), "notes": .array([])])
        try JSONEncoder().encode(initialStore).write(to: legacy)
        let store = try LocalStore(
            envelopeURL: envelope,
            legacyStoreURL: legacy,
            newStoreId: "store-a"
        )
        let firstChanges = [RecordChange(
            kind: .item,
            id: "apple-item-1",
            before: original,
            after: changing(original, ["title": .string("Call mom today")])
        )]
        _ = try store.commit(storeId: "store-a", operationId: "op-1", timestamp: 10, changes: firstChanges)
        let beforeFailure = try Data(contentsOf: envelope)
        let beforeState = try store.state()

        let failing = try LocalStore(
            envelopeURL: envelope,
            legacyStoreURL: legacy,
            newStoreId: "unused",
            replaceEnvelope: { _, _ in
                throw LocalStoreTestFailure(description: "injected write failure")
            }
        )
        let current = record(beforeState.store, id: "apple-item-1")!
        let secondChanges = [RecordChange(
            kind: .item,
            id: "apple-item-1",
            before: current,
            after: changing(current, ["title": .string("Should not commit")]),
            expectedVersion: 1
        )]
        try expectThrows("commit reports a failed envelope replacement") {
            _ = try failing.commit(storeId: "store-a", operationId: "op-2", timestamp: 20, changes: secondChanges)
        }
        try expect(try Data(contentsOf: envelope) == beforeFailure, "failed replacement leaves the old envelope bytes")
        let reopened = try LocalStore(
            envelopeURL: envelope,
            legacyStoreURL: legacy,
            newStoreId: "unused"
        )
        let afterFailure = try reopened.state()
        try expect(afterFailure == beforeState, "failed replacement leaves the authoritative state unchanged")
        try expect(afterFailure.operations.map(\.operationId) == ["op-1"], "failed operation has no receipt")
    }
}

func testCommittedBeforeReplyFailureReplaysSameOperation() throws {
    try withPaths { envelope, legacy in
        let original = item("apple-item-1", title: "Call mom")
        let initialStore = JSONValue.object(["items": .array([original]), "notes": .array([])])
        try JSONEncoder().encode(initialStore).write(to: legacy)
        _ = try LocalStore(
            envelopeURL: envelope,
            legacyStoreURL: legacy,
            newStoreId: "store-a"
        )
        let changes = [RecordChange(
            kind: .item,
            id: "apple-item-1",
            before: original,
            after: changing(original, ["title": .string("Committed without reply")])
        )]
        let uncertain = try LocalStore(
            envelopeURL: envelope,
            legacyStoreURL: legacy,
            newStoreId: "unused",
            replaceEnvelope: { url, data in
                try LocalEnvelopeFile.replaceAtomically(url, data: data)
                throw LocalStoreTestFailure(description: "reply lost after replacement")
            }
        )
        try expectThrows("commit reports the lost reply") {
            _ = try uncertain.commit(
                storeId: "store-a",
                operationId: "op-uncertain",
                timestamp: 10,
                changes: changes
            )
        }

        let restarted = try LocalStore(
            envelopeURL: envelope,
            legacyStoreURL: legacy,
            newStoreId: "unused"
        )
        let afterFailure = try restarted.state()
        try expect(afterFailure.revision == 1, "the replacement committed before the error")
        try expect(afterFailure.operations.count == 1, "the committed operation has one receipt")
        try expect(record(afterFailure.store, id: "apple-item-1") == changes[0].after, "the change is durable after the error")

        let replay = try restarted.commit(
            storeId: "store-a",
            operationId: "op-uncertain",
            timestamp: 99,
            changes: changes
        )
        guard case let .committed(receipt) = replay else {
            throw LocalStoreTestFailure(description: "replaying the uncertain operation returns its receipt")
        }
        try expect(
            receipt == CommitReceipt(
                storeId: "store-a",
                operationId: "op-uncertain",
                revision: 1,
                timestamp: 10
            ),
            "replay returns the original committed receipt"
        )
        let afterReplay = try restarted.state()
        try expect(afterReplay.revision == 1, "replay does not advance revision again")
        try expect(afterReplay.operations.count == 1, "replay does not duplicate the receipt")
    }
}

func testBothWriterOrdersPreserveFirstChangeAndConflict() throws {
    for uiFirst in [true, false] {
        try withPaths { envelope, legacy in
            let original = item("apple-item-1", title: "Call mom")
            let initialStore = JSONValue.object(["items": .array([original]), "notes": .array([])])
            try JSONEncoder().encode(initialStore).write(to: legacy)
            let store = try LocalStore(
                envelopeURL: envelope,
                legacyStoreURL: legacy,
                newStoreId: "store-a"
            )
            let ui = RecordChange(
                kind: .item,
                id: "apple-item-1",
                before: original,
                after: changing(original, ["title": .string("Call mom today")])
            )
            let lock = RecordChange(
                kind: .item,
                id: "apple-item-1",
                before: original,
                after: changing(original, ["doneAt": .int(2_000)])
            )
            let first = uiFirst ? ui : lock
            let second = uiFirst ? lock : ui
            let firstName = uiFirst ? "ui" : "lock"
            let secondName = uiFirst ? "lock" : "ui"

            let firstOutcome = try store.commit(
                storeId: "store-a",
                operationId: "\(firstName)-op",
                timestamp: 10,
                changes: [first]
            )
            guard case .committed = firstOutcome else {
                throw LocalStoreTestFailure(description: "first \(firstName) write should commit")
            }
            let secondOutcome = try store.commit(
                storeId: "store-a",
                operationId: "\(secondName)-op",
                timestamp: 11,
                changes: [second]
            )
            guard case let .conflict(conflict) = secondOutcome else {
                throw LocalStoreTestFailure(description: "second \(secondName) write should conflict")
            }
            try expect(conflict.operationId == "\(secondName)-op", "the conflict names the rejected operation")
            try expect(conflict.changes == [second], "the conflict preserves the proposed change")
            try expect(conflict.current.count == 1, "the conflict includes the current target record")
            try expect(conflict.current[0].record == first.after, "the conflict includes the winner record")
            let state = try store.state()
            try expect(state.revision == 1, "a rejected overlap does not advance content revision")
            try expect(state.operations.map(\.operationId) == ["\(firstName)-op"], "only the first writer commits")
            try expect(state.conflicts == [conflict], "the rejected proposal is kept durably")
            try expect(record(state.store, id: "apple-item-1") == first.after, "the first change remains intact")
        }
    }
}

func testUnrelatedRecordChangesBothCommit() throws {
    try withPaths { envelope, legacy in
        let first = item("apple-item-1", title: "Call mom")
        let second = item("apple-item-2", title: "Pay rent")
        let initialStore = JSONValue.object(["items": .array([first, second]), "notes": .array([])])
        try JSONEncoder().encode(initialStore).write(to: legacy)
        let store = try LocalStore(
            envelopeURL: envelope,
            legacyStoreURL: legacy,
            newStoreId: "store-a"
        )
        let changesA = [RecordChange(
            kind: .item,
            id: "apple-item-1",
            before: first,
            after: changing(first, ["title": .string("Call mom today")])
        )]
        let changesB = [RecordChange(
            kind: .item,
            id: "apple-item-2",
            before: second,
            after: changing(second, ["doneAt": .int(3_000)])
        )]
        let outcomeA = try store.commit(storeId: "store-a", operationId: "op-a", timestamp: 10, changes: changesA)
        let outcomeB = try store.commit(storeId: "store-a", operationId: "op-b", timestamp: 11, changes: changesB)
        guard case let .committed(receiptA) = outcomeA, case let .committed(receiptB) = outcomeB else {
            throw LocalStoreTestFailure(description: "unrelated changes should both commit")
        }
        try expect(receiptA.revision == 1 && receiptB.revision == 2, "revisions follow commit order")
        let state = try store.state()
        try expect(state.revision == 2, "both commits advance the revision")
        try expect(state.conflicts.isEmpty, "unrelated changes do not create conflicts")
        try expect(record(state.store, id: "apple-item-1") == changesA[0].after, "first unrelated change is kept")
        try expect(record(state.store, id: "apple-item-2") == changesB[0].after, "second unrelated change is kept")
    }
}

func testMultiRecordMutationIsAllOrNone() throws {
    try withPaths { envelope, legacy in
        let first = item("apple-item-1", title: "Call mom")
        let second = item("apple-item-2", title: "Pay rent")
        let initialStore = JSONValue.object(["items": .array([first, second]), "notes": .array([])])
        try JSONEncoder().encode(initialStore).write(to: legacy)
        let store = try LocalStore(
            envelopeURL: envelope,
            legacyStoreURL: legacy,
            newStoreId: "store-a"
        )
        let firstChange = RecordChange(
            kind: .item,
            id: "apple-item-1",
            before: first,
            after: changing(first, ["title": .string("First winner")])
        )
        _ = try store.commit(storeId: "store-a", operationId: "op-first", timestamp: 10, changes: [firstChange])

        let staleFirst = RecordChange(
            kind: .item,
            id: "apple-item-1",
            before: first,
            after: changing(first, ["title": .string("Stale first")])
        )
        let freshSecond = RecordChange(
            kind: .item,
            id: "apple-item-2",
            before: second,
            after: changing(second, ["title": .string("Should not apply")])
        )
        let rejected = try store.commit(
            storeId: "store-a",
            operationId: "op-rejected",
            timestamp: 11,
            changes: [staleFirst, freshSecond]
        )
        guard case let .conflict(conflict) = rejected else {
            throw LocalStoreTestFailure(description: "one overlapping record should reject the whole mutation")
        }
        try expect(conflict.changes == [staleFirst, freshSecond], "the whole proposed mutation is preserved")
        try expect(conflict.current[0].record == firstChange.after, "the overlapping current record is preserved")
        try expect(conflict.current[1].record == second, "the unrelated proposed target is also preserved")
        let rejectedState = try store.state()
        try expect(record(rejectedState.store, id: "apple-item-2") == second, "no part of a rejected mutation applies")
        try expect(rejectedState.revision == 1, "rejected multi-record mutation does not advance revision")

        let accepted = [
            RecordChange(
                kind: .item,
                id: "apple-item-1",
                before: firstChange.after,
                after: changing(first, ["title": .string("Both first")]),
                expectedVersion: 1
            ),
            RecordChange(
                kind: .item,
                id: "apple-item-2",
                before: second,
                after: changing(second, ["title": .string("Both second")])
            ),
        ]
        let outcome = try store.commit(storeId: "store-a", operationId: "op-both", timestamp: 12, changes: accepted)
        guard case let .committed(receipt) = outcome else {
            throw LocalStoreTestFailure(description: "matching multi-record mutation should commit")
        }
        try expect(receipt.revision == 2, "one multi-record mutation advances revision once")
        let state = try store.state()
        try expect(record(state.store, id: "apple-item-1") == accepted[0].after, "first record changed in the same commit")
        try expect(record(state.store, id: "apple-item-2") == accepted[1].after, "second record changed in the same commit")

        let addedNote = JSONValue.object([
            "id": .string("apple-note-new"),
            "title": .string("New note"),
            "body": .string(""),
            "updatedAt": .int(12),
        ])
        let deleteFirst = RecordChange(
            kind: .item,
            id: "apple-item-1",
            before: accepted[0].after,
            after: nil,
            expectedVersion: 2
        )
        let createNote = RecordChange(
            kind: .note,
            id: "apple-note-new",
            before: nil,
            after: addedNote,
            placement: .front
        )
        let mixed = try store.commit(
            storeId: "store-a",
            operationId: "op-mixed",
            timestamp: 13,
            changes: [deleteFirst, createNote]
        )
        guard case let .committed(mixedReceipt) = mixed else {
            throw LocalStoreTestFailure(description: "delete and create should commit together")
        }
        try expect(mixedReceipt.revision == 3, "mixed mutation advances revision once")
        let mixedState = try store.state()
        try expect(record(mixedState.store, id: "apple-item-1") == nil, "deleted record is removed")
        try expect(records(mixedState.store, kind: .note) == [addedNote], "front placement creates the first note")
    }
}

func testStaleStoreGenerationCannotCommitOrReplay() throws {
    try withPaths { envelope, legacy in
        let original = item("apple-item-1", title: "Call mom")
        let initialStore = JSONValue.object(["items": .array([original]), "notes": .array([])])
        try JSONEncoder().encode(initialStore).write(to: legacy)
        let first = try LocalStore(
            envelopeURL: envelope,
            legacyStoreURL: legacy,
            newStoreId: "store-a"
        )
        let firstChanges = [RecordChange(
            kind: .item,
            id: "apple-item-1",
            before: original,
            after: changing(original, ["title": .string("Store A")])
        )]
        _ = try first.commit(storeId: "store-a", operationId: "op-shared", timestamp: 10, changes: firstChanges)
        do {
            _ = try first.commit(storeId: "store-b", operationId: "op-shared", timestamp: 11, changes: firstChanges)
            throw LocalStoreTestFailure(description: "wrong generation must fail before returning a replay receipt")
        } catch let error as LocalStoreError {
            try expect(
                error == .storeMismatch(expected: "store-a", received: "store-b"),
                "wrong generation is checked before operation replay"
            )
        }

        let restoredEnvelope = envelope.deletingLastPathComponent().appendingPathComponent("restored.json")
        let restored = try LocalStore(
            envelopeURL: restoredEnvelope,
            legacyStoreURL: legacy,
            newStoreId: "store-b"
        )
        let restoredChanges = [RecordChange(
            kind: .item,
            id: "apple-item-1",
            before: original,
            after: changing(original, ["title": .string("Store B")])
        )]
        do {
            _ = try restored.commit(
                storeId: "store-a",
                operationId: "op-shared",
                timestamp: 11,
                changes: restoredChanges
            )
            throw LocalStoreTestFailure(description: "wrong store generation should be rejected before replay")
        } catch let error as LocalStoreError {
            try expect(
                error == .storeMismatch(expected: "store-b", received: "store-a"),
                "wrong store generation reports a store mismatch"
            )
        }
        let restoredBefore = try restored.state()
        try expect(restoredBefore.revision == 0, "wrong generation does not change the restored revision")
        try expect(restoredBefore.operations.isEmpty, "wrong generation does not add a receipt")
        try expect(record(restoredBefore.store, id: "apple-item-1") == original, "wrong generation does not overwrite records")

        let restoredOutcome = try restored.commit(
            storeId: "store-b",
            operationId: "op-shared",
            timestamp: 12,
            changes: restoredChanges
        )
        guard case .committed = restoredOutcome else {
            throw LocalStoreTestFailure(description: "the current store generation can commit")
        }
    }
}

func testRecordVersionRejectsValueOnlyABA() throws {
    try withPaths { envelope, legacy in
        let original = item("apple-item-1", title: "Call mom")
        let initialStore = JSONValue.object(["items": .array([original]), "notes": .array([])])
        try JSONEncoder().encode(initialStore).write(to: legacy)
        let store = try LocalStore(
            envelopeURL: envelope,
            legacyStoreURL: legacy,
            newStoreId: "store-a"
        )
        let away = RecordChange(
            kind: .item,
            id: "apple-item-1",
            before: original,
            after: changing(original, ["title": .string("Changed")]),
            expectedVersion: 0
        )
        _ = try store.commit(storeId: "store-a", operationId: "op-away", timestamp: 10, changes: [away])
        let back = RecordChange(
            kind: .item,
            id: "apple-item-1",
            before: away.after,
            after: original,
            expectedVersion: 1
        )
        _ = try store.commit(storeId: "store-a", operationId: "op-back", timestamp: 11, changes: [back])
        let afterABA = try store.state()
        try expect(record(afterABA.store, id: "apple-item-1") == original, "value returned to the original state")
        try expect(
            afterABA.recordVersions[RecordKey(kind: .item, id: "apple-item-1")] == 2,
            "the record version still advanced across the round trip"
        )

        let stale = RecordChange(
            kind: .item,
            id: "apple-item-1",
            before: original,
            after: changing(original, ["title": .string("Stale value")]),
            expectedVersion: 0
        )
        let outcome = try store.commit(
            storeId: "store-a",
            operationId: "op-stale",
            timestamp: 12,
            changes: [stale]
        )
        guard case let .conflict(conflict) = outcome else {
            throw LocalStoreTestFailure(description: "matching value with an old record version must conflict")
        }
        try expect(conflict.current[0].version == 2, "the conflict exposes the current record version")
        try expect(conflict.current[0].record == original, "the conflict exposes the current record value")
        let afterConflict = try store.state()
        try expect(afterConflict.revision == 2, "ABA conflict does not advance revision")
        try expect(record(afterConflict.store, id: "apple-item-1") == original, "stale value does not overwrite the ABA state")

        let current = RecordChange(
            kind: .item,
            id: "apple-item-1",
            before: original,
            after: changing(original, ["title": .string("Fresh value")]),
            expectedVersion: 2
        )
        let fresh = try store.commit(
            storeId: "store-a",
            operationId: "op-fresh",
            timestamp: 13,
            changes: [current]
        )
        guard case .committed = fresh else {
            throw LocalStoreTestFailure(description: "the current record version can commit")
        }
    }
}

func testRevisionAndRecordVersionOverflowAreRejected() throws {
    try withPaths { envelope, legacy in
        let original = item("apple-item-1", title: "Call mom")
        let initialStore = JSONValue.object(["items": .array([original]), "notes": .array([])])
        try JSONEncoder().encode(initialStore).write(to: legacy)
        let store = try LocalStore(
            envelopeURL: envelope,
            legacyStoreURL: legacy,
            newStoreId: "store-a"
        )
        let change = RecordChange(
            kind: .item,
            id: "apple-item-1",
            before: original,
            after: changing(original, ["title": .string("Changed")]),
            expectedVersion: 0
        )
        try editEnvelope(envelope) { root in
            root["revision"] = .int(Int64(Int.max))
        }
        let beforeRevisionFailure = try Data(contentsOf: envelope)
        do {
            _ = try store.commit(storeId: "store-a", operationId: "op-max", timestamp: 10, changes: [change])
            throw LocalStoreTestFailure(description: "revision at Int.max must not overflow")
        } catch let error as LocalStoreError {
            try expect(error == .revisionOverflow(current: Int.max), "revision overflow is a typed error")
        }
        try expect(try Data(contentsOf: envelope) == beforeRevisionFailure, "overflow rejection leaves the envelope unchanged")
        let maxState = try store.state()
        try expect(maxState.revision == Int.max, "overflow rejection leaves revision at the boundary")
        try expect(maxState.operations.isEmpty, "overflow rejection adds no receipt")
    }

    try withPaths { envelope, legacy in
        let original = item("apple-item-1", title: "Call mom")
        let initialStore = JSONValue.object(["items": .array([original]), "notes": .array([])])
        try JSONEncoder().encode(initialStore).write(to: legacy)
        let store = try LocalStore(
            envelopeURL: envelope,
            legacyStoreURL: legacy,
            newStoreId: "store-a"
        )
        try editEnvelope(envelope) { root in
            root["recordVersions"] = .array([.object([
                "kind": .string("item"),
                "id": .string("apple-item-1"),
                "version": .int(Int64(Int.max)),
            ])])
        }
        let change = RecordChange(
            kind: .item,
            id: "apple-item-1",
            before: original,
            after: changing(original, ["title": .string("Changed")]),
            expectedVersion: Int.max
        )
        do {
            _ = try store.commit(storeId: "store-a", operationId: "op-record-max", timestamp: 10, changes: [change])
            throw LocalStoreTestFailure(description: "record version at Int.max must not overflow")
        } catch let error as LocalStoreError {
            try expect(
                error == .recordVersionOverflow(kind: .item, id: "apple-item-1", current: Int.max),
                "record version overflow is a typed error"
            )
        }
        let state = try store.state()
        try expect(state.revision == 0, "record version overflow does not advance revision")
        try expect(state.operations.isEmpty, "record version overflow adds no receipt")
    }

    try withPaths { envelope, legacy in
        let initialStore = JSONValue.object(["items": .array([]), "notes": .array([])])
        try JSONEncoder().encode(initialStore).write(to: legacy)
        let store = try LocalStore(
            envelopeURL: envelope,
            legacyStoreURL: legacy,
            newStoreId: "store-a"
        )
        try editEnvelope(envelope) { root in
            root["revision"] = .uint(UInt64(Int64.max) + 1)
        }
        try expectThrows("revision above the platform integer is rejected") {
            _ = try store.state()
        }
    }
}

func testReplayAfterRestartAndPayloadMismatch() throws {
    try withPaths { envelope, legacy in
        let original = item("apple-item-1", title: "Call mom")
        let initialStore = JSONValue.object(["items": .array([original]), "notes": .array([])])
        try JSONEncoder().encode(initialStore).write(to: legacy)
        let store = try LocalStore(
            envelopeURL: envelope,
            legacyStoreURL: legacy,
            newStoreId: "store-a"
        )
        let changes = [RecordChange(
            kind: .item,
            id: "apple-item-1",
            before: original,
            after: changing(original, [
                "title": .string("Call mom today"),
                "integralDouble": .double(1000.0),
                "smallUInt": .uint(1),
            ])
        )]
        let originalOutcome = try store.commit(storeId: "store-a", operationId: "op-1", timestamp: 100, changes: changes)
        guard case let .committed(originalReceipt) = originalOutcome else {
            throw LocalStoreTestFailure(description: "initial commit should succeed")
        }
        let stateBeforeRestart = try store.state()
        let persistedItem = record(stateBeforeRestart.store, id: "apple-item-1")
        let persistedFields = persistedItem.flatMap(recordFields)
        try expect(persistedFields?["integralDouble"] == .int(1000), "integral double persists as an integer")
        try expect(persistedFields?["smallUInt"] == .int(1), "small uint persists as an integer")
        try expect(stateBeforeRestart.operations.count == 1, "the first commit has one receipt")

        let restarted = try LocalStore(
            envelopeURL: envelope,
            legacyStoreURL: legacy,
            newStoreId: "unused"
        )
        let stateAfterRestart = try restarted.state()
        try expect(stateAfterRestart == stateBeforeRestart, "state survives restart unchanged after numeric normalization")
        let replay = try restarted.commit(storeId: "store-a", operationId: "op-1", timestamp: 101, changes: changes)
        guard case let .committed(replayedReceipt) = replay else {
            throw LocalStoreTestFailure(description: "replaying a committed operation should return its receipt")
        }
        try expect(replayedReceipt == originalReceipt, "replay returns the original revision and timestamp")
        try expect(try restarted.state() == stateBeforeRestart, "numeric replay does not apply the change twice")

        let differentChanges = [RecordChange(
            kind: .item,
            id: "apple-item-1",
            before: original,
            after: changing(original, ["title": .string("Different title")])
        )]
        try expectThrows("stale operation id with a different payload is rejected") {
            _ = try restarted.commit(storeId: "store-a", operationId: "op-1", timestamp: 102, changes: differentChanges)
        }
        try expect(try restarted.state().operations.count == 1, "payload mismatch does not add a receipt")
    }
}

func testAcknowledgementSelectsExactStoreAndOperation() throws {
    try withPaths { envelope, legacy in
        let first = item("apple-item-1", title: "Call mom")
        let second = item("apple-item-2", title: "Pay rent")
        let initialStore = JSONValue.object(["items": .array([first, second]), "notes": .array([])])
        try JSONEncoder().encode(initialStore).write(to: legacy)
        let store = try LocalStore(
            envelopeURL: envelope,
            legacyStoreURL: legacy,
            newStoreId: "store-a"
        )
        _ = try store.commit(storeId: "store-a", operationId: "op-a", timestamp: 10, changes: [RecordChange(
            kind: .item,
            id: "apple-item-1",
            before: first,
            after: changing(first, ["title": .string("Changed A")])
        )])
        _ = try store.commit(storeId: "store-a", operationId: "op-b", timestamp: 11, changes: [RecordChange(
            kind: .item,
            id: "apple-item-2",
            before: second,
            after: changing(second, ["title": .string("Changed B")])
        )])

        let ackA = try store.acknowledge(
            storeId: "store-a",
            operationId: "op-a",
            remoteReceipt: "opaque-receipt-a",
            timestamp: 20
        )
        let afterAckA = try store.state()
        try expect(afterAckA.operations[0].sync == .acked, "the named operation is acknowledged")
        try expect(afterAckA.operations[0].remoteReceipt == "opaque-receipt-a", "the opaque receipt is stored")
        try expect(afterAckA.operations[1].sync == .pending, "selective acknowledgement leaves the other operation pending")
        try expect(afterAckA.operations[1].remoteReceipt == nil, "the pending operation has no receipt")

        let replayAck = try store.acknowledge(
            storeId: "store-a",
            operationId: "op-a",
            remoteReceipt: "opaque-receipt-a",
            timestamp: 30
        )
        try expect(replayAck == ackA, "repeating the same acknowledgement is idempotent")
        try expectThrows("the same operation cannot receive a different receipt") {
            _ = try store.acknowledge(
                storeId: "store-a",
                operationId: "op-a",
                remoteReceipt: "other-receipt",
                timestamp: 31
            )
        }
        try expectThrows("an acknowledgement for another store is rejected") {
            _ = try store.acknowledge(
                storeId: "store-b",
                operationId: "op-b",
                remoteReceipt: "opaque-receipt-b",
                timestamp: 32
            )
        }
        try expectThrows("an acknowledgement for an unknown operation is rejected") {
            _ = try store.acknowledge(
                storeId: "store-a",
                operationId: "missing-op",
                remoteReceipt: "opaque-receipt-missing",
                timestamp: 33
            )
        }
        try expect(try store.state().operations[1].sync == .pending, "rejected acknowledgements do not change pending work")

        _ = try store.acknowledge(
            storeId: "store-a",
            operationId: "op-b",
            remoteReceipt: "opaque-receipt-b",
            timestamp: 34
        )
        let restarted = try LocalStore(
            envelopeURL: envelope,
            legacyStoreURL: legacy,
            newStoreId: "unused"
        )
        let final = try restarted.state()
        try expect(final.operations.map(\.sync) == [.acked, .acked], "both acknowledgements survive restart")
        try expect(final.operations.map(\.operationId) == ["op-a", "op-b"], "acknowledgements stay tied to operation ids")
    }
}

func testConflictsSurviveRestartAndReplay() throws {
    try withPaths { envelope, legacy in
        let original = item("apple-item-1", title: "Call mom")
        let initialStore = JSONValue.object(["items": .array([original]), "notes": .array([])])
        try JSONEncoder().encode(initialStore).write(to: legacy)
        let store = try LocalStore(
            envelopeURL: envelope,
            legacyStoreURL: legacy,
            newStoreId: "store-a"
        )
        let winner = RecordChange(
            kind: .item,
            id: "apple-item-1",
            before: original,
            after: changing(original, ["title": .string("Winner")])
        )
        let proposed = RecordChange(
            kind: .item,
            id: "apple-item-1",
            before: original,
            after: changing(original, ["title": .string("Proposed")])
        )
        _ = try store.commit(storeId: "store-a", operationId: "op-winner", timestamp: 10, changes: [winner])
        let outcome = try store.commit(storeId: "store-a", operationId: "op-loser", timestamp: 11, changes: [proposed])
        guard case let .conflict(conflict) = outcome else {
            throw LocalStoreTestFailure(description: "overlap should produce a durable conflict")
        }

        let restarted = try LocalStore(
            envelopeURL: envelope,
            legacyStoreURL: legacy,
            newStoreId: "unused"
        )
        let conflicts = try restarted.conflicts()
        try expect(conflicts == [conflict], "the conflict is readable after restart")
        try expect(conflicts[0].changes == [proposed], "the proposed value is preserved")
        try expect(conflicts[0].current[0].record == winner.after, "the winning value is preserved")
        try expect(record((try restarted.state()).store, id: "apple-item-1") == winner.after, "conflict does not overwrite canonical data")

        let replay = try restarted.commit(storeId: "store-a", operationId: "op-loser", timestamp: 99, changes: [proposed])
        guard case let .conflict(replayed) = replay else {
            throw LocalStoreTestFailure(description: "replaying a conflicted operation returns the same conflict")
        }
        try expect(replayed == conflict, "conflict replay is stable")
        try expect(try restarted.conflicts().count == 1, "conflict replay does not duplicate the conflict")
        let mismatched = [RecordChange(
            kind: .item,
            id: "apple-item-1",
            before: original,
            after: changing(original, ["title": .string("Third value")])
        )]
        try expectThrows("a conflicted operation id cannot be reused for another payload") {
            _ = try restarted.commit(storeId: "store-a", operationId: "op-loser", timestamp: 100, changes: mismatched)
        }
    }
}

func testMalformedKnownFieldsAreRejectedWithoutWrites() throws {
    let first = item("apple-item-1", title: "Call mom")
    let validNote = JSONValue.object([
        "id": .string("apple-note-1"),
        "title": .string("List"),
        "body": .string("Milk"),
        "updatedAt": .int(100),
    ])
    let cases: [(String, JSONValue)] = [
        ("item title number", .object(["items": .array([changing(first, ["title": .int(4)])]), "notes": .array([])])),
        ("item due string", .object(["items": .array([changing(first, ["due": .string("tomorrow")])]), "notes": .array([])])),
        ("item repeat enum", .object(["items": .array([changing(first, ["repeat": .string("yearly")])]), "notes": .array([])])),
        ("item doneAt bool", .object(["items": .array([changing(first, ["doneAt": .bool(true)])]), "notes": .array([])])),
        ("item createdAt null", .object(["items": .array([changing(first, ["createdAt": .null])]), "notes": .array([])])),
        ("item noteId number", .object(["items": .array([changing(first, ["noteId": .int(7)])]), "notes": .array([])])),
        ("note title number", .object(["items": .array([]), "notes": .array([changing(validNote, ["title": .int(7)])])])),
        ("note missing body", .object([
            "items": .array([]),
            "notes": .array([.object([
                "id": .string("apple-note-1"),
                "title": .string("List"),
                "updatedAt": .int(100),
            ])]),
        ])),
        ("note updatedAt string", .object(["items": .array([]), "notes": .array([changing(validNote, ["updatedAt": .string("now")])])])),
    ]

    for (name, invalidStore) in cases {
        try withPaths { envelope, legacy in
            let data = try JSONEncoder().encode(invalidStore)
            try data.write(to: legacy)
            try expectThrows(name) {
                _ = try LocalStore(
                    envelopeURL: envelope,
                    legacyStoreURL: legacy,
                    newStoreId: "store-a"
                )
            }
            try expect(try Data(contentsOf: legacy) == data, "\(name) leaves the legacy file untouched")
            try expect(!FileManager.default.fileExists(atPath: envelope.path), "\(name) creates no envelope")
        }
    }
}

func testBoundaryRejectsUnknownEnvelopeFieldsAndMalformedLegacyRecords() throws {
    try withPaths { envelope, legacy in
        let initialStore = JSONValue.object([
            "items": .array([item("apple-item-1", title: "Call mom")]),
            "notes": .array([]),
        ])
        try JSONEncoder().encode(initialStore).write(to: legacy)
        let store = try LocalStore(
            envelopeURL: envelope,
            legacyStoreURL: legacy,
            newStoreId: "store-a"
        )
        let decoded = try JSONDecoder().decode(JSONValue.self, from: Data(contentsOf: envelope))
        guard case let .object(existing) = decoded else {
            throw LocalStoreTestFailure(description: "envelope should be an object")
        }
        var root = existing
        root["unknownField"] = .string("must not be dropped")
        try JSONEncoder().encode(JSONValue.object(root)).write(to: envelope)
        let altered = try Data(contentsOf: envelope)
        try expectThrows("unknown envelope fields are rejected") {
            _ = try store.state()
        }
        try expect(try Data(contentsOf: envelope) == altered, "invalid envelope is not silently rewritten")
    }

    try withPaths { envelope, legacy in
        let malformed = Data(#"{"items":[{"title":"missing id"}],"notes":[]}"#.utf8)
        try malformed.write(to: legacy)
        try expectThrows("malformed legacy records block migration") {
            _ = try LocalStore(
                envelopeURL: envelope,
                legacyStoreURL: legacy,
                newStoreId: "store-a"
            )
        }
        try expect(try Data(contentsOf: legacy) == malformed, "malformed legacy file is untouched")
        try expect(!FileManager.default.fileExists(atPath: envelope.path), "malformed migration creates no envelope")
    }
}

@main
struct LocalStoreTests {
    static func main() throws {
        try testLegacyMigrationPreservesStoreAndOriginal()
        try testCorruptEnvelopeBlocksMigrationFallback()
        try testWriteFailureKeepsOldAuthoritativeData()
        try testCommittedBeforeReplyFailureReplaysSameOperation()
        try testBothWriterOrdersPreserveFirstChangeAndConflict()
        try testUnrelatedRecordChangesBothCommit()
        try testMultiRecordMutationIsAllOrNone()
        try testStaleStoreGenerationCannotCommitOrReplay()
        try testRecordVersionRejectsValueOnlyABA()
        try testRevisionAndRecordVersionOverflowAreRejected()
        try testReplayAfterRestartAndPayloadMismatch()
        try testAcknowledgementSelectsExactStoreAndOperation()
        try testConflictsSurviveRestartAndReplay()
        try testMalformedKnownFieldsAreRejectedWithoutWrites()
        try testBoundaryRejectsUnknownEnvelopeFieldsAndMalformedLegacyRecords()
        print("local store tests passed")
    }
}
