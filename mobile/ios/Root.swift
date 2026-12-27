import EffectSwiftUI
import SwiftUI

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

private struct RootView: View {
    let data: AppData
    let send: Send
    @State private var tab = Tab.reminders
    @State private var notesPath: [String] = []
    @State private var compose = false
    @StateObject private var voice = VoiceCapture.shared
    @State private var showingVoice = false

    var body: some View {
        TabView(selection: $tab) {
            SwiftUI.Tab("Reminders", systemImage: "list.bullet", value: Tab.reminders) {
                RemindersHome(data: data, send: send, openNote: openNote, compose: $compose, voice: { openVoice(.reminder) })
                    .tint(.blue)
            }
            SwiftUI.Tab("Notes", systemImage: "note.text", value: Tab.notes) {
                NotesHome(data: data, send: send, path: $notesPath, voice: { openVoice(.note) }, appendVoice: { target in
                    voice.open(.appendToNote, target: target)
                    showingVoice = true
                })
                    .tint(.notesYellow)
            }
        }
        .sheet(isPresented: $showingVoice) {
            VoiceComposer(voice: voice, storeError: data.error, canReload: data.canReloadVoice) {
                send(AppEvent(_tag: "ReloadVoice"))
            }
        }
        .onChange(of: data.loaded, initial: true) { capture() }
        .onChange(of: data.captureRetry) { capture() }
        .onReceive(NotificationCenter.default.publisher(for: CaptureInbox.changed)) { _ in capture() }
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
        .overlay(alignment: .top) {
            if !data.error.isEmpty {
                Text(data.error).font(.footnote).padding(8).background(.red.opacity(0.9), in: .capsule)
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

    private func openVoice(_ destination: VoiceDestination) {
        voice.open(destination)
        showingVoice = true
    }

    private func openNote(_ id: String) {
        tab = .notes
        notesPath = [id]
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
