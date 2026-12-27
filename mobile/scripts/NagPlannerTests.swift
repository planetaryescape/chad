import Foundation

struct NagPlannerTestFailure: Error, CustomStringConvertible {
    let description: String
}

func expect(_ condition: @autoclosure () throws -> Bool, _ message: String) throws {
    guard try condition() else { throw NagPlannerTestFailure(description: message) }
}

func makeCalendar(_ timeZone: String) -> Calendar {
    var calendar = Calendar(identifier: .gregorian)
    calendar.timeZone = TimeZone(identifier: timeZone)!
    return calendar
}

func date(
    _ calendar: Calendar,
    _ year: Int,
    _ month: Int,
    _ day: Int,
    _ hour: Int,
    _ minute: Int
) throws -> Date {
    var components = DateComponents()
    components.calendar = calendar
    components.timeZone = calendar.timeZone
    components.year = year
    components.month = month
    components.day = day
    components.hour = hour
    components.minute = minute
    guard let date = calendar.date(from: components) else {
        throw NagPlannerTestFailure(description: "could not construct test date")
    }
    return date
}

func item(_ id: String, due: Date?, doneAt: Date? = nil) -> NagPlanner.Item {
    NagPlanner.Item(id: id, title: "Reminder \(id)", due: due, doneAt: doneAt)
}

func testFiveOffsetsAndLevels() throws {
    let calendar = makeCalendar("UTC")
    let due = try date(calendar, 2026, 1, 10, 10, 0)
    let now = try date(calendar, 2026, 1, 10, 9, 55)
    let plan = NagPlanner.plan(items: [item("a", due: due)], now: now, calendar: calendar)
    try expect(plan.alerts.count == 5, "a future due reminder gets five alerts")
    try expect(plan.candidateCount == 5, "the plan has five candidates")
    try expect(plan.dropped == 0, "nothing is dropped")
    try expect(plan.alerts.map(\.step) == [0, 1, 2, 3, 4], "original step indices are preserved")
    try expect(
        plan.alerts.map(\.date) == [
            due,
            due.addingTimeInterval(30 * 60),
            due.addingTimeInterval(120 * 60),
            due.addingTimeInterval(360 * 60),
            due.addingTimeInterval(1_440 * 60),
        ],
        "offsets are due, +30 minutes, +2 hours, +6 hours and +24 hours"
    )
    try expect(plan.alerts[0].level == .timeSensitive, "the due alert is time sensitive")
    try expect(plan.alerts.dropFirst().allSatisfy { $0.level == .active }, "followups are active alerts")
}

func testOldOverdueIsNotRearmedAndPastStepsKeepTheirIds() throws {
    let calendar = makeCalendar("UTC")
    let now = try date(calendar, 2026, 1, 10, 12, 0)
    let old = try date(calendar, 2026, 1, 8, 12, 0)
    let oldPlan = NagPlanner.plan(items: [item("old", due: old)], now: now, calendar: calendar)
    try expect(oldPlan.alerts.isEmpty, "an old overdue reminder is not given new now-relative alerts")
    try expect(oldPlan.candidateCount == 0, "an old overdue reminder has no candidates")
    try expect(oldPlan.dropped == 0, "not scheduling an old reminder is not counted as dropped")

    let recent = now.addingTimeInterval(-20 * 60)
    let recentPlan = NagPlanner.plan(items: [item("recent", due: recent)], now: now, calendar: calendar)
    try expect(recentPlan.alerts.map(\.step) == [1, 2, 3, 4], "passed due and followup steps keep their original ids")
    try expect(
        recentPlan.alerts.first?.date == recent.addingTimeInterval(30 * 60),
        "remaining followups stay anchored to the original due"
    )
    try expect(recentPlan.alerts.allSatisfy { $0.level == .active }, "no remaining followup is mislabeled as due")
}

func testQuietHoursDeduplicationAcrossDSTAndStableReplan() throws {
    let calendar = makeCalendar("America/New_York")
    let due = try date(calendar, 2026, 3, 7, 20, 0)
    let now = try date(calendar, 2026, 3, 7, 19, 0)
    let plan = NagPlanner.plan(items: [item("dst", due: due)], now: now, calendar: calendar)
    let firstFollowup = try date(calendar, 2026, 3, 7, 20, 30)
    let quietMorning = try date(calendar, 2026, 3, 8, 8, 0)
    let nextQuietMorning = try date(calendar, 2026, 3, 9, 8, 0)
    try expect(plan.alerts.map(\.step) == [0, 1, 2, 4], "quiet-shifted duplicate followups keep only the earliest step")
    try expect(
        plan.alerts.map(\.date) == [due, firstFollowup, quietMorning, nextQuietMorning],
        "quiet followups move to the next local 08:00 across the DST change"
    )
    try expect(calendar.component(.hour, from: plan.alerts[2].date) == 8, "the deferred followup is at local 08:00")
    try expect(calendar.timeZone.secondsFromGMT(for: plan.alerts[0].date) == -18_000, "the due alert uses the pre-DST offset")
    try expect(calendar.timeZone.secondsFromGMT(for: plan.alerts[2].date) == -14_400, "the deferred alert uses the post-DST offset")

    let duringQuiet = try date(calendar, 2026, 3, 8, 2, 0)
    let laterPlan = NagPlanner.plan(items: [item("dst", due: due)], now: duringQuiet, calendar: calendar)
    try expect(laterPlan.alerts.map(\.step) == [2, 4], "only future deferred followups remain during quiet hours")
    try expect(
        laterPlan.alerts.map(\.date) == [quietMorning, nextQuietMorning],
        "replanning keeps deferred dates anchored instead of moving them again"
    )
}

func testInitialDueAlertsWinThePendingLimit() throws {
    let calendar = makeCalendar("UTC")
    let now = try date(calendar, 2026, 2, 1, 6, 0)
    let base = try date(calendar, 2026, 2, 1, 8, 0)
    let items = (0..<65).map { index in
        item("item-\(index)", due: base.addingTimeInterval(Double(index) * 60))
    }
    let plan = NagPlanner.plan(items: items, now: now, calendar: calendar)
    try expect(plan.alerts.count == NagPlanner.maxPending, "the pending limit is 64")
    try expect(plan.candidateCount == 325, "all initial and followup candidates are counted")
    try expect(plan.dropped == 261, "the dropped count includes candidates beyond the limit")
    try expect(plan.alerts.allSatisfy { $0.step == 0 }, "all initial due alerts are chosen before followups")
    try expect(plan.alerts.allSatisfy { $0.level == .timeSensitive }, "the chosen initial alerts are time sensitive")
    try expect(plan.alerts.last?.itemID == "item-63", "the latest due alert within the limit is kept")
    try expect(plan.alerts.first?.itemID == "item-0", "the earliest due alert is kept")
}

@main
struct NagPlannerTests {
    static func main() throws {
        try testFiveOffsetsAndLevels()
        try testOldOverdueIsNotRearmedAndPastStepsKeepTheirIds()
        try testQuietHoursDeduplicationAcrossDSTAndStableReplan()
        try testInitialDueAlertsWinThePendingLimit()
        print("nag planner tests passed")
    }
}
