import Foundation

struct LocalEnvelope: Equatable {
    var storeId: String
    var revision: Int
    var store: JSONValue
    var recordVersions: [RecordKey: Int]
    var operations: [CommittedOperation]
    var conflicts: [StoredConflict]
}

enum LocalEnvelopeCodec {
    private static let format = 1
    private static let envelopeKeys: Set<String> = [
        "format", "storeId", "revision", "store", "recordVersions", "operations", "conflicts",
    ]
    private static let operationKeys: Set<String> = [
        "operationId", "committedRevision", "timestamp", "changes", "sync",
    ]
    private static let ackKeys: Set<String> = ["remoteReceipt", "acknowledgedAt"]
    private static let conflictKeys: Set<String> = ["operationId", "timestamp", "changes", "current"]

    static func emptyStore() -> JSONValue {
        .object(["items": .array([]), "notes": .array([])])
    }

    static func decodeLegacyStore(_ data: Data) throws -> JSONValue {
        let value: JSONValue
        do {
            value = try JSONDecoder().decode(JSONValue.self, from: data)
        } catch {
            throw LocalStoreError.invalidLegacyStore("not valid JSON: \(error)")
        }
        do {
            try validateStore(value)
        } catch {
            throw LocalStoreError.invalidLegacyStore("\(error)")
        }
        return value
    }

    static func decodeEnvelope(_ data: Data) throws -> LocalEnvelope {
        let root: JSONValue
        do {
            root = try JSONDecoder().decode(JSONValue.self, from: data)
        } catch {
            throw LocalStoreError.invalidEnvelope("not valid JSON: \(error)")
        }
        guard let object = root.objectValue else {
            throw LocalStoreError.invalidEnvelope("root must be an object")
        }
        guard Set(object.keys) == envelopeKeys else {
            throw LocalStoreError.invalidEnvelope("root fields do not match format 1")
        }
        guard let format = object["format"]?.intValue, format == Self.format else {
            throw LocalStoreError.invalidEnvelope("unsupported format")
        }
        guard let storeId = object["storeId"]?.stringValue, !storeId.isEmpty else {
            throw LocalStoreError.invalidEnvelope("storeId must be a non-empty string")
        }
        guard let revision = object["revision"]?.intValue, revision >= 0 else {
            throw LocalStoreError.invalidEnvelope("revision must be a non-negative integer")
        }
        guard let store = object["store"], let versionValues = object["recordVersions"]?.arrayValue,
              let operationValues = object["operations"]?.arrayValue,
              let conflictValues = object["conflicts"]?.arrayValue
        else {
            throw LocalStoreError.invalidEnvelope("missing store, recordVersions, operations or conflicts")
        }
        do {
            try validateStore(store)
        } catch {
            throw LocalStoreError.invalidEnvelope("\(error)")
        }
        var recordVersions: [RecordKey: Int] = [:]
        for value in versionValues {
            guard let entry = value.objectValue, Set(entry.keys) == ["kind", "id", "version"],
                  let kindValue = entry["kind"]?.stringValue,
                  let kind = RecordChange.Kind(rawValue: kindValue),
                  let id = entry["id"]?.stringValue, !id.isEmpty,
                  let version = entry["version"]?.intValue, version >= 0
            else {
                throw LocalStoreError.invalidEnvelope("record version entry is invalid")
            }
            let key = RecordKey(kind: kind, id: id)
            guard recordVersions[key] == nil else {
                throw LocalStoreError.invalidEnvelope("duplicate record version \(id)")
            }
            recordVersions[key] = version
        }

        var operations: [CommittedOperation] = []
        var operationIDs = Set<String>()
        var lastRevision = 0
        for value in operationValues {
            let operation = try decodeOperation(value)
            guard operationIDs.insert(operation.operationId).inserted else {
                throw LocalStoreError.invalidEnvelope("duplicate operation \(operation.operationId)")
            }
            guard operation.committedRevision > lastRevision, operation.committedRevision <= revision else {
                throw LocalStoreError.invalidEnvelope("operation revisions must increase within the store revision")
            }
            lastRevision = operation.committedRevision
            operations.append(operation)
        }

        var conflicts: [StoredConflict] = []
        var conflictIDs = Set<String>()
        for value in conflictValues {
            let conflict = try decodeConflict(value)
            guard conflictIDs.insert(conflict.operationId).inserted,
                  !operationIDs.contains(conflict.operationId)
            else {
                throw LocalStoreError.invalidEnvelope("duplicate conflict operation \(conflict.operationId)")
            }
            conflicts.append(conflict)
        }

        return LocalEnvelope(
            storeId: storeId,
            revision: revision,
            store: store,
            recordVersions: recordVersions,
            operations: operations,
            conflicts: conflicts
        )
    }

    static func encodeEnvelope(_ envelope: LocalEnvelope) throws -> Data {
        let sortedVersions = envelope.recordVersions.sorted { left, right in
            if left.key.kind != right.key.kind { return left.key.kind.rawValue < right.key.kind.rawValue }
            return left.key.id < right.key.id
        }
        let versionValues = sortedVersions.map { entry in
            JSONValue.object([
                "kind": .string(entry.key.kind.rawValue),
                "id": .string(entry.key.id),
                "version": .int(Int64(entry.value)),
            ])
        }
        let root = JSONValue.object([
            "format": .int(Int64(Self.format)),
            "storeId": .string(envelope.storeId),
            "revision": .int(Int64(envelope.revision)),
            "store": envelope.store,
            "recordVersions": .array(versionValues),
            "operations": .array(envelope.operations.map(encodeOperation)),
            "conflicts": .array(envelope.conflicts.map(encodeConflict)),
        ])
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
        do {
            return try encoder.encode(root)
        } catch {
            throw LocalStoreError.io("cannot encode envelope: \(error)")
        }
    }

    private static func decodeOperation(_ value: JSONValue) throws -> CommittedOperation {
        guard let object = value.objectValue else {
            throw LocalStoreError.invalidEnvelope("operation must be an object")
        }
        guard let operationId = object["operationId"]?.stringValue, !operationId.isEmpty,
              let revision = object["committedRevision"]?.intValue, revision > 0,
              let timestamp = object["timestamp"]?.intValue,
              let changeValues = object["changes"]?.arrayValue,
              let syncValue = object["sync"]?.stringValue,
              let sync = CommittedOperation.Sync(rawValue: syncValue)
        else {
            throw LocalStoreError.invalidEnvelope("operation shape is invalid")
        }
        let keys = Set(object.keys)
        let remoteReceipt = object["remoteReceipt"]?.stringValue
        let acknowledgedAt = object["acknowledgedAt"]?.intValue
        switch sync {
        case .pending:
            guard keys == operationKeys, object["remoteReceipt"] == nil, object["acknowledgedAt"] == nil else {
                throw LocalStoreError.invalidEnvelope("pending operation has fields for an acknowledgement")
            }
        case .acked:
            guard keys == operationKeys.union(ackKeys),
                  let remoteReceipt, !remoteReceipt.isEmpty,
                  acknowledgedAt != nil
            else {
                throw LocalStoreError.invalidEnvelope("acked operation is missing its acknowledgement")
            }
        }
        let changes = try decodeChanges(changeValues)
        return CommittedOperation(
            operationId: operationId,
            committedRevision: revision,
            timestamp: timestamp,
            changes: changes,
            sync: sync,
            remoteReceipt: remoteReceipt,
            acknowledgedAt: acknowledgedAt
        )
    }

    private static func encodeOperation(_ operation: CommittedOperation) -> JSONValue {
        var object: [String: JSONValue] = [
            "operationId": .string(operation.operationId),
            "committedRevision": .int(Int64(operation.committedRevision)),
            "timestamp": .int(Int64(operation.timestamp)),
            "changes": .array(operation.changes.map(encodeChange)),
            "sync": .string(operation.sync.rawValue),
        ]
        if let remoteReceipt = operation.remoteReceipt {
            object["remoteReceipt"] = .string(remoteReceipt)
        }
        if let acknowledgedAt = operation.acknowledgedAt {
            object["acknowledgedAt"] = .int(Int64(acknowledgedAt))
        }
        return .object(object)
    }

    private static func decodeConflict(_ value: JSONValue) throws -> StoredConflict {
        guard let object = value.objectValue, Set(object.keys) == conflictKeys,
              let operationId = object["operationId"]?.stringValue, !operationId.isEmpty,
              let timestamp = object["timestamp"]?.intValue,
              let changeValues = object["changes"]?.arrayValue,
              let currentValues = object["current"]?.arrayValue
        else {
            throw LocalStoreError.invalidEnvelope("conflict shape is invalid")
        }
        let changes = try decodeChanges(changeValues)
        var current: [ConflictRecord] = []
        for value in currentValues {
            guard let entry = value.objectValue, Set(entry.keys) == ["kind", "id", "record", "version"],
                  let kindValue = entry["kind"]?.stringValue,
                  let kind = RecordChange.Kind(rawValue: kindValue),
                  let id = entry["id"]?.stringValue, !id.isEmpty,
                  let record = entry["record"],
                  let version = entry["version"]?.intValue, version >= 0
            else {
                throw LocalStoreError.invalidEnvelope("conflict current record is invalid")
            }
            if record != .null {
                do {
                    try validateRecord(record, kind: kind, id: id, field: "conflict current")
                } catch {
                    throw LocalStoreError.invalidEnvelope("\(error)")
                }
            }
            current.append(ConflictRecord(
                kind: kind,
                id: id,
                record: record == .null ? nil : record,
                version: version
            ))
        }
        let targets = Set(changes.map { "\($0.kind.rawValue):\($0.id)" })
        let currentTargets = Set(current.map { "\($0.kind.rawValue):\($0.id)" })
        guard targets == currentTargets, current.count == changes.count else {
            throw LocalStoreError.invalidEnvelope("conflict current records do not match proposed changes")
        }
        return StoredConflict(
            operationId: operationId,
            timestamp: timestamp,
            changes: changes,
            current: current
        )
    }

    private static func encodeConflict(_ conflict: StoredConflict) -> JSONValue {
        .object([
            "operationId": .string(conflict.operationId),
            "timestamp": .int(Int64(conflict.timestamp)),
            "changes": .array(conflict.changes.map(encodeChange)),
            "current": .array(conflict.current.map { entry in
                .object([
                    "kind": .string(entry.kind.rawValue),
                    "id": .string(entry.id),
                    "record": entry.record ?? .null,
                    "version": .int(Int64(entry.version)),
                ])
            }),
        ])
    }

    private static func decodeChanges(_ values: [JSONValue]) throws -> [RecordChange] {
        var changes: [RecordChange] = []
        for value in values {
            guard let object = value.objectValue,
                  Set(object.keys) == ["kind", "id", "before", "after", "expectedVersion", "placement"],
                  let kindValue = object["kind"]?.stringValue,
                  let kind = RecordChange.Kind(rawValue: kindValue),
                  let id = object["id"]?.stringValue,
                  let before = object["before"],
                  let after = object["after"],
                  let expectedVersion = object["expectedVersion"]?.intValue,
                  let placementValue = object["placement"]?.stringValue,
                  let placement = RecordChange.Placement(rawValue: placementValue)
            else {
                throw LocalStoreError.invalidEnvelope("change shape is invalid")
            }
            changes.append(RecordChange(
                kind: kind,
                id: id,
                before: before == .null ? nil : before,
                after: after == .null ? nil : after,
                expectedVersion: expectedVersion,
                placement: placement
            ))
        }
        do {
            try validateChanges(changes)
        } catch {
            throw LocalStoreError.invalidEnvelope("\(error)")
        }
        return changes
    }

    private static func encodeChange(_ change: RecordChange) -> JSONValue {
        .object([
            "kind": .string(change.kind.rawValue),
            "id": .string(change.id),
            "before": change.before ?? .null,
            "after": change.after ?? .null,
            "expectedVersion": .int(Int64(change.expectedVersion)),
            "placement": .string(change.placement.rawValue),
        ])
    }

    static func validateChanges(_ changes: [RecordChange]) throws {
        guard !changes.isEmpty else {
            throw LocalStoreError.invalidMutation("at least one record change is required")
        }
        var targets = Set<String>()
        for change in changes {
            guard !change.id.isEmpty else {
                throw LocalStoreError.invalidMutation("record id must not be empty")
            }
            guard change.expectedVersion >= 0 else {
                throw LocalStoreError.invalidMutation("expectedVersion must not be negative")
            }
            guard targets.insert("\(change.kind.rawValue):\(change.id)").inserted else {
                throw LocalStoreError.invalidMutation("record \(change.id) appears more than once")
            }
            guard change.before != nil || change.after != nil else {
                throw LocalStoreError.invalidMutation("change for \(change.id) has no before or after")
            }
            guard change.before != change.after else {
                throw LocalStoreError.invalidMutation("change for \(change.id) is a no-op")
            }
            if let before = change.before {
                try validateRecord(before, kind: change.kind, id: change.id, field: "before")
            }
            if let after = change.after {
                try validateRecord(after, kind: change.kind, id: change.id, field: "after")
            }
        }
    }

    private static func validateStore(_ value: JSONValue) throws {
        guard let root = value.objectValue else {
            throw LocalStoreError.invalidLegacyStore("store must be an object")
        }
        for kind in [RecordChange.Kind.item, .note] {
            guard let values = root[kind.storeKey]?.arrayValue else {
                throw LocalStoreError.invalidLegacyStore("store.\(kind.storeKey) must be an array")
            }
            var ids = Set<String>()
            for record in values {
                guard let object = record.objectValue,
                      let id = object["id"]?.stringValue, !id.isEmpty
                else {
                    throw LocalStoreError.invalidLegacyStore("store.\(kind.storeKey) contains a record without a string id")
                }
                if let problem = recordShapeProblem(record, kind: kind, expectedID: id) {
                    throw LocalStoreError.invalidLegacyStore("store.\(kind.storeKey) record \(id): \(problem)")
                }
                guard ids.insert(id).inserted else {
                    throw LocalStoreError.invalidLegacyStore("duplicate id \(id) in store.\(kind.storeKey)")
                }
            }
        }
    }

    private static func validateRecord(
        _ value: JSONValue,
        kind: RecordChange.Kind,
        id: String,
        field: String
    ) throws {
        guard let object = value.objectValue, object["id"]?.stringValue == id else {
            throw LocalStoreError.invalidMutation("\(field) for \(kind.rawValue) \(id) must be an object with the same id")
        }
        if let problem = recordShapeProblem(value, kind: kind, expectedID: id) {
            throw LocalStoreError.invalidMutation("\(field) for \(kind.rawValue) \(id): \(problem)")
        }
    }

    private static func recordShapeProblem(
        _ value: JSONValue,
        kind: RecordChange.Kind,
        expectedID: String
    ) -> String? {
        guard let object = value.objectValue else { return "must be an object" }
        guard object["id"]?.stringValue == expectedID else { return "id must match" }
        switch kind {
        case .item:
            guard object["title"]?.stringValue != nil else { return "title must be a string" }
            guard isNullOrFiniteNumber(object["due"]) else { return "due must be null or a finite number" }
            guard isNullOrRepeat(object["repeat"]) else { return "repeat must be null, daily, weekly or monthly" }
            guard isNullOrFiniteNumber(object["doneAt"]) else { return "doneAt must be null or a finite number" }
            guard isFiniteNumber(object["createdAt"]) else { return "createdAt must be a finite number" }
            guard isNullOrString(object["noteId"]) else { return "noteId must be null or a string" }
        case .note:
            guard object["title"]?.stringValue != nil else { return "title must be a string" }
            guard object["body"]?.stringValue != nil else { return "body must be a string" }
            guard isFiniteNumber(object["updatedAt"]) else { return "updatedAt must be a finite number" }
        }
        return nil
    }

    private static func isFiniteNumber(_ value: JSONValue?) -> Bool {
        switch value {
        case .some(.int), .some(.uint):
            return true
        case let .some(.double(number)):
            return number.isFinite
        default:
            return false
        }
    }

    private static func isNullOrFiniteNumber(_ value: JSONValue?) -> Bool {
        guard let value else { return false }
        if value == .null { return true }
        return isFiniteNumber(value)
    }

    private static func isNullOrString(_ value: JSONValue?) -> Bool {
        guard let value else { return false }
        if value == .null { return true }
        return value.stringValue != nil
    }

    private static func isNullOrRepeat(_ value: JSONValue?) -> Bool {
        guard let value else { return false }
        if value == .null { return true }
        guard let repeatValue = value.stringValue else { return false }
        return ["daily", "weekly", "monthly"].contains(repeatValue)
    }

    static func findRecord(
        in store: JSONValue,
        kind: RecordChange.Kind,
        id: String
    ) -> JSONValue? {
        guard let records = store.objectValue?[kind.storeKey]?.arrayValue else { return nil }
        return records.first { $0.objectValue?["id"]?.stringValue == id }
    }

    static func apply(_ changes: [RecordChange], to store: JSONValue) throws -> JSONValue {
        guard var root = store.objectValue else {
            throw LocalStoreError.invalidLegacyStore("store must be an object")
        }
        for change in changes {
            guard var records = root[change.kind.storeKey]?.arrayValue else {
                throw LocalStoreError.invalidMutation("missing \(change.kind.storeKey) array")
            }
            let existingIndex = records.firstIndex { $0.objectValue?["id"]?.stringValue == change.id }
            if let existingIndex {
                guard let before = change.before, records[existingIndex] == before else {
                    throw LocalStoreError.invalidMutation("record \(change.id) changed before commit")
                }
                if let after = change.after {
                    records[existingIndex] = after
                } else {
                    records.remove(at: existingIndex)
                }
            } else {
                guard let after = change.after, change.before == nil else {
                    throw LocalStoreError.invalidMutation("record \(change.id) disappeared before commit")
                }
                if change.placement == .front {
                    records.insert(after, at: 0)
                } else {
                    records.append(after)
                }
            }
            root[change.kind.storeKey] = .array(records)
        }
        return .object(root)
    }
}
