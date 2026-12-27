import Combine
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

    private init() {
        do {
            draft = try store.read()
            if var recovered = draft, recovered.phase == .recording {
                recovered.phase = .failed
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

    func open(_ destination: VoiceDestination, target: VoiceNoteTarget? = nil) {
        reconcile()
        guard error.isEmpty, draft == nil else { return }
        do {
            guard !(try CaptureInbox.pending()).contains(where: { capture in
                if capture.voiceReference != nil { return true }
                switch capture {
                case .voiceReceipt, .voiceDiscardReceipt, .voiceConflict: return true
                default: return false
                }
            }) else {
                error = "A previous voice capture needs recovery before starting another."
                return
            }
            let value = VoiceDraft.make(id: newID(), destination: destination, target: target)
            try store.create(value)
            draft = value
            status = ""
        } catch {
            self.error = "The voice draft could not be created. Nothing was overwritten."
        }
    }

    func prepare() {
        guard draft != nil, !busy else { return }
        let token = generation.advance()
        busy = true
        error = ""
        beginWork(.setup, token: token)
        downloading = false
        let allowDownload = !modelCached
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
                status = "Model ready. Tap Record when you are ready."
            } catch {
                guard generation.accepts(token) else { return }
                finishWork(token: token, outcome: Task.isCancelled || (error as? HexVoiceError) == .cancelled ? .cancelled : .failed)
                downloading = false
                busy = false
                self.error = (error as? HexVoiceError)?.errorDescription ?? "The voice model could not be prepared. Try again."
            }
        }
    }

    func record() {
        guard prepared, !busy, var value = draft, !hasAudio,
              value.phase == .ready || value.phase == .failed else { return }
        let token = generation.advance()
        do {
            value.phase = .recording
            try store.update(value)
            draft = value
            let url = try store.audioURL(value)
            recorder.onFinished = { [weak self] finished, _ in
                Task { @MainActor in self?.finishedRecording(finished, token: token) }
            }
            recorder.onInterruption = { [weak self] in
                Task { @MainActor in
                    guard let self, self.generation.accepts(token) else { return }
                    self.status = "Recording interrupted."
                    self.recorder.stop()
                }
            }
            busy = true
            error = ""
            status = "Starting microphone."
            job = Task {
                do {
                    try await recorder.start(at: url, maxDuration: 60)
                    guard generation.accepts(token), !Task.isCancelled else {
                        return
                    }
                    try store.protectAudio(value)
                    busy = false
                    status = "Recording, up to 60 seconds."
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
        guard recorder.isRecording else { return }
        busy = true
        status = "Finishing recording."
        recorder.stop()
    }

    private func finishedRecording(_ url: URL, token: Int) {
        guard generation.accepts(token), let value = draft, value.phase == .recording,
              let expected = try? store.audioURL(value), expected == url else { return }
        busy = false
        fail("Recording is saved. Retry transcription if needed.")
        transcribe()
    }

    func transcribe() {
        guard prepared, !busy, let value = draft, hasAudio,
              value.phase == .failed || value.phase == .recording else { return }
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
                finishWork(token: token, outcome: .succeeded)
                busy = false
                status = "Review the transcript before saving."
            } catch {
                guard generation.accepts(token) else { return }
                finishWork(token: token, outcome: Task.isCancelled || (error as? HexVoiceError) == .cancelled ? .cancelled : .failed)
                busy = false
                let detail = (error as? HexVoiceError)?.errorDescription ?? "Transcription failed."
                fail("\(detail) The recording is kept for retry.")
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

    func reconcile() {
        do {
            let captures = try CaptureInbox.pending()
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
                    return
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
                    }
                    return
                }
                _ = generation.advance()
                try store.clearAfterReceipt(value.id)
                draft = nil
            }
            guard !receipts.isEmpty else { return }
            for receipt in receipts {
                try store.removeAudio(receipt.id)
                try CaptureInbox.consumeVoiceReceipt(receipt.id)
            }
            status = receipts.allSatisfy(\.discarded) ? "Draft discarded." : "Saved."
            error = ""
        } catch {
            self.error = "Voice recovery needs attention. Existing draft and receipt data have been kept."
        }
    }

    func suspend() {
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
            try CaptureInbox.addVoiceDiscardReceipt(value.id)
            try store.clearAfterReceipt(value.id)
            draft = nil
            try store.removeAudio(value.id)
            try CaptureInbox.consumeVoiceReceipt(value.id)
            error = ""
            status = ""
        } catch {
            self.error = "Draft cleanup needs attention. Recovery data is kept for retry."
        }
    }

    private func fail(_ message: String) {
        guard var value = draft else { return }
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
