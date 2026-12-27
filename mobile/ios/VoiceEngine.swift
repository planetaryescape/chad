import FluidAudio
import Foundation
import os

// Adapted from anomalyco/hex at 5b2432571b98d95959639aa44f48d0ae03657668.
// See licenses/THIRD_PARTY_NOTICES.md and licenses/Hex-LICENSE.txt.

struct VoiceModelProgress: Sendable {
    let fraction: Double
    let detail: String
}

enum HexVoiceError: Error, LocalizedError, Equatable {
    case notPrepared
    case downloadNotAllowed
    case downloadFailed
    case modelLoadFailed
    case notEnoughMemory
    case interruptedLoad
    case cancelled
    case emptyTranscript
    case transcriptionFailed
    case invalidAudio
    case microphonePermissionDenied
    case recordingFailed
    case storageFailed

    var errorDescription: String? {
        switch self {
        case .notPrepared:
            "The speech model isn't ready."
        case .downloadNotAllowed:
            "The speech model needs to be set up first."
        case .downloadFailed:
            "The speech model didn't download. Check your connection and try again."
        case .modelLoadFailed:
            "The speech model couldn't be loaded. Try again."
        case .notEnoughMemory:
            "This phone doesn't have enough memory for the speech model. Close other apps and try again."
        case .interruptedLoad:
            "Voice model loading was interrupted. Close other apps and try again."
        case .cancelled:
            "Voice preparation was cancelled."
        case .emptyTranscript:
            "No speech heard."
        case .transcriptionFailed:
            "The recording couldn't be transcribed. Try again."
        case .invalidAudio:
            "The recording couldn't be read."
        case .microphonePermissionDenied:
            "Microphone access is off. Enable it in Settings to record."
        case .recordingFailed:
            "The recording couldn't start. Try again."
        case .storageFailed:
            "The speech model storage couldn't be prepared. Check available storage and try again."
        }
    }
}

private actor VoiceOperationGate {
    private var busy = false
    private var waiting: [CheckedContinuation<Void, Never>] = []

    func acquire() async {
        if !busy {
            busy = true
            return
        }
        await withCheckedContinuation { continuation in
            waiting.append(continuation)
        }
    }

    func release() {
        if waiting.isEmpty {
            busy = false
        } else {
            let next = waiting.removeFirst()
            next.resume()
        }
    }
}

actor HexVoiceTranscriber {
    nonisolated static let modelName = "English"
    nonisolated static let languageName = "English"

    private static let englishOnlyDetail = "Preparing the English speech model"
    private static let downloadDetail = "Downloading the English speech model"
    private static let checkingDownloadDetail = "Checking the speech model download"
    private static let modelRevision = "ee09c569f73759e6d44c9bd16766f477b2b36d39"
    private static let downloadConfig = DownloadConfig(
        timeout: 120,
        minStallBytes: 64 * 1024,
        stallWindow: 30,
        maxConcurrentFiles: 4
    )

    private let gate = VoiceOperationGate()
    private let loadGuard: ParakeetLoadGuard
    private var manager: AsrManager?
    private var generation: UInt64 = 0
    private var allowGuardRetry = false

    init(loadGuard: ParakeetLoadGuard = ParakeetLoadGuard(model: "chadVoice")) {
        self.loadGuard = loadGuard
        Self.configureRuntime()
        ModelHub.offlineMode = true
        loadGuard.noteLaunch()
    }

    nonisolated static var modelIsCached: Bool {
        configureRuntime()
        return AsrModels.modelsExist(at: cacheDirectory, version: .v2)
    }

    nonisolated private static var cacheRoot: URL {
        FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("SpeechModels", isDirectory: true)
    }

    nonisolated private static var cacheDirectory: URL {
        cacheRoot.appendingPathComponent(Repo.parakeetV2.folderName, isDirectory: true)
    }

    nonisolated private static let runtimeConfiguration: Void = {
        AppLogger.minimumLevel = .warning
        AppLogger.mirrorsToConsole = false
        ModelRegistry.revisionOverrides = [Repo.parakeetV2.remotePath: modelRevision]
    }()

    nonisolated private static func configureRuntime() {
        _ = runtimeConfiguration
    }

    func prepare(
        allowDownload: Bool,
        progress: @escaping @Sendable (VoiceModelProgress) -> Void
    ) async throws {
        do {
            try await withOperation { token in
                try self.ensureCurrent(token)
                if self.manager != nil {
                    progress(VoiceModelProgress(fraction: 1, detail: "Ready"))
                    return
                }
                guard HexVoicePolicy.fitsInMemory(physicalMemory: ProcessInfo.processInfo.physicalMemory) else {
                    throw HexVoiceError.notEnoughMemory
                }
                try self.checkInterruptedLoad()

                let cached = Self.modelIsCached
                if !cached, !allowDownload {
                    throw HexVoiceError.downloadNotAllowed
                }
                try Self.configureModelRoot()
                if !cached {
                    progress(VoiceModelProgress(fraction: 0, detail: Self.checkingDownloadDetail))
                    try await self.performDownload(progress: progress)
                    try self.ensureCurrent(token)
                } else {
                    progress(VoiceModelProgress(fraction: 0, detail: Self.englishOnlyDetail))
                }

                let available = UInt64(max(0, os_proc_available_memory()))
                guard HexVoicePolicy.hasRoomToLoad(available: available) else {
                    self.loadGuard.setAside()
                    self.allowGuardRetry = true
                    throw HexVoiceError.notEnoughMemory
                }

                self.loadGuard.begin()
                var loaded = false
                defer { self.loadGuard.end(loaded: loaded) }

                let models: AsrModels
                do {
                    models = try await AsrModels.load(
                        from: Self.cacheDirectory,
                        version: .v2
                    )
                } catch {
                    if Task.isCancelled || error is CancellationError {
                        throw HexVoiceError.cancelled
                    }
                    throw HexVoiceError.modelLoadFailed
                }
                try self.ensureCurrent(token)

                let newManager = AsrManager(config: .default)
                do {
                    try await newManager.loadModels(models)
                } catch {
                    if Task.isCancelled || error is CancellationError {
                        throw HexVoiceError.cancelled
                    }
                    throw HexVoiceError.modelLoadFailed
                }
                try self.ensureCurrent(token)

                self.manager = newManager
                loaded = true
                self.allowGuardRetry = false
                progress(VoiceModelProgress(fraction: 1, detail: "Ready"))
            }
        } catch let error as HexVoiceError {
            throw error
        } catch is CancellationError {
            throw HexVoiceError.cancelled
        } catch {
            if Task.isCancelled { throw HexVoiceError.cancelled }
            throw HexVoiceError.modelLoadFailed
        }
    }

    func transcribe(_ audioURL: URL) async throws -> String {
        do {
            return try await withOperation { token in
                try self.ensureCurrent(token)
                guard let manager = self.manager else {
                    throw HexVoiceError.notPrepared
                }
                var isDirectory: ObjCBool = false
                guard FileManager.default.fileExists(atPath: audioURL.path, isDirectory: &isDirectory),
                      !isDirectory.boolValue
                else {
                    throw HexVoiceError.invalidAudio
                }

                let decoderLayers = await manager.decoderLayerCount
                try self.ensureCurrent(token)
                var decoderState: TdtDecoderState
                do {
                    decoderState = try TdtDecoderState(decoderLayers: decoderLayers)
                } catch {
                    throw HexVoiceError.transcriptionFailed
                }

                let result: ASRResult
                do {
                    result = try await manager.transcribe(audioURL, decoderState: &decoderState)
                } catch {
                    if Task.isCancelled || error is CancellationError {
                        throw HexVoiceError.cancelled
                    }
                    throw HexVoiceError.transcriptionFailed
                }
                try self.ensureCurrent(token)
                let text = result.text.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !text.isEmpty else {
                    throw HexVoiceError.emptyTranscript
                }
                return text
            }
        } catch let error as HexVoiceError {
            throw error
        } catch is CancellationError {
            throw HexVoiceError.cancelled
        } catch {
            if Task.isCancelled { throw HexVoiceError.cancelled }
            throw HexVoiceError.transcriptionFailed
        }
    }

    func release() {
        generation &+= 1
        manager = nil
    }

    private func withOperation<T>(_ work: (UInt64) async throws -> T) async throws -> T {
        generation &+= 1
        let token = generation
        await gate.acquire()
        do {
            try ensureCurrent(token)
            let result = try await work(token)
            try ensureCurrent(token)
            await gate.release()
            return result
        } catch {
            await gate.release()
            throw error
        }
    }

    private func ensureCurrent(_ token: UInt64) throws {
        guard token == generation, !Task.isCancelled else {
            throw HexVoiceError.cancelled
        }
    }

    private func checkInterruptedLoad() throws {
        guard loadGuard.lastLoadWasInterrupted else {
            allowGuardRetry = false
            return
        }
        guard allowGuardRetry else {
            allowGuardRetry = true
            throw HexVoiceError.interruptedLoad
        }
        loadGuard.forget()
        allowGuardRetry = false
    }

    private func performDownload(
        progress: @escaping @Sendable (VoiceModelProgress) -> Void
    ) async throws {
        ModelHub.offlineMode = false
        defer { ModelHub.offlineMode = true }
        do {
            try await download(progress: progress)
        } catch let error as HexVoiceError {
            throw error
        } catch is CancellationError {
            throw HexVoiceError.cancelled
        } catch {
            if Task.isCancelled { throw HexVoiceError.cancelled }
            throw HexVoiceError.downloadFailed
        }
    }

    private func download(
        progress: @escaping @Sendable (VoiceModelProgress) -> Void
    ) async throws {
        try await ModelHub.download(
            .parakeetV2,
            to: Self.cacheRoot,
            config: Self.downloadConfig,
            progressHandler: { event in
                switch event.phase {
                case .listing:
                    progress(VoiceModelProgress(fraction: 0, detail: Self.checkingDownloadDetail))
                case .downloading:
                    // ModelHub.download weights its reporter to the download half only.
                    let raw = max(0, min(1, event.fractionCompleted / 0.5))
                    progress(VoiceModelProgress(
                        fraction: 0.5 * raw,
                        detail: Self.downloadDetail
                    ))
                case .compiling:
                    progress(VoiceModelProgress(fraction: 0.5, detail: Self.englishOnlyDetail))
                }
            }
        )
        let vocabulary = Self.cacheDirectory.appendingPathComponent(ModelNames.ASR.vocabularyFile)
        if !FileManager.default.fileExists(atPath: vocabulary.path) {
            let remote = try ModelRegistry.resolveModel(
                Repo.parakeetV2.remotePath,
                ModelNames.ASR.vocabularyFile,
                revision: Self.modelRevision
            )
            let data = try await ModelHub.fetchFile(
                from: remote,
                description: ModelNames.ASR.vocabularyFile
            )
            try data.write(to: vocabulary, options: .atomic)
        }
        progress(VoiceModelProgress(fraction: 0.5, detail: Self.englishOnlyDetail))
    }

    nonisolated private static func configureModelRoot() throws {
        let files = FileManager.default
        var root = cacheRoot
        do {
            try files.createDirectory(at: root, withIntermediateDirectories: true)
            var values = URLResourceValues()
            values.isExcludedFromBackup = true
            try root.setResourceValues(values)
            let verified = try root.resourceValues(forKeys: [.isExcludedFromBackupKey])
            guard verified.isExcludedFromBackup == true else {
                throw HexVoiceError.storageFailed
            }
        } catch let error as HexVoiceError {
            throw error
        } catch {
            throw HexVoiceError.storageFailed
        }
    }
}
