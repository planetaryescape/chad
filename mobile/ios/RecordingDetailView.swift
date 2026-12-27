import AVFAudio
import SwiftUI

extension RecordingKind {
    var title: String {
        switch self {
        case .reminder: "Reminder Recording"
        case .note: "Note Recording"
        case .append: "Note Attachment"
        case .memo: "Voice Memo"
        }
    }

    var symbol: String {
        switch self {
        case .memo: "waveform"
        case .reminder: "list.bullet"
        case .note, .append: "note.text"
        }
    }
}

private func formattedTime(_ seconds: TimeInterval) -> String {
    let total = max(0, Int(seconds.rounded(.down)))
    return String(format: "%d:%02d", total / 60, total % 60)
}

extension Recording {
    var cloudLabel: String {
        if backup != nil { return "Backed up" }
        if backupFailure != nil { return "Kept local" }
        switch cloudState {
        case .notConfigured: return "Local only"
        case .pending: return "Waiting for backup"
        case .backedUp: return "Local only"
        }
    }
}

struct RecordingRow: View {
    let recording: Recording

    var body: some View {
        HStack(alignment: .top, spacing: 12) {
            Image(systemName: recording.kind.symbol)
                .font(.body.weight(.semibold))
                .foregroundStyle(.red)
                .frame(width: 30, height: 30)
                .background(Color.red.opacity(0.12), in: .circle)
            VStack(alignment: .leading, spacing: 3) {
                Text(recording.kind.title)
                    .font(.headline)
                    .lineLimit(1)
                HStack(spacing: 6) {
                    Text(Date(timeIntervalSince1970: recording.createdAt).formatted(date: .abbreviated, time: .shortened))
                    if let duration = recording.duration {
                        Text("·")
                        Text(formattedTime(duration)).monospacedDigit()
                    }
                    Text("·")
                    Text(recording.cloudLabel)
                }
                .font(.subheadline)
                .foregroundStyle(.secondary)
                .lineLimit(1)
                if let transcript = recording.transcript?.trimmingCharacters(in: .whitespacesAndNewlines),
                   !transcript.isEmpty {
                    Text(transcript.replacingOccurrences(of: "\n", with: " "))
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                }
            }
            Spacer(minLength: 0)
        }
        .padding(.vertical, 2)
    }
}

@MainActor
final class RecordingPlayer: NSObject, ObservableObject, AVAudioPlayerDelegate {
    @Published private(set) var currentTime: TimeInterval = 0
    @Published private(set) var duration: TimeInterval = 0
    @Published private(set) var isPlaying = false
    @Published private(set) var error = ""

    private var player: AVAudioPlayer?
    private var timer: Timer?
    private var loadedURL: URL?

    var canPlay: Bool {
        player != nil && duration > 0 && error.isEmpty
    }

    func load(url: URL) {
        if loadedURL == url, player != nil { return }
        cleanup()
        loadedURL = url
        do {
            let player = try AVAudioPlayer(contentsOf: url)
            player.delegate = self
            guard player.prepareToPlay() else {
                fail("This recording could not be prepared for playback.")
                return
            }
            self.player = player
            duration = player.duration
            currentTime = 0
            error = ""
        } catch {
            fail("This recording could not be played.")
        }
    }

    func fail(_ message: String) {
        cleanup()
        error = message
    }

    func toggle() {
        if isPlaying {
            pause()
        } else {
            play()
        }
    }

    func play() {
        guard let player else { return }
        if player.currentTime >= max(0, player.duration - 0.05) {
            player.currentTime = 0
            currentTime = 0
        }
        guard player.play() else {
            error = "Playback could not start."
            return
        }
        isPlaying = true
        startTimer()
    }

    func pause() {
        player?.pause()
        isPlaying = false
        stopTimer()
        if let player {
            currentTime = player.currentTime
        }
    }

    func seek(to time: TimeInterval) {
        guard let player else { return }
        let clamped = min(max(0, time), max(0, player.duration))
        player.currentTime = clamped
        currentTime = clamped
    }

    func cleanup() {
        stopTimer()
        player?.stop()
        player?.delegate = nil
        player = nil
        loadedURL = nil
        isPlaying = false
        currentTime = 0
        duration = 0
    }

    nonisolated func audioPlayerDidFinishPlaying(_ player: AVAudioPlayer, successfully flag: Bool) {
        Task { @MainActor [weak self] in
            guard let self else { return }
            self.isPlaying = false
            self.stopTimer()
            self.currentTime = 0
        }
    }

    private func startTimer() {
        stopTimer()
        let timer = Timer(timeInterval: 0.1, repeats: true) { [weak self] _ in
            Task { @MainActor in self?.tick() }
        }
        RunLoop.main.add(timer, forMode: .common)
        self.timer = timer
    }

    private func tick() {
        guard let player else {
            isPlaying = false
            stopTimer()
            return
        }
        currentTime = player.currentTime
        if !player.isPlaying, isPlaying {
            isPlaying = false
            currentTime = 0
            stopTimer()
        }
    }

    private func stopTimer() {
        timer?.invalidate()
        timer = nil
    }
}

struct RecordingDetailView: View {
    let recordingID: String
    @ObservedObject var library: RecordingLibrary
    @ObservedObject var voice: VoiceCapture
    @Environment(\.dismiss) private var dismiss
    @StateObject private var player = RecordingPlayer()
    @State private var confirmDelete = false
    @State private var deleteError = ""

    private var recording: Recording? {
        library.recordings.first { $0.id == recordingID }
    }

    private var playbackBlocked: Bool {
        voice.isRecording || voice.draft?.submission == .holding
    }

    var body: some View {
        Group {
            if let recording {
                content(recording)
            } else {
                ContentUnavailableView(
                    "Recording Unavailable",
                    systemImage: "waveform.slash",
                    description: Text("This recording is no longer available.")
                )
            }
        }
        .navigationTitle(recording?.kind.title ?? "Recording")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar(.hidden, for: .tabBar)
        .onAppear { loadPlayback() }
        .onChange(of: recordingID) { _, _ in loadPlayback() }
        .onChange(of: playbackBlocked) { _, blocked in
            if blocked { player.pause() }
        }
        .onDisappear { player.cleanup() }
        .confirmationDialog(
            "Delete this recording?",
            isPresented: $confirmDelete,
            titleVisibility: .visible
        ) {
            Button("Delete Recording", role: .destructive) { deleteRecording() }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("Remove from this phone. Existing cloud backups are kept.")
        }
    }

    private func content(_ recording: Recording) -> some View {
        List {
            Section("Playback") {
                playback(recording)
            }
            Section("Details") {
                LabeledContent("Type", value: recording.kind.title)
                LabeledContent("Recorded") {
                    Text(Date(timeIntervalSince1970: recording.createdAt).formatted(date: .abbreviated, time: .shortened))
                }
                if let duration = recording.duration {
                    LabeledContent("Length", value: formattedTime(duration))
                }
                LabeledContent("Storage") {
                    Text(storageText(recording))
                }
            }
            if let transcript = recording.transcript?.trimmingCharacters(in: .whitespacesAndNewlines),
               !transcript.isEmpty {
                Section("Transcript") {
                    Text(transcript)
                        .textSelection(.enabled)
                }
            }
            Section {
                Button("Delete Recording", systemImage: "trash", role: .destructive) {
                    confirmDelete = true
                }
                .disabled(voice.draft?.id == recording.id)
                if voice.draft?.id == recording.id {
                    Text("Finish saving this recording before deleting it.")
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                }
                if !deleteError.isEmpty {
                    Text(deleteError)
                        .font(.footnote)
                        .foregroundStyle(.red)
                }
            }
        }
    }

    @ViewBuilder
    private func playback(_ recording: Recording) -> some View {
        VStack(spacing: 12) {
            HStack(spacing: 14) {
                Button {
                    player.toggle()
                } label: {
                    Image(systemName: player.isPlaying ? "pause.fill" : "play.fill")
                        .font(.title3.weight(.semibold))
                        .frame(width: 40, height: 40)
                }
                .buttonStyle(.glassProminent)
                .buttonBorderShape(.circle)
                .disabled(!player.canPlay || playbackBlocked)
                .accessibilityLabel(player.isPlaying ? "Pause" : "Play")
                VStack(alignment: .leading, spacing: 2) {
                    Text(recording.kind.title)
                        .font(.headline)
                    Text(Date(timeIntervalSince1970: recording.createdAt).formatted(date: .abbreviated, time: .shortened))
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                }
                Spacer(minLength: 0)
            }
            Slider(
                value: Binding(
                    get: { player.currentTime },
                    set: { player.seek(to: $0) }
                ),
                in: 0...max(player.duration, 0.01)
            )
            .disabled(!player.canPlay || playbackBlocked || player.duration <= 0)
            .accessibilityLabel("Playback position")
            .accessibilityValue(formattedTime(player.currentTime))
            HStack {
                Text(formattedTime(player.currentTime))
                Spacer()
                Text(formattedTime(player.duration > 0 ? player.duration : (recording.duration ?? 0)))
            }
            .font(.caption.monospacedDigit())
            .foregroundStyle(.secondary)
            if playbackBlocked {
                Text("Playback is paused while recording.")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
            }
            if !player.error.isEmpty {
                Text(player.error)
                    .font(.footnote)
                    .foregroundStyle(.red)
            }
        }
        .padding(.vertical, 4)
    }

    private func storageText(_ recording: Recording) -> String {
        if let backup = recording.backup {
            let date = Date(timeIntervalSince1970: Double(backup.backedUpAt) / 1000)
            return "On this device · Backed up \(date.formatted(date: .abbreviated, time: .shortened))"
        }
        if let failure = recording.backupFailure {
            return backupFailureText(failure)
        }
        switch recording.cloudState {
        case .notConfigured:
            return "Local only · Cloud not set up"
        case .pending:
            return "On this device · Waiting to back up"
        case .backedUp:
            return "Local only · Cloud backup not confirmed"
        }
    }

    private func backupFailureText(_ failure: RecordingBackupFailure) -> String {
        switch failure {
        case .tooLarge:
            return "Kept local · Over 64 MiB cloud limit"
        case .conflict:
            return "Kept local · Cloud has a different original; neither was replaced"
        case .unavailable:
            return "Kept local · Cloud unavailable"
        case .unauthorized:
            return "Kept local · Cloud access needs attention"
        }
    }

    private func loadPlayback() {
        guard let recording else {
            player.fail("This recording is no longer available.")
            return
        }
        do {
            let url = try library.playbackURL(for: recording)
            player.load(url: url)
        } catch {
            player.fail("This recording could not be found on this device.")
        }
    }

    private func deleteRecording() {
        guard let recording, voice.draft?.id != recording.id else { return }
        player.cleanup()
        do {
            try library.delete(recording)
            dismiss()
        } catch {
            deleteError = "Deletion could not be verified. Try again to finish cleanup."
            loadPlayback()
        }
    }
}
