import Foundation
import Sentry
import UserNotifications

enum Nags {
    enum Action: String {
        case done, tenMinutes, hour, tomorrow
    }

    private struct Store: Decodable { let items: [Item] }
    private struct Item: Decodable {
        let id: String
        let title: String
        let due: Double?
        let doneAt: Double?
    }

    private struct Ping {
        let item: Item
        let date: Date
        let step: Int
    }

    static let category = UNNotificationCategory(
        identifier: "nag",
        actions: [
            UNNotificationAction(identifier: Action.done.rawValue, title: "Done"),
            UNNotificationAction(identifier: Action.tenMinutes.rawValue, title: "10 minutes"),
            UNNotificationAction(identifier: Action.hour.rawValue, title: "1 hour"),
            UNNotificationAction(identifier: Action.tomorrow.rawValue, title: "Tomorrow 09:00"),
        ],
        intentIdentifiers: []
    )

    /// Minutes after the due time. It keeps going until the reminder is done or moved.
    private static let ladder: [Double] = [0, 2, 5, 10, 15, 25, 40, 60, 90, 120, 180, 240]
    /// iOS keeps at most 64 pending local notifications per app.
    private static let limit = 64

    @MainActor private static var running: Task<Void, Never>?

    @MainActor static func schedule(_ json: String) {
        let previous = running
        running = Task {
            await previous?.value
            await replace(with: json)
        }
    }

    @MainActor static func scheduleAndWait(_ json: String) async {
        schedule(json)
        await running?.value
    }

    private static func replace(with json: String) async {
        let store: Store
        do {
            store = try JSONDecoder().decode(Store.self, from: Data(json.utf8))
        } catch {
            // Decoding errors can quote the data, so the cause is not passed on.
            Telemetry.failure("nags.decode")
            return
        }
        let transaction = SentrySDK.startTransaction(name: "nags.schedule", operation: "nags.schedule")
        defer { transaction.finish() }
        let now = Date.now
        let open = store.items.filter { $0.doneAt == nil && $0.due != nil }
        let pings = open.flatMap { item -> [Ping] in
            let due = Date(timeIntervalSince1970: item.due! / 1000)
            var dates = ladder.map { due.addingTimeInterval($0 * 60) }.filter { $0 > now }
            if dates.isEmpty {
                dates = [15.0, 45, 90, 180, 360, 720].map { now.addingTimeInterval($0 * 60) }
            }
            return dates.enumerated().map { Ping(item: item, date: $0.element, step: $0.offset) }
        }
        // Every reminder gets its first ping before any reminder gets a repeat.
        let chosen = pings
            .sorted { ($0.step == 0 ? 0 : 1, $0.date) < ($1.step == 0 ? 0 : 1, $1.date) }
            .prefix(limit)

        let center = UNUserNotificationCenter.current()
        center.removeAllPendingNotificationRequests()
        for ping in chosen {
            let content = UNMutableNotificationContent()
            content.title = ping.item.title
            content.body = ping.step == 0 ? "Now" : "Still not done"
            content.sound = .default
            content.interruptionLevel = .timeSensitive
            content.categoryIdentifier = category.identifier
            content.threadIdentifier = ping.item.id
            content.userInfo = ["id": ping.item.id]
            let trigger = UNTimeIntervalNotificationTrigger(timeInterval: max(1, ping.date.timeIntervalSinceNow), repeats: false)
            do {
                try await center.add(UNNotificationRequest(identifier: "\(ping.item.id)#\(ping.step)", content: content, trigger: trigger))
            } catch {
                Telemetry.failure("nags.add", error)
            }
        }
        let status = await center.notificationSettings().authorizationStatus
        Telemetry.count("nags.scheduled", ["authorized": status == .authorized])
        Telemetry.gauge("nags.pending", chosen.count)
        Telemetry.gauge("nags.dropped", pings.count - chosen.count)

        let delivered = await center.deliveredNotifications()
        let openIDs = Set(open.filter { $0.due! / 1000 <= now.timeIntervalSince1970 }.map(\.id))
        center.removeDeliveredNotifications(
            withIdentifiers: delivered
                .filter { !openIDs.contains($0.request.content.threadIdentifier) }
                .map(\.request.identifier)
        )
        try? await center.setBadgeCount(openIDs.count)
    }
}
