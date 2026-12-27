import EffectSwiftUI
import SwiftUI

enum ReminderList {
    struct Row: Decodable, Identifiable, Equatable {
        let id: String
        let section: String
        let title: String
        let detail: String
        let done: Bool
        let late: Bool
        let linked: Bool
    }

    private struct Props: Decodable {
        let kind: String
        let rows: [Row]
    }

    private struct Event: Encodable {
        let action: String
        let id: String
    }

    private struct Content: View {
        let props: Props
        let emit: @MainActor (Event) -> Void

        private var sections: [(name: String, rows: [Row])] {
            props.rows.reduce(into: []) { result, row in
                if result.last?.name == row.section {
                    result[result.count - 1].rows.append(row)
                } else {
                    result.append((row.section, [row]))
                }
            }
        }

        var body: some View {
            if props.rows.isEmpty {
                ContentUnavailableView(
                    props.kind == "open" ? "Nothing on your plate" : "Nothing here yet",
                    systemImage: props.kind == "notes" ? "note.text" : "checkmark.circle"
                )
                .frame(maxHeight: .infinity)
            } else {
                List {
                    ForEach(sections, id: \.name) { section in
                        Section(section.name) {
                            ForEach(section.rows) { row in line(row) }
                        }
                    }
                }
                .listStyle(.plain)
                .scrollDismissesKeyboard(.interactively)
            }
        }

        private func send(_ action: String, _ row: Row) {
            emit(Event(action: action, id: row.id))
        }

        private func line(_ row: Row) -> some View {
            HStack(spacing: 12) {
                if props.kind != "notes" {
                    Button { send("done", row) } label: {
                        Image(systemName: row.done ? "checkmark.circle.fill" : "circle")
                            .font(.title2)
                    }
                    .buttonStyle(.borderless)
                    .accessibilityLabel(row.done ? "Mark \(row.title) not done" : "Mark \(row.title) done")
                }
                VStack(alignment: .leading, spacing: 2) {
                    Text(row.title).strikethrough(row.done)
                    if !row.detail.isEmpty {
                        Text(row.detail)
                            .font(.caption)
                            .foregroundStyle(row.late ? Color.red : Color.secondary)
                            .lineLimit(1)
                    }
                }
                Spacer()
                if row.linked {
                    Image(systemName: "link").foregroundStyle(.secondary)
                }
            }
            .contentShape(Rectangle())
            .onTapGesture { send("open", row) }
            .swipeActions(edge: .leading) {
                if props.kind == "open" {
                    Button("Done", systemImage: "checkmark") { send("done", row) }.tint(.green)
                }
            }
            .swipeActions(edge: .trailing, allowsFullSwipe: false) {
                if props.kind == "open" {
                    Button("+1h") { send("hour", row) }.tint(.blue)
                    Button("Tonight") { send("tonight", row) }.tint(.indigo)
                    Button("Tmrw") { send("tomorrow", row) }.tint(.orange)
                    Button("Note", systemImage: "note.text") { send("note", row) }.tint(.gray)
                }
            }
        }
    }

    @MainActor static let registration = NativeViewRegistration(name: "ReminderList") {
        (props: Props, emit: @escaping @MainActor (Event) -> Void) in
        Content(props: props, emit: emit)
    }
}
