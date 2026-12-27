import SwiftUI

struct VoiceButton: View {
    let action: @MainActor () -> Void

    var body: some View {
        Button(action: action) {
            Image(systemName: "mic")
                .font(.title3)
                .frame(minWidth: 44, minHeight: 44)
        }
        .buttonStyle(.glass)
        .buttonBorderShape(.circle)
        .accessibilityLabel("Voice capture")
    }
}

struct VoiceComposer: View {
    @ObservedObject var voice: VoiceCapture
    let storeError: String
    let canReload: Bool
    let reload: @MainActor () -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var confirmDiscard = false
    @State private var showCredits = false

    var body: some View {
        NavigationStack {
            Form {
                if let draft = voice.draft {
                    Section(draft.destination == .reminder ? "Reminder" : "Note") {
                        if draft.destination == .appendToNote, let target = draft.target {
                            Text("Append to \(noteTitle(target))")
                                .font(.headline)
                        }
                        if draft.phase == .review {
                            TextEditor(text: Binding(
                                get: { voice.draft?.transcript ?? "" },
                                set: { voice.edit($0) }
                            ))
                            .frame(minHeight: 160)
                            .accessibilityLabel("Transcript")
                            if draft.destination == .reminder {
                                Text("Dates and repeat phrases are interpreted when saved.")
                                    .font(.footnote)
                                    .foregroundStyle(.secondary)
                            }
                            Button(saveLabel(draft)) {
                                voice.save()
                            }
                            .disabled(voice.busy || !voice.error.isEmpty || draft.transcript.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                        } else if draft.phase == .conflict {
                            Text(draft.destination == .reminder
                                ? "The reminder could not be created. Include a title alongside any date."
                                : "The note changed or was deleted. The transcript was not appended.")
                            Text(draft.transcript)
                                .textSelection(.enabled)
                                .accessibilityLabel("Transcript")
                                .accessibilityValue(draft.transcript)
                        } else if draft.phase == .queued {
                            Label("Waiting for verified save", systemImage: "clock")
                            if storeError.isEmpty {
                                Button("Retry Save", systemImage: "arrow.clockwise") { voice.retrySave() }
                            } else if canReload {
                                Button("Reload Saved Data and Retry", systemImage: "arrow.clockwise") { reload() }
                            }
                        } else if draft.phase == .recording {
                            Button("Stop Recording", systemImage: "stop.fill") { voice.stop() }
                                .disabled(!voice.isRecording)
                        } else {
                            if !voice.prepared {
                                Button(voice.modelCached ? "Prepare Model" : "Download Model", systemImage: "arrow.down.circle") {
                                    voice.prepare()
                                }
                                .disabled(voice.busy)
                            } else if voice.hasAudio {
                                Button("Retry Transcription", systemImage: "arrow.clockwise") { voice.transcribe() }
                                    .disabled(voice.busy)
                            } else {
                                Button("Record", systemImage: "mic.fill") { voice.record() }
                                    .disabled(voice.busy)
                            }
                            Text("English transcription runs on this device. The first model download is large.")
                                .font(.footnote)
                                .foregroundStyle(.secondary)
                        }
                    }
                    if draft.phase != .queued {
                        Section {
                            Button("Discard Draft", role: .destructive) { confirmDiscard = true }
                                .disabled(voice.busy || voice.isRecording)
                        }
                    }
                } else if voice.error.isEmpty {
                    Text(voice.status.isEmpty ? "No voice draft." : voice.status)
                }
                if voice.busy {
                    Section {
                        if voice.downloading {
                            ProgressView(voice.status, value: voice.progress)
                        } else {
                            ProgressView(voice.status)
                        }
                    }
                } else if !voice.status.isEmpty && voice.draft != nil {
                    Section { Text(voice.status).foregroundStyle(.secondary) }
                }
                if !voice.error.isEmpty {
                    Section {
                        Text(voice.error).foregroundStyle(.red)
                        Button("Retry Recovery") { voice.reconcile() }
                    }
                }
                if !storeError.isEmpty {
                    Section {
                        if storeError.hasPrefix("Voice note") {
                            Text("The note changed or was deleted. The voice draft remains on this device.")
                        } else {
                            Text("The save needs attention. Pending voice captures remain on this device.")
                            Text(canReload
                                ? "Reloading retries the retained voice capture without replacing newer saved data."
                                : "Other unsaved changes will not be discarded. Keep the app open until they can be saved.")
                                .font(.footnote)
                                .foregroundStyle(.secondary)
                        }
                    }
                }
                Section {
                    Button("About Voice", systemImage: "info.circle") { showCredits = true }
                    Text("Hex · Parakeet · English · On device")
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                }
            }
            .navigationTitle("Voice Capture")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Close") { dismiss() }
                }
            }
            .confirmationDialog("Discard this voice draft and its recording?", isPresented: $confirmDiscard, titleVisibility: .visible) {
                Button("Discard Draft", role: .destructive) {
                    voice.discard()
                    if voice.draft == nil { dismiss() }
                }
                Button("Cancel", role: .cancel) {}
            }
            .sheet(isPresented: $showCredits) { VoiceCredits() }
            .onAppear { voice.reconcile() }
            .onDisappear { voice.suspend() }
        }
    }

    private func saveLabel(_ draft: VoiceDraft) -> String {
        switch draft.destination {
        case .reminder: "Save Reminder"
        case .note: "Save Note"
        case .appendToNote: "Append to \(draft.target.map(noteTitle) ?? "Note")"
        }
    }

    private func noteTitle(_ target: VoiceNoteTarget) -> String {
        let title = target.title.trimmingCharacters(in: .whitespacesAndNewlines)
        if !title.isEmpty { return title }
        return target.body.split(separator: "\n").first.map(String.init) ?? "Untitled Note"
    }
}

private struct VoiceCredits: View {
    @Environment(\.dismiss) private var dismiss

    private var notices: String {
        guard let url = Bundle.main.url(forResource: "VoiceNotices", withExtension: "txt"),
              let text = try? String(contentsOf: url, encoding: .utf8)
        else { return "Voice notices are unavailable." }
        return text
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                Text(notices)
                    .font(.body)
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding()
            }
            .navigationTitle("About Voice")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }
                }
            }
        }
    }
}
