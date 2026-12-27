import Foundation

final class LocalStore {
    typealias ReplaceEnvelope = (URL, Data) throws -> Void

    private let envelopeURL: URL
    private let legacyStoreURL: URL
    private let replaceEnvelope: ReplaceEnvelope
    private let lock = NSLock()

    init(
        envelopeURL: URL,
        legacyStoreURL: URL,
        newStoreId: String,
        replaceEnvelope: @escaping ReplaceEnvelope = LocalEnvelopeFile.replaceAtomically
    ) throws {
        self.envelopeURL = envelopeURL
        self.legacyStoreURL = legacyStoreURL
        self.replaceEnvelope = replaceEnvelope
        if FileManager.default.fileExists(atPath: envelopeURL.path) {
            _ = try loadEnvelope()
            return
        }
        guard !newStoreId.isEmpty else {
            throw LocalStoreError.invalidEnvelope("newStoreId must not be empty")
        }
        let store: JSONValue
        if FileManager.default.fileExists(atPath: legacyStoreURL.path) {
            let data: Data
            do {
                data = try Data(contentsOf: legacyStoreURL)
            } catch {
                throw LocalStoreError.io("cannot read legacy store: \(error)")
            }
            store = try LocalEnvelopeCodec.decodeLegacyStore(data)
        } else {
            store = LocalEnvelopeCodec.emptyStore()
        }
        let envelope = LocalEnvelope(
            storeId: newStoreId,
            revision: 0,
            store: store,
            recordVersions: [:],
            operations: [],
            conflicts: []
        )
        try writeEnvelope(envelope)
    }

    func state() throws -> LocalState {
        lock.lock()
        defer { lock.unlock() }
        let envelope = try loadEnvelope()
        return LocalState(
            storeId: envelope.storeId,
            revision: envelope.revision,
            store: envelope.store,
            recordVersions: envelope.recordVersions,
            operations: envelope.operations,
            conflicts: envelope.conflicts
        )
    }

    func conflicts() throws -> [StoredConflict] {
        try state().conflicts
    }

    func commit(
        storeId: String,
        operationId: String,
        timestamp: Int,
        changes: [RecordChange]
    ) throws -> CommitOutcome {
        lock.lock()
        defer { lock.unlock() }
        guard !operationId.isEmpty else {
            throw LocalStoreError.invalidMutation("operationId must not be empty")
        }
        let normalizedChanges = changes.map { $0.normalizedNumbers() }
        let envelope = try loadEnvelope()
        guard storeId == envelope.storeId else {
            throw LocalStoreError.storeMismatch(expected: envelope.storeId, received: storeId)
        }
        if let existing = envelope.operations.first(where: { $0.operationId == operationId }) {
            guard existing.changes == normalizedChanges else {
                throw LocalStoreError.operationPayloadMismatch(operationId)
            }
            return .committed(CommitReceipt(
                storeId: envelope.storeId,
                operationId: existing.operationId,
                revision: existing.committedRevision,
                timestamp: existing.timestamp
            ))
        }
        if let existing = envelope.conflicts.first(where: { $0.operationId == operationId }) {
            guard existing.changes == normalizedChanges else {
                throw LocalStoreError.operationPayloadMismatch(operationId)
            }
            return .conflict(existing)
        }
        try LocalEnvelopeCodec.validateChanges(normalizedChanges)

        let current = normalizedChanges.map { change in
            let key = RecordKey(kind: change.kind, id: change.id)
            return ConflictRecord(
                kind: change.kind,
                id: change.id,
                record: LocalEnvelopeCodec.findRecord(in: envelope.store, kind: change.kind, id: change.id),
                version: envelope.recordVersions[key] ?? 0
            )
        }
        let overlaps = zip(normalizedChanges, current).contains { change, currentRecord in
            change.before != currentRecord.record || change.expectedVersion != currentRecord.version
        }
        if overlaps {
            let conflict = StoredConflict(
                operationId: operationId,
                timestamp: timestamp,
                changes: normalizedChanges,
                current: current
            )
            var next = envelope
            next.conflicts.append(conflict)
            try writeEnvelope(next)
            return .conflict(conflict)
        }

        let store = try LocalEnvelopeCodec.apply(normalizedChanges, to: envelope.store)
        guard envelope.revision < Int.max else {
            throw LocalStoreError.revisionOverflow(current: envelope.revision)
        }
        var recordVersions = envelope.recordVersions
        for (change, currentRecord) in zip(normalizedChanges, current) {
            guard currentRecord.version < Int.max else {
                throw LocalStoreError.recordVersionOverflow(
                    kind: change.kind,
                    id: change.id,
                    current: currentRecord.version
                )
            }
            recordVersions[RecordKey(kind: change.kind, id: change.id)] = currentRecord.version + 1
        }
        let revision = envelope.revision + 1
        let operation = CommittedOperation(
            operationId: operationId,
            committedRevision: revision,
            timestamp: timestamp,
            changes: normalizedChanges,
            sync: .pending,
            remoteReceipt: nil,
            acknowledgedAt: nil
        )
        var next = envelope
        next.revision = revision
        next.store = store
        next.recordVersions = recordVersions
        next.operations.append(operation)
        try writeEnvelope(next)
        return .committed(CommitReceipt(
            storeId: envelope.storeId,
            operationId: operationId,
            revision: revision,
            timestamp: timestamp
        ))
    }

    func acknowledge(
        storeId: String,
        operationId: String,
        remoteReceipt: String,
        timestamp: Int
    ) throws -> AcknowledgementReceipt {
        lock.lock()
        defer { lock.unlock() }
        let envelope = try loadEnvelope()
        guard storeId == envelope.storeId else {
            throw LocalStoreError.storeMismatch(expected: envelope.storeId, received: storeId)
        }
        guard !remoteReceipt.isEmpty else {
            throw LocalStoreError.invalidAcknowledgement("remoteReceipt must not be empty")
        }
        guard let index = envelope.operations.firstIndex(where: { $0.operationId == operationId }) else {
            throw LocalStoreError.operationNotFound(operationId)
        }
        let operation = envelope.operations[index]
        if operation.sync == .acked {
            guard operation.remoteReceipt == remoteReceipt else {
                throw LocalStoreError.acknowledgementMismatch(operationId)
            }
            return AcknowledgementReceipt(
                storeId: envelope.storeId,
                operationId: operation.operationId,
                remoteReceipt: remoteReceipt,
                acknowledgedAt: operation.acknowledgedAt ?? timestamp
            )
        }
        let acknowledged = CommittedOperation(
            operationId: operation.operationId,
            committedRevision: operation.committedRevision,
            timestamp: operation.timestamp,
            changes: operation.changes,
            sync: .acked,
            remoteReceipt: remoteReceipt,
            acknowledgedAt: timestamp
        )
        var next = envelope
        next.operations[index] = acknowledged
        try writeEnvelope(next)
        return AcknowledgementReceipt(
            storeId: envelope.storeId,
            operationId: operationId,
            remoteReceipt: remoteReceipt,
            acknowledgedAt: timestamp
        )
    }

    private func loadEnvelope() throws -> LocalEnvelope {
        let data: Data
        do {
            data = try Data(contentsOf: envelopeURL)
        } catch {
            throw LocalStoreError.io("cannot read local store envelope: \(error)")
        }
        return try LocalEnvelopeCodec.decodeEnvelope(data)
    }

    private func writeEnvelope(_ envelope: LocalEnvelope) throws {
        let data = try LocalEnvelopeCodec.encodeEnvelope(envelope)
        do {
            try replaceEnvelope(envelopeURL, data)
        } catch let error as LocalStoreError {
            throw error
        } catch {
            throw LocalStoreError.io("\(error)")
        }
        let persisted: Data
        do {
            persisted = try Data(contentsOf: envelopeURL)
        } catch {
            throw LocalStoreError.writeUnverified("cannot read back envelope: \(error)")
        }
        guard persisted == data else {
            throw LocalStoreError.writeUnverified("envelope contents changed during write")
        }
        do {
            _ = try LocalEnvelopeCodec.decodeEnvelope(persisted)
        } catch {
            throw LocalStoreError.writeUnverified("persisted envelope failed validation: \(error)")
        }
    }
}
