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
        let plan = NagPlanner.plan(
            items: store.items.map { item in
                NagPlanner.Item(
                    id: item.id,
                    title: item.title,
                    due: item.due.map { Date(timeIntervalSince1970: $0 / 1000) },
                    doneAt: item.doneAt.map { Date(timeIntervalSince1970: $0 / 1000) }
                )
            },
            now: now,
            calendar: Calendar.current
        )

        let center = UNUserNotificationCenter.current()
        center.removeAllPendingNotificationRequests()
        for alert in plan.alerts {
            let content = UNMutableNotificationContent()
            content.title = alert.title
            content.body = alert.step == 0 ? "Now" : "Still not done"
            content.sound = .default
            content.interruptionLevel = alert.level == .timeSensitive ? .timeSensitive : .active
            content.categoryIdentifier = category.identifier
            content.threadIdentifier = alert.itemID
            content.userInfo = ["id": alert.itemID]
            let trigger = UNTimeIntervalNotificationTrigger(timeInterval: max(1, alert.date.timeIntervalSinceNow), repeats: false)
            do {
                try await center.add(UNNotificationRequest(identifier: "\(alert.itemID)#\(alert.step)", content: content, trigger: trigger))
            } catch {
                Telemetry.failure("nags.add", error)
            }
        }
        let status = await center.notificationSettings().authorizationStatus
        Telemetry.count("nags.scheduled", ["authorized": status == .authorized])
        Telemetry.gauge("nags.pending", plan.alerts.count)
        Telemetry.gauge("nags.dropped", plan.dropped)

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
