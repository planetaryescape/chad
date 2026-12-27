import Combine
import AVFAudio
import Foundation

@MainActor
final class VoiceCapture: ObservableObject {
    private enum Work: String { case setup, transcription }
    private enum Outcome: String { case succeeded, failed, cancelled }
    static let shared = VoiceCapture()

    @Published private(set) var draft: VoiceDraft?
    @Published private(set) var busy = false
    @Published private(set) var prepared = false
    @Published private(set) var progress = 0.0
    @Published private(set) var downloading = false
    @Published private(set) var status = ""
    @Published private(set) var error = ""

    private let store = VoiceDraftStore(
        url: URL.applicationSupportDirectory.appending(path: "VoiceDrafts/voice-draft.json"),
        directory: URL.applicationSupportDirectory.appending(path: "VoiceDrafts", directoryHint: .isDirectory)
    )
    private let transcriber = HexVoiceTranscriber()
    private let recorder = HexAudioRecorder()
    private var job: Task<Void, Never>?
    private var releaseTask: Task<Void, Never>?
    private var generation = VoiceGeneration()
    private var work: (token: Int, kind: Work, started: ContinuousClock.Instant)?
    private var interruptedToken: Int?

    private init() {
        do {
            draft = try store.read()
            if var recovered = draft,
               recovered.submission == .holding || (recovered.phase == .recording && recovered.submission != .released) {
                recovered.interruptHold()
                try store.update(recovered)
                draft = recovered
                status = "Recording was interrupted. Retry transcription or discard the draft."
            }
        } catch {
            self.error = "The voice draft could not be read. It has not been changed."
        }
    }

    var hasAudio: Bool {
        guard let draft, let url = try? store.audioURL(draft) else { return false }
        return FileManager.default.fileExists(atPath: url.path)
    }

    var isRecording: Bool { recorder.isRecording }
    var modelCached: Bool { HexVoiceTranscriber.modelIsCached }
    var needsSetup: Bool { !modelCached || !microphoneReady }
    var memoNeedsSetup: Bool { !microphoneReady }
    var microphoneReady: Bool { AVAudioApplication.shared.recordPermission == .granted }

    func open(_ destination: VoiceDestination, target: VoiceNoteTarget? = nil) {
        guard reconcile(), error.isEmpty, draft == nil else { return }
        do {
            let value = VoiceDraft.make(id: newID(), destination: destination, target: target)
            try store.create(value)
            draft = value
            status = ""
        } catch {
            self.error = "The voice draft could not be created. Nothing was overwritten."
        }
    }

    func prepare() {
        prepare(allowDownload: !modelCached, resumeCapture: false)
    }

    private func prepare(allowDownload: Bool, resumeCapture: Bool, retryDraftID: String? = nil) {
        guard !busy, !isRecording else { return }
        let token = generation.advance()
        busy = true
        error = ""
        beginWork(.setup, token: token)
        downloading = false
        status = allowDownload ? "Downloading the on-device English model. This can take time and storage." : "Preparing the on-device model."
        let cleanup = releaseTask
        job = Task { [self] in
            do {
                await cleanup?.value
                guard generation.accepts(token), !Task.isCancelled else { return }
                try await transcriber.prepare(allowDownload: allowDownload) { [weak self] value in
                    Task { @MainActor in
                        guard let self, self.generation.accepts(token), self.busy,
                              !self.prepared, self.work?.token == token else { return }
                        if value.detail == "Downloading the English speech model" {
                            self.downloading = true
                            self.progress = value.fraction.isFinite ? min(1, max(0, value.fraction * 2)) : 0
                            self.status = "Downloading the English speech model."
                        } else {
                            self.downloading = false
                            self.status = "Preparing the English speech model. This can take several minutes."
                        }
                    }
                }
                guard generation.accepts(token), !Task.isCancelled else { return }
                finishWork(token: token, outcome: .succeeded)
                downloading = false
                prepared = true
                busy = false
                status = "Model ready."
                if let retryDraftID {
                    if draft?.id == retryDraftID { transcribe() }
                } else if resumeCapture || draft?.shouldResumeAutomatically == true {
                    resumeReleased()
                }
            } catch {
                guard generation.accepts(token) else { return }
                finishWork(token: token, outcome: Task.isCancelled || (error as? HexVoiceError) == .cancelled ? .cancelled : .failed)
                downloading = false
                busy = false
                if draft?.submission == .released {
                    fail("The recording is kept for recovery.", preventAutomaticRetry: true)
                }
                self.error = (error as? HexVoiceError)?.errorDescription ?? "The voice model could not be prepared. Try again."
            }
        }
    }

    func requestMicrophoneAccess() {
        guard !busy, !isRecording else { return }
        let token = generation.advance()
        busy = true
        error = ""
        job = Task {
            guard generation.accepts(token), !Task.isCancelled else { return }
            let granted = await withCheckedContinuation { continuation in
                AVAudioApplication.requestRecordPermission { continuation.resume(returning: $0) }
            }
            guard generation.accepts(token) else { return }
            busy = false
            objectWillChange.send()
            if !granted { error = HexVoiceError.microphonePermissionDenied.errorDescription ?? "Microphone access is off." }
        }
    }

    func beginHold(_ destination: VoiceDestination, target: VoiceNoteTarget? = nil) {
        let holdStarted = ContinuousClock.now
        guard !busy, !isRecording else { return }
        let reconcileStarted = ContinuousClock.now
        let eligible = reconcile()
        let reconcileDuration = ContinuousClock.now - reconcileStarted
        guard eligible, !busy, draft == nil else { return }
        guard destination == .memo || modelCached else {
            error = "Set up the English voice model in Voice Settings first."
            return
        }
        guard microphoneReady else {
            error = "Enable microphone access in Voice Settings first."
            return
        }
        error = ""
        let creationStarted = ContinuousClock.now
        do {
            let value = VoiceDraft.make(id: newID(), destination: destination, target: target, automatic: true)
            guard try store.audioIsAbsent(value) else { throw VoiceDraftError.exists }
            try store.create(value)
            draft = value
            status = ""
            Telemetry.distribution("voice.hold.durable_preparation.duration", (reconcileDuration + (ContinuousClock.now - creationStarted)) / .milliseconds(1), unit: .millisecond)
            startRecording(value, holdStarted: holdStarted)
        } catch {
            Telemetry.distribution("voice.hold.durable_preparation.duration", (reconcileDuration + (ContinuousClock.now - creationStarted)) / .milliseconds(1), unit: .millisecond)
            self.error = "The voice draft could not be created. Nothing was overwritten."
        }
    }

    func startMemo() {
        beginHold(.memo)
    }

    func endHold() {
        guard var value = draft, value.submission == .holding, value.phase == .recording else { return }
        guard recorder.isRecording else {
            cancelHold()
            return
        }
        do {
            guard value.releaseHold() else { return }
            try store.update(value)
            draft = value
            busy = true
            status = "Finishing recording."
            recorder.stop()
        } catch {
            recorder.cancel()
            busy = false
            fail("The recording is kept for recovery.")
            self.error = "The release could not be saved. The recording was not submitted."
        }
    }

    func cancelHold() {
        guard draft?.submission == .holding else { return }
        _ = generation.advance()
        job?.cancel()
        recorder.cancel()
        busy = false
        if var value = draft {
            if value.isEmptyAutomaticHold {
                do {
                    if try discardEmptyDraft(value) { return }
                } catch {
                    self.error = "The voice draft needs recovery. Existing data has been kept."
                    return
                }
            }
            value.interruptHold()
            do {
                try store.update(value)
                draft = value
                status = "Recording stopped. The draft is kept."
                _ = try archiveAudio(value)
            } catch {
                self.error = "The draft could not be updated. It has been kept."
            }
        }
    }

    private func discardEmptyDraft(_ value: VoiceDraft) throws -> Bool {
        guard value.isEmptyAutomaticHold || value.isEmptyLegacySetup else { return false }
        guard try store.read() == value else { throw VoiceDraftError.mismatch }
        guard !(try CaptureInbox.pending()).contains(where: { $0.id == value.id }) else {
            throw VoiceDraftError.mismatch
        }
        if !(try store.audioIsAbsent(value)) {
            let source = try store.audioURL(value)
            let attributes = try FileManager.default.attributesOfItem(atPath: source.path)
            guard let size = attributes[.size] as? NSNumber, size.int64Value == 0 else { return false }
        }
        try CaptureInbox.addVoiceDiscardReceipt(value.id)
        try store.clearAfterReceipt(value.id)
        draft = nil
        try store.removeAudio(value.id, type: value.destination == .memo ? "m4a" : "wav")
        try CaptureInbox.consumeVoiceReceipt(value.id)
        status = ""
        error = ""
        return true
    }

    func record() {
        guard (prepared || draft?.submission == .holding), !busy, var value = draft, !hasAudio,
              value.phase == .ready || value.phase == .failed else { return }
        do {
            value.phase = .recording
            try store.update(value)
            draft = value
            startRecording(value)
        } catch {
            self.error = "The voice draft could not be saved. Recording was not started."
        }
    }

    private func startRecording(_ value: VoiceDraft, holdStarted: ContinuousClock.Instant? = nil) {
        let token = generation.advance()
        do {
            let url = try store.audioURL(value)
            interruptedToken = nil
            recorder.onFinished = { [weak self] finished, success in
                Task { @MainActor in self?.finishedRecording(finished, success: success, token: token) }
            }
            recorder.onInterruption = { [weak self] in
                self?.interruptedToken = token
            }
            busy = true
            error = ""
            status = "Starting microphone."
            job = Task {
                do {
                    guard generation.accepts(token), !Task.isCancelled else { return }
                    if value.submission == .holding, !microphoneReady {
                        throw HexVoiceError.microphonePermissionDenied
                    }
                    try await recorder.start(at: url, maxDuration: nil)
                    if let holdStarted {
                        Telemetry.distribution("voice.hold.recorder_start.duration", (ContinuousClock.now - holdStarted) / .milliseconds(1), unit: .millisecond)
                    }
                    guard generation.accepts(token), !Task.isCancelled else {
                        return
                    }
                    try store.protectAudio(value)
                    busy = false
                    status = "Recording."
                    objectWillChange.send()
                } catch {
                    guard generation.accepts(token) else { return }
                    recorder.cancel()
                    busy = false
                    fail((error as? HexVoiceError)?.errorDescription ?? "The microphone could not start. Check permission and try again.")
                }
            }
        } catch {
            self.error = "The voice draft could not be saved. Recording was not started."
        }
    }

    func stop() {
        if draft?.submission == .holding {
            endHold()
            return
        }
        guard recorder.isRecording else { return }
        busy = true
        status = "Finishing recording."
        recorder.stop()
    }

    func retryMemo() {
        guard !busy, !isRecording, let value = draft, value.destination == .memo else { return }
        do {
            guard try archiveAudio(value) else { throw RecordingStoreError.invalid }
            finishMemo(value)
        } catch {
            self.error = "The recording could not be archived. The original is kept for recovery."
        }
    }

    @discardableResult
    private func archiveAudio(_ value: VoiceDraft) throws -> Bool {
        if try store.audioIsAbsent(value) { return false }
        let source = try store.audioURL(value)
        let attributes = try FileManager.default.attributesOfItem(atPath: source.path)
        guard let size = attributes[.size] as? NSNumber else { throw RecordingStoreError.invalid }
        if size.int64Value == 0 { return false }
        let duration: TimeInterval?
        if let audio = try? AVAudioFile(forReading: source),
           audio.length > 0, audio.processingFormat.sampleRate.isFinite,
           audio.processingFormat.sampleRate > 0 {
            duration = Double(audio.length) / audio.processingFormat.sampleRate
        } else {
            duration = nil
        }
        let kind: RecordingKind
        let linkedID: String?
        switch value.destination {
        case .reminder:
            kind = .reminder
            linkedID = value.id
        case .note:
            kind = .note
            linkedID = value.id
        case .appendToNote:
            kind = .append
            linkedID = value.target?.id
        case .memo:
            kind = .memo
            linkedID = nil
        }
        let type = value.destination == .memo ? "m4a" : "wav"
        let createdAt: TimeInterval
        if let stored = value.createdAt {
            createdAt = stored
        } else {
            let attributes = try FileManager.default.attributesOfItem(atPath: source.path)
            createdAt = (attributes[.creationDate] as? Date)?.timeIntervalSince1970
                ?? (attributes[.modificationDate] as? Date)?.timeIntervalSince1970 ?? 0
        }
        let recording = Recording(
            id: value.id, kind: kind, linkedID: linkedID, createdAt: createdAt,
            filename: "recording-\(value.id).\(type)", type: type,
            duration: duration,
            transcript: value.transcript.isEmpty ? nil : value.transcript,
            cloudState: .notConfigured
        )
        try Telemetry.traced("recording.archive") {
            try RecordingLibrary.shared.archive(recording, from: source)
        }
        return true
    }

    private func finishMemo(_ value: VoiceDraft) {
        do {
            try CaptureInbox.addVoiceDiscardReceipt(value.id)
            try store.clearAfterReceipt(value.id)
            draft = nil
            try cleanupArchivedAudio(value.id)
            try CaptureInbox.consumeVoiceReceipt(value.id)
            error = ""
            status = "Saved recording."
        } catch {
            self.error = "Recording cleanup needs attention. The original is kept for recovery."
        }
    }

    private func cleanupArchivedAudio(_ id: String) throws {
        let recording = try RecordingLibrary.shared.recording(id: id)
        for type in ["wav", "m4a"] {
            guard !(try store.audioIsAbsent(id: id, type: type)) else { continue }
            let source = try store.audioURL(id: id, type: type)
            let attributes = try FileManager.default.attributesOfItem(atPath: source.path)
            if let size = attributes[.size] as? NSNumber, size.int64Value == 0 {
                try store.removeAudio(id, type: type)
                continue
            }
            guard let recording, recording.type == type else { throw RecordingStoreError.unverified }
            try RecordingLibrary.shared.verify(recording, source: source)
            try store.removeAudio(id, type: type)
        }
    }

    private func finishedRecording(_ url: URL, success: Bool, token: Int) {
        guard generation.accepts(token), var value = draft, value.phase == .recording,
              let expected = try? store.audioURL(value), expected == url else { return }
        busy = false
        if interruptedToken == token || !success {
            value.interruptHold()
            do {
                try store.update(value)
                draft = value
                status = "Recording interrupted. The draft is kept."
                _ = try archiveAudio(value)
            } catch {
                self.error = "The voice draft could not be updated. It has been kept."
            }
            return
        }
        do {
            guard try archiveAudio(value) else { throw RecordingStoreError.invalid }
        } catch {
            self.error = "The recording could not be archived. The original is kept for recovery."
            return
        }
        if value.destination == .memo {
            finishMemo(value)
            return
        }
        if value.submission != nil {
            do {
                if value.submission == .holding {
                    guard value.releaseHold() else { return }
                    try store.update(value)
                    draft = value
                }
                resumeReleased()
            } catch {
                self.error = "The recording is kept, but release could not be saved."
            }
            return
        }
        fail("Recording is saved. Retry transcription if needed.")
        transcribe()
    }

    private func resumeReleased() {
        guard !busy, let value = draft, value.shouldResumeAutomatically else { return }
        if value.destination == .memo {
            retryMemo()
            return
        }
        if value.phase == .review {
            error = ""
            save()
            return
        }
        guard value.phase == .recording || value.phase == .failed else { return }
        guard hasAudio else {
            error = "The released recording could not be found. The draft is kept."
            return
        }
        if !prepared {
            guard modelCached else {
                error = "Set up the English voice model in Voice Settings to recover this recording."
                return
            }
            prepare(allowDownload: false, resumeCapture: true)
            return
        }
        transcribe()
    }

    func transcribe() {
        guard !busy, let value = draft, hasAudio,
              value.destination != .memo,
              value.phase == .failed || value.phase == .recording else { return }
        guard prepared else {
            guard modelCached else {
                error = "Set up the English voice model in Voice Settings to recover this recording."
                return
            }
            prepare(allowDownload: false, resumeCapture: false, retryDraftID: value.id)
            return
        }
        let token = generation.advance()
        guard let url = try? store.audioURL(value) else {
            error = "The recording could not be found."
            return
        }
        busy = true
        error = ""
        beginWork(.transcription, token: token)
        status = "Transcribing on this device."
        job = Task {
            do {
                let text = try await transcriber.transcribe(url)
                guard generation.accepts(token), !Task.isCancelled, var current = draft,
                      current.id == value.id else { return }
                current.transcript = text
                current.phase = .review
                try store.update(current)
                draft = current
                _ = try archiveAudio(current)
                finishWork(token: token, outcome: .succeeded)
                busy = false
                if current.submission == .released {
                    status = "Saving."
                    save()
                } else {
                    status = "Review the transcript before saving."
                }
            } catch {
                guard generation.accepts(token) else { return }
                finishWork(token: token, outcome: Task.isCancelled || (error as? HexVoiceError) == .cancelled ? .cancelled : .failed)
                busy = false
                let detail = (error as? HexVoiceError)?.errorDescription ?? "Transcription failed."
                fail("\(detail) The recording is kept for retry.", preventAutomaticRetry: true)
            }
        }
    }

    func edit(_ text: String) {
        guard var value = draft, value.phase == .review, !busy else { return }
        value.transcript = text
        draft = value
        do {
            try store.update(value)
            error = ""
        } catch {
            self.error = "The edited transcript could not be saved. Try again before saving."
        }
    }

    func save() {
        guard var value = draft, value.phase == .review, !busy, error.isEmpty,
              !value.transcript.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
        do {
            try store.update(value)
            switch value.destination {
            case .reminder:
                try CaptureInbox.addVoice(.voiceReminder(id: value.id, text: value.transcript))
            case .note:
                try CaptureInbox.addVoice(.voiceNote(id: value.id, title: "", body: value.transcript))
            case .appendToNote:
                guard let target = value.target else {
                    self.error = "The target note is unavailable. The draft is kept."
                    return
                }
                try CaptureInbox.addVoice(.voiceAppend(id: value.id, noteId: target.id, expectedTitle: target.title, expectedBody: target.body, text: value.transcript))
            case .memo:
                self.error = "A memo is saved to Recordings, not as a transcript."
                return
            }
            value.phase = .queued
            draft = value
            guard let current = try store.read(), current.id == value.id else {
                reconcile()
                return
            }
            value = current
            value.phase = .queued
            try store.update(value)
            draft = value
            status = "Saving. The draft stays here until the save is verified."
        } catch {
            self.error = "The save may be pending. The draft is kept for recovery."
        }
    }

    func retrySave() {
        CaptureInbox.retry()
    }

    @discardableResult
    func reconcile() -> Bool {
        do {
            let captures = try CaptureInbox.pending()
            let unresolved = captures.contains { capture in
                if capture.voiceReference != nil { return true }
                if case .voiceConflict = capture { return true }
                return false
            }
            let receipts = captures.compactMap { capture -> (id: String, discarded: Bool)? in
                switch capture {
                case let .voiceReceipt(id): return (id, false)
                case let .voiceDiscardReceipt(id): return (id, true)
                default: return nil
                }
            }
            let value = try store.read()
            if let value {
                draft = value
                if captures.contains(.voiceConflict(id: value.id)) {
                    var conflict = value
                    conflict.phase = .conflict
                    draft = conflict
                    if value.phase != .conflict { try store.update(conflict) }
                    status = value.destination == .reminder
                        ? "The reminder could not be created. Copy the transcript or discard this draft."
                        : "The note changed or was deleted. Copy the transcript or discard this draft."
                    error = ""
                    return false
                }
                if !receipts.contains(where: { $0.id == value.id }) {
                    let pending = captures.contains { capture in
                        guard capture.id == value.id else { return false }
                        switch capture {
                        case .voiceReminder, .voiceNote, .voiceAppend: return true
                        default: return false
                        }
                    }
                    if pending {
                        var queued = value
                        queued.phase = .queued
                        draft = queued
                        if value.phase != .queued { try store.update(queued) }
                        status = "Saving. The draft stays here until the save is verified."
                    } else {
                        var recovered = value
                        if recovered.recoverStoppedRecording(hasError: !error.isEmpty, busy: busy, isRecording: isRecording) {
                            try store.update(recovered)
                            draft = recovered
                            status = "Recording stopped. The draft is kept for recovery."
                            error = ""
                        } else if value.isEmptyLegacySetup {
                            _ = try discardEmptyDraft(value)
                        } else if value.submission == .released {
                            resumeReleased()
                        }
                    }
                    if draft != nil { return false }
                } else {
                    _ = try archiveAudio(value)
                    _ = generation.advance()
                    try store.clearAfterReceipt(value.id)
                    draft = nil
                }
            }
            if !receipts.isEmpty {
                for receipt in receipts {
                    try cleanupArchivedAudio(receipt.id)
                    try CaptureInbox.consumeVoiceReceipt(receipt.id)
                }
                status = receipts.allSatisfy(\.discarded) ? "Draft discarded." : "Saved."
                error = ""
            }
            if unresolved {
                error = "A previous voice capture needs recovery before starting another."
                return false
            }
            return true
        } catch {
            self.error = "Voice recovery needs attention. Existing draft and receipt data have been kept."
            return false
        }
    }

    func suspend() {
        if draft?.submission == .holding { cancelHold() }
        if let work { finishWork(token: work.token, outcome: .cancelled) }
        _ = generation.advance()
        job?.cancel()
        recorder.cancel()
        busy = false
        downloading = false
        prepared = false
        if draft?.phase == .recording { fail("Recording stopped. The draft is kept.") }
        let previous = releaseTask
        releaseTask = Task {
            await previous?.value
            await transcriber.release()
        }
    }

    func discard() {
        guard let value = draft else { return }
        do {
            guard !(try CaptureInbox.pending()).contains(where: { $0.id == value.id && $0 != .voiceConflict(id: value.id) }) else {
                error = "This capture is already being saved. Wait for confirmation."
                return
            }
            suspend()
            guard let current = try store.read() else {
                reconcile()
                return
            }
            guard current.id == value.id else { throw VoiceDraftError.mismatch }
            _ = try archiveAudio(current)
            try CaptureInbox.addVoiceDiscardReceipt(current.id)
            try store.clearAfterReceipt(current.id)
            draft = nil
            try cleanupArchivedAudio(current.id)
            try CaptureInbox.consumeVoiceReceipt(current.id)
            error = ""
            status = ""
        } catch {
            self.error = "Draft cleanup needs attention. Recovery data is kept for retry."
        }
    }

    private func fail(_ message: String, preventAutomaticRetry: Bool = false) {
        guard var value = draft else { return }
        if value.submission == .holding || preventAutomaticRetry { value.submission = nil }
        value.phase = .failed
        do {
            try store.update(value)
            draft = value
            status = message
        } catch {
            self.error = "The voice draft could not be updated. It has been kept."
        }
    }

    private func beginWork(_ kind: Work, token: Int) {
        if let work { finishWork(token: work.token, outcome: .cancelled) }
        work = (token, kind, ContinuousClock.now)
    }

    private func finishWork(token: Int, outcome: Outcome) {
        guard let current = work, current.token == token else { return }
        work = nil
        Telemetry.count("voice.\(current.kind.rawValue)", ["outcome": outcome.rawValue])
        Telemetry.distribution("voice.\(current.kind.rawValue).duration", (ContinuousClock.now - current.started) / .milliseconds(1), unit: .millisecond)
    }
}
