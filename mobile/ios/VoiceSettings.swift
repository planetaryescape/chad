import SwiftUI
import UIKit

struct VoiceSettings: View {
    @ObservedObject var voice: VoiceCapture
    @Environment(\.dismiss) private var dismiss
    @State private var showingCredits = false

    private var isPreparingModel: Bool {
        voice.downloading
            || (voice.busy && (voice.status.hasPrefix("Preparing") || voice.status.hasPrefix("Downloading")))
    }

    var body: some View {
        NavigationStack {
            Form {
                WorkspaceSyncSection()

                Section("Speech model") {
                    LabeledContent("Language", value: "English")
                    if isPreparingModel {
                        if voice.downloading {
                            ProgressView(value: min(1, max(0, voice.progress)))
                        } else {
                            ProgressView()
                        }
                        Text(voice.status)
                            .font(.footnote)
                            .foregroundStyle(.secondary)
                    } else if voice.modelCached {
                        Label(
                            voice.prepared ? "Ready" : "Downloaded",
                            systemImage: "checkmark.circle.fill"
                        )
                        .foregroundStyle(.secondary)
                        if !voice.prepared {
                            Text("The model loads on this phone when your first recording ends.")
                                .font(.footnote)
                                .foregroundStyle(.secondary)
                        }
                    } else if voice.busy {
                        ProgressView()
                    } else {
                        Button("Download English Model") {
                            voice.prepare()
                        }
                    }
                    Text("Voice memos save audio only and do not need the speech model.")
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                }

                Section("Microphone") {
                    LabeledContent("Access", value: voice.microphoneReady ? "Allowed" : "Not allowed")
                    if !voice.microphoneReady {
                        Button("Allow Microphone") {
                            voice.requestMicrophoneAccess()
                        }
                        .disabled(voice.busy)
                        Button("Open Microphone Settings") {
                            if let url = URL(string: UIApplication.openSettingsURLString) {
                                UIApplication.shared.open(url)
                            }
                        }
                    }
                }

                Section("Privacy") {
                    Text("Recordings and transcripts stay on this phone by default. Cloud backup is not set up.")
                    Text("Microphone access is used only while recording.")
                }

                Section("About Voice") {
                    Text("Hex · Parakeet · English · On device")
                        .foregroundStyle(.secondary)
                    Button("Voice Notices") {
                        showingCredits = true
                    }
                }

                if !voice.error.isEmpty {
                    Section("Status") {
                        Text(voice.error)
                            .foregroundStyle(.red)
                    }
                }
            }
            .navigationTitle("Settings")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }
                }
            }
        }
        .sheet(isPresented: $showingCredits) {
            VoiceCredits()
        }
    }
}

struct VoiceCredits: View {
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
            .navigationTitle("Voice Notices")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }
                }
            }
        }
    }
}
