import Combine
import SwiftUI
import UIKit

struct VoiceActions {
    let begin: @MainActor (UUID, VoiceDestination, VoiceNoteTarget?) -> Bool
    let end: @MainActor (UUID) -> Void
    let cancel: @MainActor (UUID) -> Void
    let lock: @MainActor (UUID) -> Void
    let startMemo: @MainActor () -> Void
    let openSettings: @MainActor () -> Void
}

enum VoiceHoldContext: Equatable {
    case reminder
    case note
    case append(noteID: String)
    case memo
}

struct VoiceSettingsButton: View {
    let action: @MainActor () -> Void

    var body: some View {
        Button(action: action) {
            Image(systemName: "gearshape")
        }
        .accessibilityLabel("Voice Settings")
    }
}

struct VoiceHoldButton: View {
    let accessibilityLabel: String
    let canStart: Bool
    let isActive: Bool
    let isLocked: Bool
    let begin: @MainActor () -> Bool
    let end: @MainActor () -> Void
    let cancel: @MainActor () -> Void
    let lock: @MainActor () -> Void
    let accessibleToggle: @MainActor () -> Void

    @GestureState private var gestureActive = false
    @State private var touching = false
    @State private var didBegin = false
    @State private var cancelled = false
    @State private var localLocked = false
    @State private var lockProgress = 0.0
    @State private var pressToken = 0
    @State private var gestureEpoch = 0
    @State private var activation: Task<Void, Never>?

    private var lockHeld: Bool { localLocked || isLocked }

    var body: some View {
        ZStack {
            Button(action: accessibleToggle) {
                Image(systemName: isActive ? "mic.fill" : "mic")
                    .font(.title3)
                    .foregroundStyle(microphoneColor)
                    .frame(minWidth: 44, minHeight: 44)
                    .scaleEffect(touching || isActive ? 1.08 : 1)
                    .animation(.snappy(duration: 0.12), value: touching || isActive)
            }
            .buttonStyle(.glass)
            .buttonBorderShape(.circle)
            .allowsHitTesting(false)
            .accessibilityHidden(true)
        }
        .contentShape(Circle())
        .gesture(holdGesture)
        .opacity(canStart || isActive || isLocked ? 1 : 0.45)
        .overlay(alignment: .top) {
            if touching && !lockHeld {
                lockHint
                    .offset(y: -36)
                    .transition(.opacity.combined(with: .scale(scale: 0.9)))
            }
        }
        .animation(.snappy(duration: 0.15), value: touching && !lockHeld)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(accessibilityTitle)
        .accessibilityValue(accessibilityValue)
        .accessibilityHint(accessibilityHint)
        .accessibilityAddTraits(.isButton)
        .accessibilityAction { accessibleToggle() }
        .onReceive(NotificationCenter.default.publisher(for: UIApplication.willResignActiveNotification)) { _ in
            if !lockHeld { cancelGesture() }
        }
        .onChange(of: gestureActive) { _, active in
            if active {
                gestureEpoch += 1
            } else {
                let epoch = gestureEpoch
                Task { @MainActor in
                    await Task.yield()
                    guard epoch == gestureEpoch, !gestureActive, !lockHeld, touching || didBegin else { return }
                    cancelGesture()
                }
            }
        }
        .onChange(of: isActive) { _, active in
            if !active, !touching {
                didBegin = false
                localLocked = false
                lockProgress = 0
            }
        }
        .onDisappear {
            if lockHeld {
                resetLocalGesture()
            } else {
                cancelGesture()
            }
        }
    }

    private var accessibilityTitle: String {
        if isLocked { return "Stop recording" }
        return isActive ? "Finish recording" : accessibilityLabel
    }

    private var accessibilityValue: String {
        if isLocked { return "Locked" }
        return isActive ? "Recording" : ""
    }

    private var accessibilityHint: String {
        if isLocked { return "Activate to stop and save." }
        if isActive { return "Slide up to lock handsfree, or release to save." }
        return "Touch and hold, then release to save. Slide up to lock handsfree. Or activate to start, then activate again to finish."
    }

    private var microphoneColor: Color {
        if isActive || isLocked { return .red }
        return touching ? .accentColor : .primary
    }

    private var lockHint: some View {
        HStack(spacing: 4) {
            Image(systemName: lockProgress >= 1 ? "lock.fill" : "lock.open")
            Text(lockProgress >= 1 ? "Lock" : "Slide up")
            ProgressView(value: lockProgress)
                .progressViewStyle(.linear)
                .frame(width: 24)
        }
        .font(.caption2.weight(.semibold))
        .padding(.horizontal, 8)
        .padding(.vertical, 5)
        .background(.thinMaterial, in: .capsule)
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }

    private var holdGesture: some Gesture {
        DragGesture(minimumDistance: 0, coordinateSpace: .local)
            .updating($gestureActive) { _, active, _ in
                active = true
            }
            .onChanged { value in
                guard !lockHeld else { return }
                if !touching {
                    guard canStart || isActive else { return }
                    gestureEpoch += 1
                    touching = true
                    cancelled = false
                    lockProgress = 0
                    scheduleActivation()
                }
                guard touching, !cancelled else { return }
                let upward = -value.translation.height
                let sideways = abs(value.translation.width)
                let progress = Double(max(0, min(1, upward / 64)))
                lockProgress = upward > sideways ? progress : 0
                if upward >= 64, upward > sideways {
                    activation?.cancel()
                    activation = nil
                    if !didBegin, !isActive {
                        if begin() {
                            didBegin = true
                        } else {
                            cancelled = true
                            lockProgress = 0
                            return
                        }
                    }
                    lockProgress = 1
                    localLocked = true
                    touching = false
                    lock()
                    return
                }
                let distance = hypot(value.translation.width, value.translation.height)
                if distance > 64 {
                    cancelled = true
                    activation?.cancel()
                    activation = nil
                    if didBegin {
                        didBegin = false
                        cancel()
                    }
                }
            }
            .onEnded { _ in
                if lockHeld {
                    resetLocalGesture()
                    return
                }
                guard touching else { return }
                let hadBegun = didBegin
                gestureEpoch += 1
                touching = false
                cancelled = false
                didBegin = false
                lockProgress = 0
                activation?.cancel()
                activation = nil
                if hadBegun {
                    end()
                }
            }
    }

    private func scheduleActivation() {
        pressToken += 1
        let token = pressToken
        activation?.cancel()
        activation = Task { @MainActor in
            try? await Task.sleep(for: .milliseconds(60))
            guard !Task.isCancelled, touching, !cancelled, !lockHeld, token == pressToken else { return }
            if begin() {
                didBegin = true
            } else {
                cancelled = true
            }
            activation = nil
        }
    }

    private func cancelGesture() {
        guard !lockHeld else {
            resetLocalGesture()
            return
        }
        activation?.cancel()
        activation = nil
        gestureEpoch += 1
        let hadBegun = didBegin || isActive
        touching = false
        cancelled = false
        didBegin = false
        lockProgress = 0
        if hadBegun {
            cancel()
        }
    }

    private func resetLocalGesture() {
        activation?.cancel()
        activation = nil
        gestureEpoch += 1
        touching = false
        cancelled = false
        didBegin = false
        lockProgress = 0
    }
}
