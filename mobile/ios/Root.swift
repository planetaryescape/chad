import EffectSwiftUI
import SwiftUI
import UIKit

struct Reminder: Decodable, Identifiable, Equatable {
    let id: String
    let title: String
    let detail: String
    let late: Bool
    let done: Bool
    let due: Double?
    let `repeat`: String?
    let noteId: String?
    let today: String?
    let day: String?
    let month: String?
}

struct Note: Decodable, Identifiable, Equatable {
    let id: String
    let title: String
    let body: String
    let section: String
    let date: String

    var displayTitle: String {
        if !title.isEmpty { return title }
        return body.split(separator: "\n").first.map(String.init) ?? "New Note"
    }
}

struct AppData: Decodable {
    let reminders: [Reminder]
    let completed: [Reminder]
    let notes: [Note]
    let error: String
    let loaded: Bool
    let canReloadVoice: Bool
    let captureRetry: Int
}

/// Mirrors the `Message` cases in src/app.ts. Nil fields are left out of the JSON.
struct AppEvent: Encodable {
    let _tag: String
    var id: String?
    var noteId: String?
    var title: String?
    var body: String?
    var expectedTitle: String?
    var expectedBody: String?
    var slot: String?
    var until: String?
    var due: Double?
    var `repeat`: String?
    var onlyIfEmpty: Bool?
}

typealias Send = @MainActor (AppEvent) -> Void

enum Slot: String, CaseIterable {
    case next, tonight, tomorrow, weekend, whenever

    var title: String {
        switch self {
        case .next: "Soon"
        case .tonight: "Tonight"
        case .tomorrow: "Tomorrow"
        case .weekend: "Weekend"
        case .whenever: "No date"
        }
    }
}

func newID() -> String { UUID().uuidString.lowercased() }

func sections(_ reminders: [Reminder], by key: (Reminder) -> String) -> [(name: String, rows: [Reminder])] {
    var order: [String] = []
    var groups: [String: [Reminder]] = [:]
    for reminder in reminders {
        let name = key(reminder)
        if groups[name] == nil { order.append(name) }
        groups[name, default: []].append(reminder)
    }
    return order.map { ($0, groups[$0] ?? []) }
}

private enum Tab: Hashable { case reminders, notes }

private enum VoiceSheet: String, Identifiable, Equatable {
    case settings, recovery
    var id: String { rawValue }
}

private struct VoiceHoldSession: Equatable {
    let owner: UUID
    let draftID: String
    let context: VoiceHoldContext
    var locked: Bool
}

private struct RootView: View {
    let data: AppData
    let send: Send
    @State private var tab = Tab.reminders
    @State private var notesPath: [NotesRoute] = []
    @State private var compose = false
    @StateObject private var voice = VoiceCapture.shared
    @State private var activeSheet: VoiceSheet?
    @State private var voiceHold: VoiceHoldSession?
    @Environment(\.scenePhase) private var scenePhase

    var body: some View {
        TabView(selection: $tab) {
            SwiftUI.Tab("Reminders", systemImage: "list.bullet", value: Tab.reminders) {
                RemindersHome(
                    data: data,
                    send: send,
                    openNote: openNote,
                    compose: $compose,
                    voice: voice,
                    voiceActions: voiceActions,
                    voiceHoldOwner: voiceHold?.owner,
                    voiceLocked: voiceHold?.locked ?? false
                )
                    .tint(.blue)
            }
            SwiftUI.Tab("Notes", systemImage: "note.text", value: Tab.notes) {
                NotesHome(
                    data: data,
                    send: send,
                    path: $notesPath,
                    voice: voice,
                    voiceActions: voiceActions,
                    voiceHoldOwner: voiceHold?.owner,
                    voiceLocked: voiceHold?.locked ?? false
                )
                    .tint(.notesYellow)
            }
        }
        .safeAreaInset(edge: .bottom, spacing: 0) {
            if let hold = voiceHold, hold.locked {
                LockedVoiceBar(voice: voice, context: hold.context) {
                    endVoice(hold.owner)
                }
            }
        }
        .sheet(item: $activeSheet) { sheet in
            switch sheet {
            case .settings:
                VoiceSettings(voice: voice)
            case .recovery:
                VoiceComposer(
                    voice: voice,
                    storeError: data.error,
                    canReload: data.canReloadVoice,
                    reload: { send(AppEvent(_tag: "ReloadVoice")) },
                    openSettings: { activeSheet = .settings }
                )
            }
        }
        .onChange(of: data.loaded, initial: true) { capture() }
        .onChange(of: data.captureRetry) { capture() }
        .onReceive(NotificationCenter.default.publisher(for: CaptureInbox.changed)) { _ in capture() }
        .onReceive(NotificationCenter.default.publisher(for: UIApplication.willResignActiveNotification)) { _ in
            cancelUnlockedVoice()
        }
        .onChange(of: data.error, initial: true) { _, error in
            if !error.isEmpty {
                let save = error.hasPrefix("Not saved") || error.hasPrefix("Saved, but")
                Telemetry.failure(save ? "app.save" : "app.load")
            }
        }
        .onChange(of: data.reminders.count) {
            Telemetry.gauge("reminders.open", data.reminders.count)
            Telemetry.gauge("reminders.overdue", data.reminders.filter(\.late).count)
        }
        .task {
            RecordingLibrary.shared.refresh()
            RecordingCloud.shared.resume()
        }
        .onChange(of: scenePhase) { _, phase in
            if phase == .background {
                if hasLockedActiveRecording {
                    return
                }
                cancelActiveVoice()
                voice.suspend()
            } else if phase == .active {
                capture()
                RecordingCloud.shared.resume()
            }
        }
        .onChange(of: tab) { _, _ in cancelUnlockedVoice() }
        .onChange(of: activeSheet) { _, sheet in
            if sheet != nil { cancelUnlockedVoice() }
        }
        .onChange(of: voice.isRecording) { _, recording in
            if recording {
                UIImpactFeedbackGenerator(style: .medium).impactOccurred()
            }
        }
        .onChange(of: voice.draft) { _, _ in
            clearFinishedHold()
        }
        .onChange(of: voice.error) { _, _ in clearFinishedHold() }
        .onChange(of: voice.status) { _, status in
            if status.hasPrefix("Saved") {
                UINotificationFeedbackGenerator().notificationOccurred(.success)
            }
        }
        .overlay(alignment: .top) {
            VStack(spacing: 6) {
                if !data.error.isEmpty {
                    Text(data.error).font(.footnote).padding(8).background(.red.opacity(0.9), in: .capsule)
                }
                if let recoveryLabel {
                    Button { activeSheet = .recovery } label: {
                        Label(recoveryLabel, systemImage: "exclamationmark.circle.fill")
                            .font(.footnote.weight(.semibold))
                            .padding(.horizontal, 12)
                            .padding(.vertical, 8)
                            .background(.thinMaterial, in: .capsule)
                    }
                    .buttonStyle(.plain)
                }
            }
        }
    }

    private func capture() {
        guard data.loaded else { return }
        do {
            voice.reconcile()
            for capture in try CaptureInbox.pending() {
                switch capture {
                case .openComposer:
                    tab = .reminders
                    compose = true
                    do {
                        try CaptureInbox.acknowledge(Set([capture.id]))
                    } catch {
                        Telemetry.failure("capture.ack", error)
                    }
                case let .reminder(id, text):
                    tab = .reminders
                    send(AppEvent(_tag: "Add", id: id, title: text, slot: Slot.next.rawValue))
                case let .voiceReminder(id, text):
                    send(AppEvent(_tag: "VoiceReminder", id: id, title: text, slot: Slot.next.rawValue))
                case let .voiceNote(id, title, body):
                    send(AppEvent(_tag: "CaptureNote", id: id, title: title, body: body))
                case let .voiceAppend(id, noteId, expectedTitle, expectedBody, text):
                    send(AppEvent(_tag: "AppendVoiceNote", id: id, noteId: noteId, body: text, expectedTitle: expectedTitle, expectedBody: expectedBody))
                case .voiceReceipt, .voiceDiscardReceipt, .voiceConflict:
                    voice.reconcile()
                }
            }
        } catch {
            Telemetry.failure("capture.read", error)
        }
    }

    private var voiceActions: VoiceActions {
        VoiceActions(
            begin: { owner, destination, target in beginVoice(owner, destination, target: target) },
            end: { owner in endVoice(owner) },
            cancel: { owner in cancelVoice(owner) },
            lock: { owner in lockVoice(owner) },
            startMemo: { startMemoVoice() },
            openSettings: { activeSheet = .settings }
        )
    }

    private var recoveryLabel: String? {
        guard voiceHold == nil, !voice.isRecording else { return nil }
        guard let draft = voice.draft else {
            if noDraftNeedsSettings || noDraftSetupMessage { return nil }
            return voice.error.isEmpty ? nil : "Voice needs recovery"
        }
        switch draft.phase {
        case .conflict:
            return "Voice draft could not be saved"
        case .review:
            return "Legacy voice draft needs attention"
        case .failed:
            return "Voice recording needs recovery"
        case .ready:
            return "Voice draft needs recovery"
        case .queued:
            return voice.error.isEmpty && data.error.isEmpty ? nil : "Voice save needs attention"
        case .recording:
            return voice.error.isEmpty ? nil : "Voice recording needs recovery"
        }
    }

    private var noDraftNeedsSettings: Bool {
        voice.needsSetup || voice.busy || !voice.microphoneReady
    }

    private var noDraftSetupMessage: Bool {
        let message = voice.error.lowercased()
        return message.contains("speech model")
            || message.contains("voice model")
            || message.contains("microphone")
            || message.contains("voice settings")
    }

    @MainActor private func beginVoice(_ owner: UUID, _ destination: VoiceDestination, target: VoiceNoteTarget?) -> Bool {
        guard voiceHold == nil else { return false }
        guard voice.draft == nil else {
            activeSheet = .recovery
            return false
        }
        if noDraftNeedsSettings {
            activeSheet = .settings
            return false
        }
        voice.beginHold(destination, target: target)
        guard let draft = voice.draft, draft.submission == .holding, draft.phase == .recording,
              voice.busy || voice.isRecording else {
            return false
        }
        voiceHold = VoiceHoldSession(
            owner: owner,
            draftID: draft.id,
            context: holdContext(destination, target: target),
            locked: false
        )
        return true
    }

    @MainActor private func startMemoVoice() {
        guard voiceHold == nil else { return }
        guard !voice.busy else { return }
        guard voice.draft == nil else {
            activeSheet = .recovery
            return
        }
        if voice.memoNeedsSetup {
            activeSheet = .settings
            return
        }
        voice.startMemo()
        guard let draft = voice.draft, draft.destination == .memo,
              draft.submission == .holding, draft.phase == .recording,
              voice.busy || voice.isRecording else { return }
        voiceHold = VoiceHoldSession(
            owner: UUID(),
            draftID: draft.id,
            context: .memo,
            locked: true
        )
    }

    @MainActor private func lockVoice(_ owner: UUID) {
        guard var hold = voiceHold, hold.owner == owner, !hold.locked else { return }
        hold.locked = true
        voiceHold = hold
    }

    @MainActor private func endVoice(_ owner: UUID) {
        guard let hold = voiceHold, hold.owner == owner else { return }
        voiceHold = nil
        voice.endHold()
    }

    @MainActor private func clearFinishedHold() {
        guard let hold = voiceHold else { return }
        if voice.draft?.id != hold.draftID || voice.draft?.submission != .holding ||
            (!voice.error.isEmpty && !voice.busy && !voice.isRecording) {
            voiceHold = nil
        }
    }

    @MainActor private func cancelVoice(_ owner: UUID) {
        guard let hold = voiceHold, hold.owner == owner, !hold.locked else { return }
        voiceHold = nil
        voice.cancelHold()
    }

    @MainActor private func cancelUnlockedVoice() {
        guard let hold = voiceHold, !hold.locked else { return }
        voiceHold = nil
        voice.cancelHold()
    }

    @MainActor private func cancelActiveVoice() {
        guard voiceHold != nil else { return }
        voiceHold = nil
        voice.cancelHold()
    }

    private var hasLockedActiveRecording: Bool {
        guard let hold = voiceHold, hold.locked, let draft = voice.draft,
              draft.id == hold.draftID, draft.submission == .holding,
              draft.phase == .recording
        else { return false }
        return voice.isRecording || voice.busy
    }

    private func holdContext(_ destination: VoiceDestination, target: VoiceNoteTarget?) -> VoiceHoldContext {
        switch destination {
        case .reminder: .reminder
        case .note: .note
        case .appendToNote: .append(noteID: target?.id ?? "")
        case .memo: .memo
        }
    }

    private func openNote(_ id: String) {
        tab = .notes
        notesPath = [.note(id)]
    }
}

enum Root {
    @MainActor static let registration = NativeViewRegistration(name: "Root") {
        (data: AppData, emit: @escaping Send) in
        RootView(data: data) { event in
            let late = data.reminders.first { $0.id == event.id }?.late ?? false
            Telemetry.count("app.event", ["event": event._tag, "late": late])
            emit(event)
        }
    }
}
