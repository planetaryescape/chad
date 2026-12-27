import Combine
import SwiftUI
import UIKit

struct VoiceActions {
    let begin: @MainActor (UUID, VoiceDestination, VoiceNoteTarget?) -> Bool
    let end: @MainActor (UUID) -> Void
    let cancel: @MainActor (UUID) -> Void
    let openSettings: @MainActor () -> Void
}

enum VoiceHoldContext: Equatable {
    case reminder
    case note
    case append(noteID: String)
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
    let begin: @MainActor () -> Bool
    let end: @MainActor () -> Void
    let cancel: @MainActor () -> Void
    let accessibleToggle: @MainActor () -> Void

    @GestureState private var gestureActive = false
    @State private var touching = false
    @State private var didBegin = false
    @State private var cancelled = false
    @State private var pressToken = 0
    @State private var gestureEpoch = 0
    @State private var activation: Task<Void, Never>?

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
        .opacity(canStart || isActive ? 1 : 0.45)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(isActive ? "Finish recording" : accessibilityLabel)
        .accessibilityValue(isActive ? "Recording" : "")
        .accessibilityHint(isActive ? "Activate to finish and save." : "Touch and hold, then release to save. Or activate to start, then activate again to finish.")
        .accessibilityAddTraits(.isButton)
        .accessibilityAction { accessibleToggle() }
        .onReceive(NotificationCenter.default.publisher(for: UIApplication.willResignActiveNotification)) { _ in
            cancelGesture()
        }
        .onChange(of: gestureActive) { _, active in
            if active {
                gestureEpoch += 1
            } else {
                let epoch = gestureEpoch
                Task { @MainActor in
                    await Task.yield()
                    guard epoch == gestureEpoch, !gestureActive, touching || didBegin else { return }
                    cancelGesture()
                }
            }
        }
        .onChange(of: isActive) { _, active in
            if !active, !touching {
                didBegin = false
            }
        }
        .onDisappear { cancelGesture() }
    }

    private var microphoneColor: Color {
        if isActive { return .red }
        return touching ? .accentColor : .primary
    }

    private var holdGesture: some Gesture {
        DragGesture(minimumDistance: 0, coordinateSpace: .local)
            .updating($gestureActive) { _, active, _ in
                active = true
            }
            .onChanged { value in
                if !touching {
                    guard canStart || isActive else { return }
                    gestureEpoch += 1
                    touching = true
                    cancelled = false
                    scheduleActivation()
                }
                guard touching, !cancelled else { return }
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
                guard touching else { return }
                let hadBegun = didBegin
                gestureEpoch += 1
                touching = false
                cancelled = false
                didBegin = false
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
            guard !Task.isCancelled, touching, !cancelled, token == pressToken else { return }
            if begin() {
                didBegin = true
            } else {
                cancelled = true
            }
            activation = nil
        }
    }

    private func cancelGesture() {
        activation?.cancel()
        activation = nil
        gestureEpoch += 1
        let hadBegun = didBegin || isActive
        touching = false
        cancelled = false
        didBegin = false
        if hadBegun {
            cancel()
        }
    }
}
