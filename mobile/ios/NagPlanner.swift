import Foundation

enum NagAlertLevel: Equatable {
    case timeSensitive
    case active
}

struct NagAlert {
    let itemID: String
    let title: String
    let date: Date
    let step: Int
    let level: NagAlertLevel
}

struct NagPlan {
    let alerts: [NagAlert]
    let candidateCount: Int

    var dropped: Int {
        candidateCount - alerts.count
    }
}

enum NagPlanner {
    static let offsetsMinutes = [0, 30, 120, 360, 1_440]
    static let maxPending = 64

    struct Item {
        let id: String
        let title: String
        let due: Date?
        let doneAt: Date?
    }

    static func plan(items: [Item], now: Date, calendar: Calendar) -> NagPlan {
        var candidates: [NagAlert] = []
        for item in items where item.doneAt == nil {
            guard let due = item.due else { continue }
            var dates = Set<Date>()
            for (step, offset) in offsetsMinutes.enumerated() {
                let target = due.addingTimeInterval(Double(offset) * 60)
                let date = step == 0 ? target : quietAdjusted(target, calendar: calendar)
                guard date > now, dates.insert(date).inserted else { continue }
                candidates.append(NagAlert(
                    itemID: item.id,
                    title: item.title,
                    date: date,
                    step: step,
                    level: step == 0 ? .timeSensitive : .active
                ))
            }
        }
        let sorted = candidates.sorted { left, right in
            let leftPriority = left.step == 0 ? 0 : 1
            let rightPriority = right.step == 0 ? 0 : 1
            if leftPriority != rightPriority { return leftPriority < rightPriority }
            if left.date != right.date { return left.date < right.date }
            if left.itemID != right.itemID { return left.itemID < right.itemID }
            return left.step < right.step
        }
        return NagPlan(
            alerts: Array(sorted.prefix(maxPending)),
            candidateCount: candidates.count
        )
    }

    private static func quietAdjusted(_ date: Date, calendar: Calendar) -> Date {
        let hour = calendar.component(.hour, from: date)
        guard hour < 8 || hour >= 21 else { return date }
        return calendar.nextDate(
            after: date,
            matching: DateComponents(hour: 8, minute: 0, second: 0),
            matchingPolicy: .nextTime,
            repeatedTimePolicy: .first,
            direction: .forward
        ) ?? date
    }
}
