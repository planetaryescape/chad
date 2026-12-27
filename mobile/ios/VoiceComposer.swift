import SwiftUI

struct VoiceComposer: View {
    @ObservedObject var voice: VoiceCapture
    let storeError: String
    let canReload: Bool
    let reload: @MainActor () -> Void
    let openSettings: @MainActor () -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var confirmDiscard = false

    var body: some View {
        NavigationStack {
            Form {
                if let draft = voice.draft {
                    recoveryContent(draft)
                } else if !voice.error.isEmpty {
                    Section("Voice needs recovery") {
                        Text(voice.error)
                            .foregroundStyle(.red)
                        Button("Retry Recovery") { voice.reconcile() }
                    }
                } else {
                    Section {
                        Text("No voice draft needs recovery.")
                            .foregroundStyle(.secondary)
                    }
                }

                if !storeError.isEmpty {
                    Section("Save status") {
                        Text(storeError)
                            .foregroundStyle(.red)
                        if canReload {
                            Button("Reload Saved Data and Retry") { reload() }
                        }
                    }
                }
            }
            .navigationTitle("Voice Recovery")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Close") { dismiss() }
                }
            }
            .onAppear { voice.reconcile() }
            .confirmationDialog("Discard this voice draft and its recording?", isPresented: $confirmDiscard, titleVisibility: .visible) {
                Button("Discard Draft", role: .destructive) {
                    voice.discard()
                    if voice.draft == nil { dismiss() }
                }
                Button("Cancel", role: .cancel) {}
            }
        }
    }

    @ViewBuilder
    private func recoveryContent(_ draft: VoiceDraft) -> some View {
        switch draft.phase {
        case .conflict:
            Section("Needs attention") {
                Text(conflictMessage(draft))
                Text(draft.transcript)
                    .textSelection(.enabled)
                    .accessibilityLabel("Transcript")
                    .accessibilityValue(draft.transcript)
            }
            discardSection
        case .queued:
            Section("Saving") {
                Label("Waiting for verified save", systemImage: "clock")
                Text(voice.status)
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                if storeError.isEmpty {
                    Button("Retry Save", systemImage: "arrow.clockwise") { voice.retrySave() }
                }
            }
        case .review:
            Section("Legacy draft") {
                Text("This draft was created before automatic saving. Edit and save it or discard it.")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                TextEditor(text: Binding(
                    get: { voice.draft?.transcript ?? "" },
                    set: { voice.edit($0) }
                ))
                .frame(minHeight: 150)
                .accessibilityLabel("Transcript")
                Button(saveLabel(draft)) { voice.save() }
                    .disabled(voice.busy || !voice.error.isEmpty || draft.transcript.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }
            discardSection
        case .failed:
            Section("Recording kept") {
                if !voice.error.isEmpty {
                    Text(voice.error)
                        .foregroundStyle(.red)
                }
                Text(voice.status)
                    .foregroundStyle(.secondary)
                if draft.destination == .memo {
                    if voice.hasAudio {
                        Button("Retry Saving Recording", systemImage: "arrow.clockwise") {
                            voice.retryMemo()
                        }
                        .disabled(voice.busy)
                    }
                } else if !voice.modelCached {
                    Button("Open Voice Settings") { openSettings() }
                } else if voice.hasAudio {
                    Button("Retry Transcription", systemImage: "arrow.clockwise") {
                        voice.transcribe()
                    }
                    .disabled(voice.busy)
                }
            }
            discardSection
        case .ready:
            Section("Unfinished draft") {
                Text("This draft has no recording. Discard it to capture again.")
                    .foregroundStyle(.secondary)
            }
            discardSection
        case .recording:
            Section("Recording needs recovery") {
                if !voice.error.isEmpty {
                    Text(voice.error)
                        .foregroundStyle(.red)
                    Button("Retry Recovery") { voice.reconcile() }
                } else {
                    Text("Finish or cancel the current recording before recovering this draft.")
                        .foregroundStyle(.secondary)
                }
            }
            discardSection
        }
    }

    private var discardSection: some View {
        Section {
            Button("Discard Draft", role: .destructive) {
                confirmDiscard = true
            }
            .disabled(voice.busy || voice.isRecording)
        }
    }

    private func conflictMessage(_ draft: VoiceDraft) -> String {
        if draft.destination == .memo {
            return "The memo recording could not be saved to Recordings. Retry or discard this draft."
        }
        if draft.destination == .reminder {
            return "The reminder could not be created. Include a title alongside any date. Copy the transcript or discard this draft."
        }
        return "The note changed or was deleted. The transcript was not appended. Copy it or discard this draft."
    }

    private func saveLabel(_ draft: VoiceDraft) -> String {
        switch draft.destination {
        case .reminder: "Save Reminder"
        case .note: "Save Note"
        case .appendToNote: "Append to Note"
        case .memo: "Save Recording"
        }
    }
}
