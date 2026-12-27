import Foundation

enum JSONValue: Equatable, Codable {
    case null
    case bool(Bool)
    case int(Int64)
    case uint(UInt64)
    case double(Double)
    case string(String)
    case array([JSONValue])
    case object([String: JSONValue])

    init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        if container.decodeNil() {
            self = .null
            return
        }
        if let value = try? container.decode(Bool.self) {
            self = .bool(value)
            return
        }
        if let value = try? container.decode(Int64.self) {
            self = .int(value)
            return
        }
        if let value = try? container.decode(UInt64.self) {
            self = .uint(value)
            return
        }
        if let value = try? container.decode(Double.self), value.isFinite {
            self = JSONValue.normalizedNumber(value)
            return
        }
        if let value = try? container.decode(String.self) {
            self = .string(value)
            return
        }
        if let value = try? container.decode([JSONValue].self) {
            self = .array(value)
            return
        }
        if let value = try? container.decode([String: JSONValue].self) {
            self = .object(value)
            return
        }
        throw DecodingError.dataCorruptedError(in: container, debugDescription: "Unsupported JSON value")
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        switch self {
        case .null:
            try container.encodeNil()
        case let .bool(value):
            try container.encode(value)
        case let .int(value):
            try container.encode(value)
        case let .uint(value):
            try container.encode(value)
        case let .double(value):
            try container.encode(value)
        case let .string(value):
            try container.encode(value)
        case let .array(value):
            try container.encode(value)
        case let .object(value):
            try container.encode(value)
        }
    }

    static func normalizedNumber(_ value: Double) -> JSONValue {
        guard value.isFinite, value.rounded() == value else { return .double(value) }
        if value >= -9_223_372_036_854_775_808.0, value < 9_223_372_036_854_775_808.0 {
            return .int(Int64(value))
        }
        if value >= 0, value < 18_446_744_073_709_551_616.0 {
            return .uint(UInt64(value))
        }
        return .double(value)
    }
}

extension JSONValue {
    var objectValue: [String: JSONValue]? {
        guard case let .object(value) = self else { return nil }
        return value
    }

    var arrayValue: [JSONValue]? {
        guard case let .array(value) = self else { return nil }
        return value
    }

    var stringValue: String? {
        guard case let .string(value) = self else { return nil }
        return value
    }

    var intValue: Int? {
        switch self {
        case let .int(value):
            return Int(exactly: value)
        case let .uint(value):
            return Int(exactly: value)
        default:
            return nil
        }
    }

    func normalizedNumbers() -> JSONValue {
        switch self {
        case .null, .bool(_), .int(_), .string(_):
            return self
        case let .uint(value):
            if let signed = Int64(exactly: value) { return .int(signed) }
            return self
        case let .double(value):
            return JSONValue.normalizedNumber(value)
        case let .array(values):
            return .array(values.map { $0.normalizedNumbers() })
        case let .object(object):
            return .object(object.mapValues { $0.normalizedNumbers() })
        }
    }
}

extension RecordChange {
    func normalizedNumbers() -> RecordChange {
        RecordChange(
            kind: kind,
            id: id,
            before: before?.normalizedNumbers(),
            after: after?.normalizedNumbers(),
            expectedVersion: expectedVersion,
            placement: placement
        )
    }
}

enum LocalStoreError: Error, Equatable, CustomStringConvertible {
    case invalidLegacyStore(String)
    case invalidEnvelope(String)
    case invalidMutation(String)
    case operationPayloadMismatch(String)
    case operationNotFound(String)
    case storeMismatch(expected: String, received: String)
    case acknowledgementMismatch(String)
    case invalidAcknowledgement(String)
    case revisionOverflow(current: Int)
    case recordVersionOverflow(kind: RecordChange.Kind, id: String, current: Int)
    case io(String)
    case writeUnverified(String)

    var description: String {
        switch self {
        case let .invalidLegacyStore(message): "Invalid legacy store: \(message)"
        case let .invalidEnvelope(message): "Invalid local store envelope: \(message)"
        case let .invalidMutation(message): "Invalid mutation: \(message)"
        case let .operationPayloadMismatch(id): "Operation \(id) was already used with a different payload"
        case let .operationNotFound(id): "Operation \(id) is not committed"
        case let .storeMismatch(expected, received): "Store \(received) does not match \(expected)"
        case let .acknowledgementMismatch(id): "Operation \(id) already has a different acknowledgement"
        case let .invalidAcknowledgement(message): "Invalid acknowledgement: \(message)"
        case let .revisionOverflow(current): "Store revision \(current) cannot be advanced"
        case let .recordVersionOverflow(kind, id, current):
            "Record version \(current) for \(kind.rawValue) \(id) cannot be advanced"
        case let .io(message): "Local store I/O failed: \(message)"
        case let .writeUnverified(message): "Local store write could not be verified: \(message)"
        }
    }
}

struct RecordChange: Equatable {
    enum Kind: String, Equatable, Hashable {
        case item
        case note

        var storeKey: String {
            switch self {
            case .item: "items"
            case .note: "notes"
            }
        }
    }

    enum Placement: String, Equatable {
        case front
        case back
    }

    let kind: Kind
    let id: String
    let before: JSONValue?
    let after: JSONValue?
    let expectedVersion: Int
    let placement: Placement

    init(
        kind: Kind,
        id: String,
        before: JSONValue?,
        after: JSONValue?,
        expectedVersion: Int = 0,
        placement: Placement = .back
    ) {
        self.kind = kind
        self.id = id
        self.before = before
        self.after = after
        self.expectedVersion = expectedVersion
        self.placement = placement
    }
}

struct RecordKey: Hashable {
    let kind: RecordChange.Kind
    let id: String
}

struct CommittedOperation: Equatable {
    enum Sync: String, Equatable {
        case pending
        case acked
    }

    let operationId: String
    let committedRevision: Int
    let timestamp: Int
    let changes: [RecordChange]
    let sync: Sync
    let remoteReceipt: String?
    let acknowledgedAt: Int?
}

struct ConflictRecord: Equatable {
    let kind: RecordChange.Kind
    let id: String
    let record: JSONValue?
    let version: Int
}

struct StoredConflict: Equatable {
    let operationId: String
    let timestamp: Int
    let changes: [RecordChange]
    let current: [ConflictRecord]
}

struct CommitReceipt: Equatable {
    let storeId: String
    let operationId: String
    let revision: Int
    let timestamp: Int
}

enum CommitOutcome: Equatable {
    case committed(CommitReceipt)
    case conflict(StoredConflict)
}

struct AcknowledgementReceipt: Equatable {
    let storeId: String
    let operationId: String
    let remoteReceipt: String
    let acknowledgedAt: Int
}

struct LocalState: Equatable {
    let storeId: String
    let revision: Int
    let store: JSONValue
    let recordVersions: [RecordKey: Int]
    let operations: [CommittedOperation]
    let conflicts: [StoredConflict]
}
