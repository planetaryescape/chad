import SwiftUI

struct VoiceInlineFeedback: View {
    @ObservedObject var voice: VoiceCapture
    @State private var startedAt: Date?

    @ViewBuilder
    var body: some View {
        if voice.isRecording {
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
                Text("Saved")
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
        if voice.status.isEmpty {
            return voice.draft?.phase == .queued ? "Saving…" : "Finishing…"
        }
        return voice.status.hasPrefix("Saving") ? "Saving…" : voice.status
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
