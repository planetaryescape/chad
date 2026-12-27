import SwiftUI

struct RecordingCloudSettings: View {
    @ObservedObject private var cloud = RecordingCloud.shared
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            Form {
                Section("Private recording backup") {
                    Text("Original audio stays on this phone and is backed up to your private cloud account after you connect.")
                    Text("Recordings are not sent to a transcription provider.")
                        .foregroundStyle(.secondary)
                    if !cloud.configured {
                        Text("Cloud backup is not configured in this build.")
                    } else if cloud.connected {
                        Label("Connected", systemImage: "checkmark.shield")
                        Button("Back Up Now") {
                            Task { await cloud.syncNow() }
                        }
                        .disabled(cloud.busy)
                        Button("Revoke This Phone's Access", role: .destructive) {
                            cloud.disconnect()
                        }
                        .disabled(cloud.busy)
                    } else {
                        Button("Connect Private Backup") { cloud.connect() }
                            .disabled(cloud.busy)
                    }
                }
                if !cloud.pairingCode.isEmpty {
                    Section("Connection code") {
                        Text(cloud.pairingCode)
                            .font(.title2.monospaced())
                        Text("Check this code against the approval page before authorizing this phone.")
                    }
                }
                if cloud.busy || !cloud.status.isEmpty {
                    Section("Status") {
                        if cloud.busy { ProgressView() }
                        if !cloud.status.isEmpty { Text(cloud.status) }
                    }
                }
                Section("Storage") {
                    Text("A recording is marked backed up only after the cloud verifies the original file. Local originals are never removed after upload.")
                    Text("Uploads run while Chad is open and retry when you return. Recordings over 64 MiB remain local until larger uploads are supported.")
                        .foregroundStyle(.secondary)
                }
            }
            .navigationTitle("Recording Backup")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }
                }
            }
            .onAppear { cloud.resume() }
        }
    }
}
