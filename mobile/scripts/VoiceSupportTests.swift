import Foundation

struct VoiceSupportTestFailure: Error, CustomStringConvertible {
    let description: String
}

func expect(_ condition: @autoclosure () throws -> Bool, _ message: String) throws {
    guard try condition() else { throw VoiceSupportTestFailure(description: message) }
}

func testMemoryPolicy() throws {
    try expect(HexVoicePolicy.fitsInMemory(physicalMemory: 5 << 30), "5 GiB qualifies")
    try expect(!HexVoicePolicy.fitsInMemory(physicalMemory: (5 << 30) - 1), "just under 5 GiB is rejected")
    try expect(HexVoicePolicy.hasRoomToLoad(available: 0), "zero available memory means the simulator and is allowed")
    try expect(!HexVoicePolicy.hasRoomToLoad(available: (1_400 << 20) - 1), "less than 1400 MiB is rejected")
    try expect(HexVoicePolicy.hasRoomToLoad(available: 1_400 << 20), "1400 MiB is allowed")
}

func testCaptureOwnershipReservationAndCancellation() throws {
    var ownership = VoiceCaptureOwnership()
    guard let first = ownership.beginStart() else {
        throw VoiceSupportTestFailure(description: "idle recorder should reserve a start")
    }
    try expect(ownership.beginStart() == nil, "a second start cannot reserve while the first is starting")
    try expect(ownership.acceptsStart(first), "the reserved start is current")
    try expect(ownership.markRecording(first), "the reserved start can become a recording")
    try expect(ownership.beginStart() == nil, "a start cannot reserve while recording")
    try expect(ownership.stopRecording() == first, "recording stops with its own token")
    try expect(ownership.state == .idle, "stopping returns to idle")

    guard let pending = ownership.beginStart() else {
        throw VoiceSupportTestFailure(description: "idle recorder should reserve a pending start")
    }
    let canceledPending = ownership.cancel()
    try expect(canceledPending == .starting(pending), "cancel invalidates a start waiting for permission")
    try expect(!ownership.acceptsStart(pending), "a canceled pending start is no longer current")
    guard let replacement = ownership.beginStart() else {
        throw VoiceSupportTestFailure(description: "a new start may reserve after cancel")
    }
    ownership.failStart(pending)
    try expect(ownership.state == .starting(replacement), "an obsolete start cannot clear the new reservation")
    try expect(!ownership.markRecording(pending), "an obsolete start cannot become a recording")
    try expect(ownership.markRecording(replacement), "the current reservation can become a recording")
    let canceledRecording = ownership.cancel()
    try expect(canceledRecording == .recording(replacement), "cancel reports the active recording token")
    try expect(ownership.state == .idle, "cancel returns to idle")

    guard let failing = ownership.beginStart() else {
        throw VoiceSupportTestFailure(description: "idle recorder should reserve a failing start")
    }
    ownership.failStart(failing)
    try expect(ownership.state == .idle, "the current failed start returns to idle")
}

func testLoadGuardCountsInterruptedLoadsAndAllowsForget() throws {
    let suite = "chad.voice.guard.tests.\(UUID().uuidString)"
    guard let defaults = UserDefaults(suiteName: suite) else {
        throw VoiceSupportTestFailure(description: "could not create isolated defaults")
    }
    defer { defaults.removePersistentDomain(forName: suite) }
    let now = Date(timeIntervalSince1970: 1_800_000_000)
    let build = "42"

    func guardInstance(build: String = build, at date: Date = now) -> ParakeetLoadGuard {
        ParakeetLoadGuard(model: "test", defaults: defaults, build: build, now: { date })
    }

    let first = guardInstance()
    first.noteLaunch()
    try expect(!first.lastLoadWasInterrupted, "a clean launch is not set aside")
    first.begin()

    let second = guardInstance()
    second.noteLaunch()
    try expect(second.lastLoadWasInterrupted, "the first interrupted load requires an explicit retry")
    second.forget()
    try expect(!second.lastLoadWasInterrupted, "manual forget clears the set-aside state")

    second.setAside()
    let expired = guardInstance(at: now.addingTimeInterval(24 * 60 * 60))
    try expect(!expired.lastLoadWasInterrupted, "set-aside expires after one day")
    let otherBuild = guardInstance(build: "43")
    otherBuild.noteLaunch()
    try expect(!otherBuild.lastLoadWasInterrupted, "another build does not inherit set-aside")
}

@main
struct VoiceSupportTests {
    static func main() throws {
        try testMemoryPolicy()
        try testCaptureOwnershipReservationAndCancellation()
        try testLoadGuardCountsInterruptedLoadsAndAllowsForget()
        print("voice support tests passed")
    }
}
