import SwiftUI

enum SmartList: String, CaseIterable, Hashable {
    case today, scheduled, all, completed

    var title: String {
        switch self {
        case .today: "Today"
        case .scheduled: "Scheduled"
        case .all: "All"
        case .completed: "Completed"
        }
    }

    var symbol: String {
        switch self {
        case .today: "calendar.day.timeline.left"
        case .scheduled: "calendar"
        case .all: "tray.fill"
        case .completed: "checkmark"
        }
    }

    var color: Color {
        switch self {
        case .today: .blue
        case .scheduled: .red
        case .all: Color(.darkGray)
        case .completed: .gray
        }
    }

    func rows(_ data: AppData) -> [(name: String, rows: [Reminder])] {
        switch self {
        case .today: sections(data.reminders.filter { $0.today != nil }) { $0.today ?? "" }
        case .scheduled: sections(data.reminders.filter { $0.due != nil }) { $0.day ?? "" }
        case .all: sections(data.reminders) { $0.due == nil ? "No Date" : "Scheduled" }
        case .completed: sections(data.completed) { $0.month ?? "" }
        }
    }

    func count(_ data: AppData) -> Int {
        rows(data).reduce(0) { $0 + $1.rows.count }
    }
}

struct RemindersHome: View {
    let data: AppData
    let send: Send
    let openNote: @MainActor (String) -> Void
    @Binding var compose: Bool
    @ObservedObject var voice: VoiceCapture
    let voiceActions: VoiceActions
    let voiceHoldOwner: UUID?
    let voiceLocked: Bool
    @State private var path: [SmartList] = [.today]
    @State private var query = ""
    @State private var startAdding = false

    var body: some View {
        NavigationStack(path: $path) {
            Group {
                if query.isEmpty {
                    ScrollView {
                        LazyVGrid(columns: [GridItem(.flexible(), spacing: 12), GridItem(.flexible())], spacing: 12) {
                            ForEach(SmartList.allCases, id: \.self) { list in card(list) }
                        }
                        .padding()
                    }
                    .background(Color(.systemGroupedBackground))
                    .safeAreaInset(edge: .bottom, alignment: .trailing) {
                        VStack(alignment: .trailing, spacing: 8) {
                            VoiceInlineFeedback(voice: voice, isLocked: voiceLocked)
                            HStack {
                                ReminderVoiceHold(
                                    voice: voice,
                                    actions: voiceActions,
                                    activeOwner: voiceHoldOwner,
                                    isLocked: voiceLocked
                                )
                                NewReminderButton {
                                    startAdding = true
                                    path = [.today]
                                }
                            }
                        }
                    }
                } else {
                    ReminderListView(
                        title: nil,
                        groups: sections((data.reminders + data.completed).filter {
                            $0.title.localizedCaseInsensitiveContains(query)
                        }) { $0.done ? "Completed" : "Open" },
                        data: data, send: send, openNote: openNote, canAdd: false, startAdding: .constant(false),
                        voice: voice, voiceActions: voiceActions, voiceHoldOwner: voiceHoldOwner, voiceLocked: voiceLocked
                    )
                }
            }
            .searchable(text: $query)
            .onChange(of: compose, initial: true) {
                guard compose else { return }
                compose = false
                query = ""
                startAdding = true
                path = [.today]
            }
            .navigationTitle("Reminders")
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    VoiceSettingsButton(action: voiceActions.openSettings)
                }
            }
            .navigationDestination(for: SmartList.self) { list in
                ReminderListView(
                    title: (list.title, list.color),
                    groups: list.rows(data),
                    data: data, send: send, openNote: openNote, canAdd: list != .completed, startAdding: $startAdding,
                    voice: voice, voiceActions: voiceActions, voiceHoldOwner: voiceHoldOwner, voiceLocked: voiceLocked
                )
            }
        }
    }

    private func card(_ list: SmartList) -> some View {
        Button { path = [list] } label: {
            VStack(alignment: .leading, spacing: 10) {
                HStack(alignment: .top) {
                    Image(systemName: list.symbol)
                        .font(.system(size: 17, weight: .bold))
                        .foregroundStyle(.white)
                        .frame(width: 34, height: 34)
                        .background(list.color, in: .circle)
                    Spacer()
                    if list != .completed {
                        Text("\(list.count(data))")
                            .font(.system(.title, design: .rounded).bold())
                            .foregroundStyle(.primary)
                    }
                }
                Text(list.title).font(.headline).foregroundStyle(.secondary)
            }
            .padding(14)
            .background(Color(.secondarySystemGroupedBackground), in: .rect(cornerRadius: 18))
        }
        .buttonStyle(.plain)
    }
}

private struct NewReminderButton: View {
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            Image(systemName: "plus")
                .font(.title2.weight(.semibold))
                .frame(width: 36, height: 36)
        }
        .buttonStyle(.glassProminent)
        .buttonBorderShape(.circle)
        .accessibilityLabel("New Reminder")
        .padding(.horizontal, 20)
        .padding(.bottom, 8)
    }
}

private enum Focus: Hashable {
    case row(String)
    case new
}

private struct ReminderListView: View {
    let title: (text: String, color: Color)?
    let groups: [(name: String, rows: [Reminder])]
    let data: AppData
    let send: Send
    let openNote: @MainActor (String) -> Void
    let canAdd: Bool
    @Binding var startAdding: Bool
    @ObservedObject var voice: VoiceCapture
    let voiceActions: VoiceActions
    let voiceHoldOwner: UUID?
    let voiceLocked: Bool

    @FocusState private var focus: Focus?
    @State private var adding = false
    @State private var draft = ""
    @State private var slot = Slot.next
    @State private var completing: [String: Task<Void, Never>] = [:]
    @State private var details: Reminder?

    var body: some View {
        List {
            if let title {
                Text(title.text)
                    .font(.system(.largeTitle, design: .rounded).bold())
                    .foregroundStyle(title.color)
                    .listRowSeparator(.hidden)
            }
            ForEach(groups, id: \.name) { group in
                Section {
                    ForEach(group.rows) { row($0) }
                } header: {
                    Text(group.name)
                        .font(.headline)
                        .foregroundStyle(group.name == "Overdue" ? Color.red : Color.primary)
                }
            }
        }
        .listStyle(.plain)
        .scrollDismissesKeyboard(.interactively)
        .onChange(of: focus) { old, now in
            guard old == .new, now != .new else { return }
            commitNew()
            adding = false
        }
        .task(id: startAdding) {
            guard startAdding else { return }
            do { try await Task.sleep(for: .milliseconds(600)) } catch { return }
            startAdding = false
            adding = true
        }
        .overlay {
            if groups.isEmpty && !adding {
                Text("No Reminders").foregroundStyle(.secondary)
            }
        }
        .navigationTitle("")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                VoiceSettingsButton(action: voiceActions.openSettings)
            }
            if focus != nil {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { focus = nil }
                        .fontWeight(.semibold)
                }
            }
        }
        .safeAreaInset(edge: .bottom, alignment: .trailing) {
            VStack(alignment: .trailing, spacing: 8) {
                VoiceInlineFeedback(voice: voice, isLocked: voiceLocked)
                if adding {
                    composer
                } else if canAdd && focus == nil {
                    HStack {
                        ReminderVoiceHold(
                            voice: voice,
                            actions: voiceActions,
                            activeOwner: voiceHoldOwner,
                            isLocked: voiceLocked
                        )
                        NewReminderButton { adding = true }
                    }
                } else if focus == nil {
                    ReminderVoiceHold(
                        voice: voice,
                        actions: voiceActions,
                        activeOwner: voiceHoldOwner,
                        isLocked: voiceLocked
                    )
                }
            }
        }
        .sheet(item: $details) { reminder in
            ReminderDetails(reminder: reminder, send: send, openNote: openNote)
        }
    }

    private var composer: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(alignment: .top, spacing: 12) {
                Image(systemName: "circle.dashed").font(.title2).foregroundStyle(.tertiary)
                TextField("call mom fri 6pm", text: $draft)
                    .focused($focus, equals: .new)
                    .onAppear { focus = .new }
                    .submitLabel(.next)
                    .onSubmit {
                        guard !draft.trimmingCharacters(in: .whitespaces).isEmpty else { return }
                        commitNew()
                        focus = .new
                    }
            }
            ScrollView(.horizontal) {
                HStack(spacing: 8) {
                    ForEach(Slot.allCases, id: \.self) { option in
                        Button(option.title) { slot = option }
                            .font(.footnote.weight(.medium))
                            .buttonStyle(.borderless)
                            .padding(.horizontal, 10)
                            .padding(.vertical, 6)
                            .foregroundStyle(slot == option ? Color.white : Color.primary)
                            .background(slot == option ? Color.accentColor : Color(.secondarySystemFill), in: .capsule)
                    }
                }
            }
            .scrollIndicators(.hidden)
        }
        .padding(14)
        .glassEffect(in: .rect(cornerRadius: 24))
        .padding(.horizontal, 12)
        .padding(.bottom, 8)
    }

    private func commitNew() {
        let text = draft.trimmingCharacters(in: .whitespaces)
        draft = ""
        guard !text.isEmpty else { return }
        send(AppEvent(_tag: "Add", id: newID(), title: text, slot: slot.rawValue))
        slot = .next
    }

    private func toggle(_ reminder: Reminder) {
        if let pending = completing.removeValue(forKey: reminder.id) {
            pending.cancel()
            return
        }
        if reminder.done {
            send(AppEvent(_tag: "Toggle", id: reminder.id))
            return
        }
        completing[reminder.id] = Task {
            try? await Task.sleep(for: .seconds(1.2))
            guard !Task.isCancelled else { return }
            send(AppEvent(_tag: "Toggle", id: reminder.id))
            completing[reminder.id] = nil
        }
    }

    private func openLinkedNote(_ reminder: Reminder) {
        if let noteId = reminder.noteId {
            openNote(noteId)
        } else {
            let noteId = newID()
            send(AppEvent(_tag: "NoteFromReminder", id: reminder.id, noteId: noteId))
            openNote(noteId)
        }
    }

    private func row(_ reminder: Reminder) -> some View {
        let filled = reminder.done || completing[reminder.id] != nil
        return HStack(alignment: .firstTextBaseline, spacing: 12) {
            Button { toggle(reminder) } label: {
                Image(systemName: filled ? "largecircle.fill.circle" : "circle")
                    .font(.title2)
                    .foregroundStyle(filled ? Color.accentColor : Color(.tertiaryLabel))
                    .sensoryFeedback(.success, trigger: completing[reminder.id] != nil) { _, now in now }
            }
            .buttonStyle(.borderless)
            .accessibilityLabel(filled ? "Mark \(reminder.title) not done" : "Mark \(reminder.title) done")

            VStack(alignment: .leading, spacing: 2) {
                ReminderTitle(reminder: reminder, send: send)
                    .focused($focus, equals: .row(reminder.id))
                    .foregroundStyle(filled ? Color.secondary : Color.primary)
                if !reminder.detail.isEmpty {
                    HStack(spacing: 4) {
                        Text(reminder.detail)
                        if let repeats = reminder.repeat {
                            Image(systemName: "repeat")
                            Text(repeats.capitalized)
                        }
                    }
                    .font(.subheadline)
                    .foregroundStyle(reminder.late ? Color.red : Color.secondary)
                }
                if reminder.noteId != nil {
                    Button { openLinkedNote(reminder) } label: {
                        HStack(spacing: 4) {
                            Image(systemName: "note.text")
                            Text("Note")
                        }
                            .font(.caption)
                            .padding(.horizontal, 8)
                            .padding(.vertical, 3)
                            .background(Color(.secondarySystemFill), in: .capsule)
                    }
                    .buttonStyle(.borderless)
                    .tint(.secondary)
                }
            }
            Spacer(minLength: 0)
            if focus == .row(reminder.id) {
                Button("Details", systemImage: "info.circle") {
                    focus = nil
                    details = reminder
                }
                .labelStyle(.iconOnly)
                .font(.title3)
                .buttonStyle(.borderless)
            }
        }
        .swipeActions(edge: .leading) {
            Button(reminder.noteId == nil ? "Make Note" : "Note", systemImage: "note.text") {
                openLinkedNote(reminder)
            }
            .tint(.notesYellow)
        }
        .swipeActions(edge: .trailing, allowsFullSwipe: false) {
            Button("Delete", systemImage: "trash", role: .destructive) {
                send(AppEvent(_tag: "Delete", id: reminder.id))
            }
            .tint(.red)
            Button("Details", systemImage: "info.circle") { details = reminder }.tint(.gray)
            if !reminder.done {
                Button("Tomorrow", systemImage: "sunrise") {
                    send(AppEvent(_tag: "Snooze", id: reminder.id, until: "tomorrow"))
                }
                .tint(.orange)
                Button("1 Hour", systemImage: "clock") {
                    send(AppEvent(_tag: "Snooze", id: reminder.id, until: "hour"))
                }
                .tint(.indigo)
            }
        }
    }
}

private struct ReminderTitle: View {
    let reminder: Reminder
    let send: Send
    @State private var text = ""
    @FocusState private var editing: Bool

    var body: some View {
        TextField("Title", text: $text, axis: .vertical)
            .focused($editing)
            .onAppear { text = reminder.title }
            .onChange(of: reminder.title) { _, title in
                if !editing { text = title }
            }
            .onChange(of: editing) { _, now in
                if !now { commit() }
            }
            .onChange(of: text) { _, value in
                guard value.contains("\n") else { return }
                text = value.replacingOccurrences(of: "\n", with: "")
                editing = false
            }
    }

    private func commit() {
        let title = text.trimmingCharacters(in: .whitespaces)
        guard !title.isEmpty, title != reminder.title else {
            text = reminder.title
            return
        }
        send(AppEvent(_tag: "Rename", id: reminder.id, title: title))
    }
}

private struct ReminderDetails: View {
    let reminder: Reminder
    let send: Send
    let openNote: @MainActor (String) -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var title: String
    @State private var scheduled: Bool
    @State private var date: Date
    @State private var repeats: String

    init(reminder: Reminder, send: @escaping Send, openNote: @escaping @MainActor (String) -> Void) {
        self.reminder = reminder
        self.send = send
        self.openNote = openNote
        _title = State(initialValue: reminder.title)
        _scheduled = State(initialValue: reminder.due != nil)
        _date = State(initialValue: reminder.due.map { Date(timeIntervalSince1970: $0 / 1000) } ?? .now)
        _repeats = State(initialValue: reminder.repeat ?? "")
    }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    TextField("Title", text: $title, axis: .vertical)
                }
                Section {
                    Toggle(isOn: $scheduled.animation()) {
                        Label("Date & Time", systemImage: "calendar")
                    }
                    if scheduled {
                        DatePicker("Date", selection: $date)
                            .datePickerStyle(.graphical)
                        Picker(selection: $repeats) {
                            Text("Never").tag("")
                            Text("Daily").tag("daily")
                            Text("Weekly").tag("weekly")
                            Text("Monthly").tag("monthly")
                        } label: {
                            Label("Repeat", systemImage: "repeat")
                        }
                    }
                }
                Section {
                    Button(reminder.noteId == nil ? "Make Note" : "Open Note", systemImage: "note.text") {
                        save()
                        let noteId = reminder.noteId ?? newID()
                        if reminder.noteId == nil {
                            send(AppEvent(_tag: "NoteFromReminder", id: reminder.id, noteId: noteId))
                        }
                        dismiss()
                        openNote(noteId)
                    }
                }
            }
            .navigationTitle("Details")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel", systemImage: "xmark") { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Save", systemImage: "checkmark") {
                        save()
                        dismiss()
                    }
                    .disabled(title.trimmingCharacters(in: .whitespaces).isEmpty)
                }
            }
        }
    }

    private func save() {
        send(AppEvent(
            _tag: "Update",
            id: reminder.id,
            title: title,
            due: scheduled ? (date.timeIntervalSince1970 * 1000).rounded() : nil,
            repeat: scheduled && !repeats.isEmpty ? repeats : nil
        ))
    }
}


private struct ReminderVoiceHold: View {
    @ObservedObject var voice: VoiceCapture
    let actions: VoiceActions
    let activeOwner: UUID?
    let isLocked: Bool
    @State private var owner = UUID()

    private var isHolding: Bool { activeOwner == owner }
    private var isLockedHold: Bool { isHolding && isLocked }

    var body: some View {
        VoiceHoldButton(
            accessibilityLabel: "Hold to record a reminder",
            canStart: voice.draft == nil && !voice.busy && !isHolding,
            isActive: isHolding,
            isLocked: isLockedHold,
            begin: { actions.begin(owner, .reminder, nil) },
            end: { actions.end(owner) },
            cancel: { actions.cancel(owner) },
            lock: { actions.lock(owner) },
            accessibleToggle: {
                if isHolding {
                    actions.end(owner)
                } else {
                    _ = actions.begin(owner, .reminder, nil)
                }
            }
        )
    }
}
