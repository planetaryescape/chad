import SwiftUI

struct VoiceInlineFeedback: View {
    @ObservedObject var voice: VoiceCapture
    var isLocked = false
    @State private var startedAt: Date?

    @ViewBuilder
    var body: some View {
        if isLocked, voice.draft?.submission == .holding {
            EmptyView()
        } else if voice.isRecording {
            feedbackPill {
                Image(systemName: "mic.fill")
                    .foregroundStyle(.red)
                TimelineView(.periodic(from: .now, by: 0.25)) { context in
                    Text("Recording \(elapsed(at: context.date))")
                        .monospacedDigit()
                }
                Text("Release to save")
                    .foregroundStyle(.secondary)
            }
        } else if showsWorking {
            feedbackPill {
                ProgressView()
                    .controlSize(.small)
                Text(workingText)
                    .lineLimit(1)
            }
        } else if voice.draft == nil, voice.status.hasPrefix("Saved") {
            feedbackPill {
                Image(systemName: "checkmark.circle.fill")
                    .foregroundStyle(.green)
                Text(savedText)
            }
        }
    }

    private var showsWorking: Bool {
        guard let draft = voice.draft else { return false }
        switch draft.phase {
        case .conflict, .review:
            return false
        case .queued:
            return true
        case .ready, .recording, .failed:
            return voice.busy
        }
    }

    private var workingText: String {
        guard let draft = voice.draft else {
            return voice.status.isEmpty ? "Finishing…" : displayStatus
        }
        if draft.destination == .memo {
            if voice.status.hasPrefix("Starting") { return "Starting recording…" }
            if voice.status.hasPrefix("Finishing") { return "Finishing recording…" }
            if voice.status.hasPrefix("Saving") { return "Saving recording…" }
            return voice.status.isEmpty ? "Saving recording…" : displayStatus
        }
        if draft.submission == .holding {
            if voice.status.hasPrefix("Starting") { return "Starting microphone…" }
        } else if draft.submission == .released {
            if voice.status.hasPrefix("Finishing") { return "Finishing recording…" }
            if voice.status.hasPrefix("Transcribing") { return "Audio saved · Transcribing" }
            if voice.status.hasPrefix("Preparing") { return "Audio saved · Preparing transcript" }
            if voice.status.hasPrefix("Downloading") { return "Audio saved · Downloading model" }
            if voice.status.hasPrefix("Saving") { return "Saving…" }
        }
        if voice.status.isEmpty {
            return draft.phase == .queued ? "Saving…" : "Finishing…"
        }
        if voice.status.hasPrefix("Saving") { return "Saving…" }
        return displayStatus
    }

    private var displayStatus: String {
        let trimmed = voice.status.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.hasSuffix(".") else { return trimmed }
        return String(trimmed.dropLast()) + "…"
    }

    private var savedText: String {
        voice.status.hasPrefix("Saved recording") ? "Recording saved" : "Saved"
    }

    private func elapsed(at now: Date) -> String {
        guard let startedAt else { return "0:00" }
        let seconds = max(0, Int(now.timeIntervalSince(startedAt)))
        return String(format: "%d:%02d", seconds / 60, seconds % 60)
    }

    private func feedbackPill<Content: View>(@ViewBuilder content: () -> Content) -> some View {
        HStack(spacing: 8) {
            content()
        }
        .font(.footnote.weight(.medium))
        .padding(.horizontal, 12)
        .padding(.vertical, 7)
        .background(.thinMaterial, in: .capsule)
        .onChange(of: voice.isRecording) { _, recording in
            startedAt = recording ? Date() : nil
        }
        .onAppear {
            startedAt = voice.isRecording ? Date() : nil
        }
    }
}

struct LockedVoiceBar: View {
    @ObservedObject var voice: VoiceCapture
    let context: VoiceHoldContext
    let stop: @MainActor () -> Void
    @State private var startedAt: Date?

    var body: some View {
        HStack(spacing: 12) {
            Group {
                if voice.isRecording {
                    TimelineView(.periodic(from: .now, by: 0.25)) { timeline in
                        HStack(spacing: 6) {
                            Image(systemName: "lock.fill")
                            Circle()
                                .fill(.red)
                                .frame(width: 8, height: 8)
                            Text("\(modeTitle) \(elapsed(at: timeline.date))")
                                .monospacedDigit()
                        }
                    }
                } else {
                    HStack(spacing: 6) {
                        ProgressView()
                            .controlSize(.small)
                        Text(startingText)
                            .foregroundStyle(.secondary)
                    }
                }
            }
            Spacer(minLength: 8)
            Button(action: stop) {
                Label("Stop", systemImage: "stop.fill")
            }
            .buttonStyle(.glassProminent)
            .buttonBorderShape(.capsule)
            .tint(.red)
            .accessibilityLabel("Stop recording")
        }
        .font(.subheadline.weight(.medium))
        .padding(.horizontal, 16)
        .padding(.vertical, 10)
        .frame(maxWidth: .infinity)
        .background(.bar)
        .overlay(alignment: .top) { Divider() }
        .onChange(of: voice.isRecording) { _, recording in
            startedAt = recording ? Date() : nil
        }
        .onAppear {
            startedAt = voice.isRecording ? Date() : nil
        }
    }

    private var modeTitle: String {
        switch context {
        case .memo:
            return "Voice memo"
        case .reminder:
            return "Reminder"
        case .note:
            return "Dictation"
        case .append(noteID: _):
            return "Dictation"
        }
    }

    private var startingText: String {
        switch context {
        case .memo:
            return "Starting voice memo…"
        case .reminder, .note:
            return "Starting microphone…"
        case .append(noteID: _):
            return "Starting microphone…"
        }
    }

    private func elapsed(at now: Date) -> String {
        guard let startedAt else { return "0:00" }
        let seconds = max(0, Int(now.timeIntervalSince(startedAt)))
        return String(format: "%d:%02d", seconds / 60, seconds % 60)
    }
}
