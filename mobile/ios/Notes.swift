import SwiftUI

extension Color {
    static let notesYellow = Color(red: 0.87, green: 0.65, blue: 0.0)
}

extension ShapeStyle where Self == Color {
    static var notesYellow: Color { Color.notesYellow }
}

enum NotesRoute: Hashable {
    case note(String)
    case recording(String)
}

struct NotesHome: View {
    let data: AppData
    let send: Send
    @Binding var path: [NotesRoute]
    @ObservedObject var voice: VoiceCapture
    let voiceActions: VoiceActions
    let voiceHoldOwner: UUID?
    let voiceLocked: Bool
    @ObservedObject private var library = RecordingLibrary.shared
    @State private var query = ""
    @State private var showCloudSettings = false

    private var canStartMemo: Bool {
        voice.draft == nil && !voice.busy && !voice.isRecording && voiceHoldOwner == nil
    }

    private var matches: [Note] {
        guard !query.isEmpty else { return data.notes }
        return data.notes.filter {
            $0.title.localizedCaseInsensitiveContains(query) || $0.body.localizedCaseInsensitiveContains(query)
        }
    }

    private var groups: [(name: String, notes: [Note])] {
        matches.reduce(into: []) { result, note in
            if result.last?.name == note.section {
                result[result.count - 1].notes.append(note)
            } else {
                result.append((note.section, [note]))
            }
        }
    }

    var body: some View {
        NavigationStack(path: $path) {
            List {
                recordingsSection
                ForEach(groups, id: \.name) { group in
                    Section {
                        ForEach(group.notes) { note in row(note) }
                    } header: {
                        Text(group.name).font(.title3.bold()).foregroundStyle(.primary)
                    }
                }
            }
            .listStyle(.insetGrouped)
            .overlay {
                if data.notes.isEmpty, library.recordings.isEmpty {
                    Text("No Notes").foregroundStyle(.secondary)
                }
            }
            .searchable(text: $query, placement: .navigationBarDrawer(displayMode: .always))
            .navigationTitle("Notes")
            .navigationSubtitle("\(data.notes.count) Notes")
            .safeAreaInset(edge: .bottom) { bottomBar }
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    VoiceSettingsButton(action: voiceActions.openSettings)
                }
            }
            .navigationDestination(for: NotesRoute.self) { route in
                switch route {
                case .note(let id):
                    NoteEditor(
                        id: id,
                        data: data,
                        send: send,
                        voice: voice,
                        voiceActions: voiceActions,
                        voiceHoldOwner: voiceHoldOwner,
                        voiceLocked: voiceLocked
                    )
                case .recording(let id):
                    RecordingDetailView(recordingID: id, library: library, voice: voice)
                }
            }
            .onAppear { library.refresh() }
            .onReceive(NotificationCenter.default.publisher(for: CaptureInbox.changed)) { _ in
                library.refresh()
            }
            .sheet(isPresented: $showCloudSettings) {
                RecordingCloudSettings()
            }
        }
    }

    @ViewBuilder
    private var recordingsSection: some View {
        Section {
            if !library.error.isEmpty {
                Label(library.error, systemImage: "exclamationmark.triangle.fill")
                    .font(.footnote)
                    .foregroundStyle(.red)
            }
            if library.recordings.isEmpty {
                Text("No Recordings").foregroundStyle(.secondary)
            } else {
                ForEach(library.recordings) { recording in
                    NavigationLink(value: NotesRoute.recording(recording.id)) {
                        RecordingRow(recording: recording)
                    }
                }
            }
        } header: {
            HStack {
                Text("Recordings")
                    .font(.title3.bold())
                    .foregroundStyle(.primary)
                    .textCase(nil)
                Spacer()
                Button {
                    showCloudSettings = true
                } label: {
                    Label("Backup", systemImage: "icloud")
                        .labelStyle(.titleAndIcon)
                }
                .font(.footnote.weight(.medium))
                .buttonStyle(.borderless)
                .accessibilityLabel("Recording Backup")
            }
        }
    }

    private var bottomBar: some View {
        VStack(alignment: .trailing, spacing: 8) {
            VoiceInlineFeedback(voice: voice, isLocked: voiceLocked)
            HStack(spacing: 8) {
                Spacer()
                Button {
                    voiceActions.startMemo()
                } label: {
                    Label("Record Audio", systemImage: "record.circle")
                        .labelStyle(.titleAndIcon)
                }
                .font(.subheadline.weight(.medium))
                .buttonStyle(.glass)
                .disabled(!canStartMemo)
                .accessibilityLabel("Record Audio")
                NoteVoiceHold(
                    voice: voice,
                    actions: voiceActions,
                    activeOwner: voiceHoldOwner,
                    isLocked: voiceLocked
                )
                Button("New Note", systemImage: "square.and.pencil") {
                    let id = newID()
                    send(AppEvent(_tag: "AddNote", id: id))
                    path = [.note(id)]
                }
                .labelStyle(.iconOnly)
                .font(.title2)
                .buttonStyle(.glass)
            }
        }
        .padding(.horizontal)
        .padding(.bottom, 8)
    }

    private func row(_ note: Note) -> some View {
        NavigationLink(value: NotesRoute.note(note.id)) {
            VStack(alignment: .leading, spacing: 3) {
                Text(note.displayTitle).font(.headline).lineLimit(1)
                HStack(spacing: 8) {
                    Text(note.date)
                    Text(note.body.isEmpty ? "No additional text" : note.body.replacingOccurrences(of: "\n", with: " "))
                        .foregroundStyle(.secondary)
                }
                .font(.subheadline)
                .lineLimit(1)
            }
        }
        .swipeActions {
            Button("Delete", systemImage: "trash", role: .destructive) {
                send(AppEvent(_tag: "DeleteNote", id: note.id))
            }
        }
    }
}

private struct NoteEditor: View {
    private enum Field: Hashable { case title, body }

    let id: String
    let data: AppData
    let send: Send
    @ObservedObject var voice: VoiceCapture
    let voiceActions: VoiceActions
    let voiceHoldOwner: UUID?
    let voiceLocked: Bool
    @State private var title = ""
    @State private var text = ""
    @State private var loaded = false
    @State private var saved = ["", ""]
    @FocusState private var focus: Field?
    @Environment(\.dismiss) private var dismiss

    private var note: Note? { data.notes.first { $0.id == id } }
    private var appendInProgress: Bool {
        guard let draft = voice.draft,
              draft.destination == .appendToNote,
              draft.target?.id == id,
              draft.phase != .conflict
        else { return false }
        switch draft.phase {
        case .recording, .queued:
            return true
        case .ready, .review:
            return draft.submission != nil
        case .conflict, .failed:
            return false
        }
    }
    private var linked: [Reminder] { data.reminders.filter { $0.noteId == id } }
    private var linkable: [Reminder] { Array(data.reminders.filter { $0.noteId == nil }.prefix(15)) }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            TextField("Title", text: $title, axis: .vertical)
                .font(.title.bold())
                .focused($focus, equals: .title)
                .disabled(appendInProgress)
                .padding(.horizontal)
            ForEach(linked) { reminder in chip(reminder) }
            TextEditor(text: $text)
                .focused($focus, equals: .body)
                .disabled(appendInProgress)
                .padding(.horizontal, 11)
        }
        .navigationBarTitleDisplayMode(.inline)
        .toolbar(.hidden, for: .tabBar)
        .safeAreaInset(edge: .bottom, alignment: .trailing) {
            VoiceInlineFeedback(voice: voice, isLocked: voiceLocked)
                .padding(.trailing, 16)
                .padding(.bottom, 8)
        }
        .toolbar {
            ToolbarItemGroup(placement: .topBarTrailing) {
                NoteAppendVoiceHold(
                    voice: voice,
                    actions: voiceActions,
                    activeOwner: voiceHoldOwner,
                    isLocked: voiceLocked,
                    target: {
                        flush()
                        return VoiceNoteTarget(id: id, title: title, body: text)
                    }
                )
                Menu("Remind Me", systemImage: "bell") {
                    Section("Remind me about this note") {
                        ForEach(Slot.allCases, id: \.self) { slot in
                            Button(slot.title) {
                                flush()
                                send(AppEvent(_tag: "RemindFromNote", id: newID(), noteId: id, slot: slot.rawValue))
                            }
                        }
                    }
                }
                Menu("More", systemImage: "ellipsis") {
                    Menu("Link Reminder", systemImage: "link") {
                        ForEach(linkable) { reminder in
                            Button(reminder.title) { send(AppEvent(_tag: "Link", id: reminder.id, noteId: id)) }
                        }
                    }
                    Button("Delete Note", systemImage: "trash", role: .destructive) {
                        loaded = false
                        send(AppEvent(_tag: "DeleteNote", id: id))
                        dismiss()
                    }
                }
                if focus != nil {
                    Button("Done", systemImage: "checkmark") { focus = nil }
                        .buttonStyle(.glassProminent)
                }
            }
        }
        .onAppear { load() }
        .onChange(of: note) { previous, current in
            refresh(previous: previous, current: current)
        }
        .onChange(of: appendInProgress) { _, active in
            if active { focus = nil }
        }
        .task(id: [title, text]) {
            try? await Task.sleep(for: .milliseconds(500))
            if !Task.isCancelled { flush() }
        }
        .onDisappear { leave() }
    }

    private func chip(_ reminder: Reminder) -> some View {
        HStack(spacing: 8) {
            Button { send(AppEvent(_tag: "Toggle", id: reminder.id)) } label: {
                Image(systemName: "circle").foregroundStyle(.secondary)
            }
            .accessibilityLabel("Mark \(reminder.title) done")
            Text(reminder.title).lineLimit(1)
            Spacer(minLength: 4)
            Text(reminder.detail).foregroundStyle(reminder.late ? Color.red : Color.secondary)
        }
        .font(.subheadline)
        .padding(10)
        .background(Color(.secondarySystemBackground), in: .rect(cornerRadius: 12))
        .padding(.horizontal)
        .padding(.top, 8)
        .contextMenu {
            Button("Unlink", systemImage: "link.badge.plus") { send(AppEvent(_tag: "Link", id: reminder.id)) }
        }
    }

    private func load() {
        guard !loaded, let note else { return }
        title = note.title
        text = note.body
        saved = [note.title, note.body]
        loaded = true
        guard note.body.isEmpty else { return }
        let empty: Field = note.title.isEmpty ? .title : .body
        Task {
            try? await Task.sleep(for: .milliseconds(600))
            focus = empty
        }
    }

    private func refresh(previous: Note?, current: Note?) {
        guard let current else { return }
        guard loaded else {
            load()
            return
        }
        let local = [title, text]
        let canonical = [current.title, current.body]
        let matchesPrevious = previous.map { local == [$0.title, $0.body] } ?? false
        guard matchesPrevious || local == canonical else { return }
        title = current.title
        text = current.body
        saved = canonical
    }

    private func flush() {
        guard !appendInProgress, loaded, saved != [title, text] else { return }
        let previous = saved
        saved = [title, text]
        send(AppEvent(_tag: "EditNote", id: id, title: title, body: text, expectedTitle: previous[0], expectedBody: previous[1]))
    }

    private func leave() {
        guard loaded, !appendInProgress else { return }
        if title.isEmpty && text.isEmpty {
            send(AppEvent(_tag: "DeleteNote", id: id, onlyIfEmpty: true))
        } else {
            flush()
        }
    }
}


private struct NoteVoiceHold: View {
    @ObservedObject var voice: VoiceCapture
    let actions: VoiceActions
    let activeOwner: UUID?
    let isLocked: Bool
    @State private var owner = UUID()

    private var isHolding: Bool { activeOwner == owner }
    private var isLockedHold: Bool { isHolding && isLocked }

    var body: some View {
        VoiceHoldButton(
            accessibilityLabel: "Hold to record a note",
            canStart: voice.draft == nil && !voice.busy && !isHolding,
            isActive: isHolding,
            isLocked: isLockedHold,
            begin: { actions.begin(owner, .note, nil) },
            end: { actions.end(owner) },
            cancel: { actions.cancel(owner) },
            lock: { actions.lock(owner) },
            accessibleToggle: {
                if isHolding {
                    actions.end(owner)
                } else {
                    _ = actions.begin(owner, .note, nil)
                }
            }
        )
    }
}

private struct NoteAppendVoiceHold: View {
    @ObservedObject var voice: VoiceCapture
    let actions: VoiceActions
    let activeOwner: UUID?
    let isLocked: Bool
    let target: @MainActor () -> VoiceNoteTarget
    @State private var owner = UUID()

    private var isHolding: Bool { activeOwner == owner }
    private var isLockedHold: Bool { isHolding && isLocked }

    var body: some View {
        VoiceHoldButton(
            accessibilityLabel: "Hold to append to this note",
            canStart: voice.draft == nil && !voice.busy && !isHolding,
            isActive: isHolding,
            isLocked: isLockedHold,
            begin: {
                actions.begin(owner, .appendToNote, target())
            },
            end: { actions.end(owner) },
            cancel: { actions.cancel(owner) },
            lock: { actions.lock(owner) },
            accessibleToggle: {
                if isHolding {
                    actions.end(owner)
                } else {
                    _ = actions.begin(owner, .appendToNote, target())
                }
            }
        )
    }
}
