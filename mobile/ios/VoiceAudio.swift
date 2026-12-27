import AVFAudio
import Foundation

// Adapted from anomalyco/hex at 5b2432571b98d95959639aa44f48d0ae03657668.
// See licenses/THIRD_PARTY_NOTICES.md and licenses/Hex-LICENSE.txt.

@MainActor
private final class RetiredVoiceRecorders {
    static let shared = RetiredVoiceRecorders()
    nonisolated static let holdTime: Duration = .seconds(5)

    private var held: [UInt64: AnyObject] = [:]
    private var nextToken: UInt64 = 0

    func hold(_ recorder: AnyObject, for duration: Duration = holdTime) {
        nextToken &+= 1
        let token = nextToken
        held[token] = recorder
        Task { [weak self] in
            try? await Task.sleep(for: duration)
            self?.held[token] = nil
        }
    }
}

@MainActor
final class HexAudioRecorder: NSObject, AVAudioRecorderDelegate {
    var onFinished: ((URL, Bool) -> Void)?
    var onInterruption: (() -> Void)?

    private var recorder: AVAudioRecorder?
    private var activeURL: URL?
    private var ownership = VoiceCaptureOwnership()
    nonisolated(unsafe) private var observers: [NSObjectProtocol] = []

    override init() {
        super.init()
        installObservers()
    }

    deinit {
        for token in observers {
            NotificationCenter.default.removeObserver(token)
        }
    }

    var currentTime: TimeInterval {
        recorder?.currentTime ?? 0
    }

    var isRecording: Bool {
        guard case .recording = ownership.state, let recorder else { return false }
        return recorder.isRecording
    }

    var level: Float {
        guard case .recording = ownership.state, let recorder, recorder.isRecording else { return 0 }
        recorder.updateMeters()
        let decibels = recorder.averagePower(forChannel: 0)
        return max(0, min(1, (decibels + 48) / 48))
    }

    func start(at url: URL, maxDuration: TimeInterval? = 60) async throws {
        let started = ContinuousClock.now
        defer {
            Telemetry.distribution("voice.microphone.start.duration", (ContinuousClock.now - started) / .milliseconds(1), unit: .millisecond)
        }
        if let maxDuration, !maxDuration.isFinite || maxDuration <= 0 {
            throw HexVoiceError.recordingFailed
        }
        guard let token = ownership.beginStart() else {
            throw HexVoiceError.recordingFailed
        }

        let permission = AVAudioApplication.shared.recordPermission
        switch permission {
        case .denied:
            ownership.failStart(token)
            throw HexVoiceError.microphonePermissionDenied
        case .undetermined:
            let granted = await withCheckedContinuation { continuation in
                AVAudioApplication.requestRecordPermission { granted in
                    continuation.resume(returning: granted)
                }
            }
            guard ownership.acceptsStart(token), !Task.isCancelled else {
                ownership.failStart(token)
                throw HexVoiceError.cancelled
            }
            guard granted else {
                ownership.failStart(token)
                throw HexVoiceError.microphonePermissionDenied
            }
        case .granted:
            break
        @unknown default:
            ownership.failStart(token)
            throw HexVoiceError.microphonePermissionDenied
        }
        guard ownership.acceptsStart(token), !Task.isCancelled else {
            ownership.failStart(token)
            throw HexVoiceError.cancelled
        }

        let session = AVAudioSession.sharedInstance()
        do {
            let sessionStarted = ContinuousClock.now
            defer {
                Telemetry.distribution("voice.microphone.session.duration", (ContinuousClock.now - sessionStarted) / .milliseconds(1), unit: .millisecond)
            }
            try session.setCategory(.playAndRecord, mode: .measurement, options: [.mixWithOthers])
            try session.setActive(true)
            if let builtIn = session.availableInputs?.first(where: { $0.portType == .builtInMic }) {
                try? session.setPreferredInput(builtIn)
            }
        } catch {
            ownership.failStart(token)
            deactivateSession()
            throw HexVoiceError.recordingFailed
        }

        let directory = url.deletingLastPathComponent()
        do {
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        } catch {
            ownership.failStart(token)
            deactivateSession()
            throw HexVoiceError.recordingFailed
        }

        let settings: [String: Any]
        if url.pathExtension == "m4a" {
            settings = [
                AVFormatIDKey: kAudioFormatMPEG4AAC,
                AVSampleRateKey: 44_100,
                AVNumberOfChannelsKey: 1,
                AVEncoderBitRateKey: 64_000,
                AVEncoderAudioQualityKey: AVAudioQuality.high.rawValue,
            ]
        } else {
            settings = [
                AVFormatIDKey: kAudioFormatLinearPCM,
                AVSampleRateKey: 16_000,
                AVNumberOfChannelsKey: 1,
                AVLinearPCMBitDepthKey: 16,
                AVLinearPCMIsBigEndianKey: false,
                AVLinearPCMIsFloatKey: false,
            ]
        }
        let recorder: AVAudioRecorder
        do {
            recorder = try AVAudioRecorder(url: url, settings: settings)
        } catch {
            ownership.failStart(token)
            deactivateSession()
            throw HexVoiceError.recordingFailed
        }
        recorder.isMeteringEnabled = true
        recorder.delegate = self

        self.recorder = recorder
        activeURL = url

        let prepareStarted = ContinuousClock.now
        let didStart: Bool
        if !recorder.prepareToRecord() {
            didStart = false
        } else if let maxDuration {
            didStart = recorder.record(forDuration: maxDuration)
        } else {
            didStart = recorder.record()
        }
        Telemetry.distribution("voice.microphone.prepare.duration", (ContinuousClock.now - prepareStarted) / .milliseconds(1), unit: .millisecond)
        guard didStart,
              ownership.markRecording(token)
        else {
            abandonStart(token, recorder)
            throw HexVoiceError.recordingFailed
        }
    }

    func stop() {
        guard ownership.stopRecording() != nil,
              let recorder,
              let url = activeURL
        else { return }
        self.recorder = nil
        activeURL = nil
        recorder.delegate = nil
        recorder.stop()
        let success = hasRecordedAudio(url)
        RetiredVoiceRecorders.shared.hold(recorder)
        deactivateSession()
        onFinished?(url, success)
    }

    func cancel() {
        let previous = ownership.cancel()
        guard previous != .idle else { return }
        if let recorder {
            self.recorder = nil
            recorder.delegate = nil
            recorder.stop()
            RetiredVoiceRecorders.shared.hold(recorder)
        }
        activeURL = nil
        if case .recording = previous {
            deactivateSession()
        }
    }

    nonisolated func audioRecorderDidFinishRecording(
        _ recorder: AVAudioRecorder,
        successfully flag: Bool
    ) {
        Task { @MainActor [weak self] in
            guard let self, self.recorder === recorder else { return }
            self.finishFromSystem(success: flag, interrupted: false)
        }
    }

    nonisolated static func didLoseAudioInput(
        previousInputs: [AVAudioSessionPortDescription]?,
        currentInputs: [AVAudioSessionPortDescription]
    ) -> Bool {
        guard let previousInputs else { return true }
        guard !previousInputs.isEmpty else { return false }
        return previousInputs.contains { previous in
            !currentInputs.contains { current in
                current.uid == previous.uid && current.portType == previous.portType
            }
        }
    }

    private func abandonStart(_ token: UInt64, _ recorder: AVAudioRecorder) {
        ownership.failStart(token)
        if self.recorder === recorder {
            self.recorder = nil
            activeURL = nil
        }
        recorder.delegate = nil
        recorder.stop()
        RetiredVoiceRecorders.shared.hold(recorder)
        deactivateSession()
    }

    private func finishFromSystem(success: Bool, interrupted: Bool) {
        guard ownership.stopRecording() != nil,
              let recorder,
              let url = activeURL
        else { return }
        self.recorder = nil
        activeURL = nil
        recorder.delegate = nil
        if recorder.isRecording {
            recorder.stop()
        }
        let recoverable = success || hasRecordedAudio(url)
        RetiredVoiceRecorders.shared.hold(recorder)
        deactivateSession()
        if interrupted {
            onInterruption?()
        }
        onFinished?(url, recoverable)
    }

    private func handleSystemInterruption() {
        guard case .recording = ownership.state, recorder != nil else { return }
        finishFromSystem(success: false, interrupted: true)
    }

    private func hasRecordedAudio(_ url: URL) -> Bool {
        guard let audio = try? AVAudioFile(forReading: url) else { return false }
        return audio.length > 0
    }

    private func deactivateSession() {
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }

    private func installObservers() {
        let center = NotificationCenter.default
        let session = AVAudioSession.sharedInstance()

        observers.append(center.addObserver(
            forName: AVAudioSession.interruptionNotification,
            object: session,
            queue: .main
        ) { [weak self] notification in
            let raw = notification.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt
            MainActor.assumeIsolated {
                guard let self,
                      let raw,
                      AVAudioSession.InterruptionType(rawValue: raw) == .began
                else { return }
                self.handleSystemInterruption()
            }
        })

        observers.append(center.addObserver(
            forName: AVAudioSession.routeChangeNotification,
            object: session,
            queue: .main
        ) { [weak self] notification in
            let reasonRaw = notification.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt
            let previousInputs = (notification.userInfo?[AVAudioSessionRouteChangePreviousRouteKey] as? AVAudioSessionRouteDescription)?
                .inputs
            MainActor.assumeIsolated {
                guard let self,
                      let reasonRaw,
                      AVAudioSession.RouteChangeReason(rawValue: reasonRaw) == .oldDeviceUnavailable,
                      Self.didLoseAudioInput(
                          previousInputs: previousInputs,
                          currentInputs: AVAudioSession.sharedInstance().currentRoute.inputs
                      )
                else { return }
                self.handleSystemInterruption()
            }
        })

        observers.append(center.addObserver(
            forName: AVAudioSession.mediaServicesWereResetNotification,
            object: session,
            queue: .main
        ) { [weak self] _ in
            MainActor.assumeIsolated {
                self?.handleSystemInterruption()
            }
        })
    }
}
