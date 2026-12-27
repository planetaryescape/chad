import Foundation

// Adapted from anomalyco/hex at 5b2432571b98d95959639aa44f48d0ae03657668.
// See licenses/THIRD_PARTY_NOTICES.md and licenses/Hex-LICENSE.txt.

enum HexVoicePolicy {
    static let requiredPhysicalMemory: UInt64 = 5 << 30
    static let requiredAvailableMemory: UInt64 = 1_400 << 20

    static func fitsInMemory(physicalMemory: UInt64) -> Bool {
        physicalMemory >= requiredPhysicalMemory
    }

    static func hasRoomToLoad(available: UInt64) -> Bool {
        available == 0 || available >= requiredAvailableMemory
    }
}

struct VoiceCaptureOwnership: Equatable {
    enum State: Equatable {
        case idle
        case starting(UInt64)
        case recording(UInt64)
    }

    private(set) var state: State = .idle
    private var generation: UInt64 = 0

    mutating func beginStart() -> UInt64? {
        guard state == .idle else { return nil }
        generation &+= 1
        state = .starting(generation)
        return generation
    }

    func acceptsStart(_ token: UInt64) -> Bool {
        state == .starting(token)
    }

    mutating func failStart(_ token: UInt64) {
        guard case .starting(token) = state else { return }
        state = .idle
    }

    mutating func markRecording(_ token: UInt64) -> Bool {
        guard case .starting(token) = state else { return false }
        state = .recording(token)
        return true
    }

    mutating func stopRecording() -> UInt64? {
        guard case .recording(let token) = state else { return nil }
        generation &+= 1
        state = .idle
        return token
    }

    @discardableResult
    mutating func cancel() -> State {
        let previous = state
        guard previous != .idle else { return previous }
        generation &+= 1
        state = .idle
        return previous
    }
}

nonisolated struct ParakeetLoadGuard {
    static let message = "Voice model loading was interrupted. Close other apps and try again."
    static let setAsideDuration: TimeInterval = 24 * 60 * 60

    private let loadingKey: String
    private let interruptionsKey: String
    private let countBuildKey: String
    private let setAsideAtKey: String
    private let setAsideBuildKey: String
    private let legacyInterruptedKey: String
    private let defaults: UserDefaults
    private let build: String
    private let now: () -> Date

    init(
        model: String = "parakeet",
        defaults: UserDefaults = .standard,
        build: String = Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? "",
        now: @escaping () -> Date = Date.init
    ) {
        loadingKey = "\(model).loadStartedAt"
        interruptionsKey = "\(model).loadInterruptions"
        countBuildKey = "\(model).loadCountBuild"
        setAsideAtKey = "\(model).setAsideAt"
        setAsideBuildKey = "\(model).setAsideBuild"
        legacyInterruptedKey = "\(model).loadInterrupted"
        self.defaults = defaults
        self.build = build
        self.now = now
    }

    func noteLaunch() {
        if defaults.object(forKey: legacyInterruptedKey) != nil {
            defaults.removeObject(forKey: legacyInterruptedKey)
        }
        if defaults.string(forKey: countBuildKey) != build {
            defaults.removeObject(forKey: loadingKey)
            defaults.removeObject(forKey: interruptionsKey)
            defaults.set(build, forKey: countBuildKey)
            return
        }
        guard defaults.object(forKey: loadingKey) != nil else { return }
        defaults.removeObject(forKey: loadingKey)
        let interruptions = defaults.integer(forKey: interruptionsKey) + 1
        defaults.set(interruptions, forKey: interruptionsKey)
        if interruptions >= 1 {
            setAside()
        }
    }

    var lastLoadWasInterrupted: Bool {
        guard let at = defaults.object(forKey: setAsideAtKey) as? Double,
              defaults.string(forKey: setAsideBuildKey) == build else { return false }
        return now().timeIntervalSince1970 - at < Self.setAsideDuration
    }

    func begin() {
        defaults.set(now().timeIntervalSince1970, forKey: loadingKey)
        defaults.set(build, forKey: countBuildKey)
    }

    func setAside() {
        defaults.set(now().timeIntervalSince1970, forKey: setAsideAtKey)
        defaults.set(build, forKey: setAsideBuildKey)
    }

    func end(loaded: Bool) {
        defaults.removeObject(forKey: loadingKey)
        if loaded {
            forget()
        }
    }

    func forget() {
        for key in [loadingKey, interruptionsKey, countBuildKey, setAsideAtKey, setAsideBuildKey, legacyInterruptedKey] {
            defaults.removeObject(forKey: key)
        }
    }
}
