import Foundation
import Testing
#if canImport(AISpace)
@testable import AISpace
#endif

/// src/web/orders/orders-schedule.test.ts, ported. docs/time.md: a time the person says is local to their
/// zone; the server keeps instants (UTC) and zoned crons.
struct OrdersScheduleTests {
    typealias S = OrdersSchedules

    @Test func aLocalTimeInAZoneBecomesTheRightInstantAcrossSummerTime() throws {
        #expect(try S.localToInstant("2026-12-08T09:00", zone: "Asia/Seoul") == "2026-12-08T00:00:00.000Z")
        #expect(try S.localToInstant("2026-07-01T09:00", zone: "America/New_York") == "2026-07-01T13:00:00.000Z")
        #expect(try S.localToInstant("2026-12-01T09:00", zone: "America/New_York") == "2026-12-01T14:00:00.000Z")
        #expect(try S.localToInstant("2026-03-08T12:00", zone: "America/New_York") == "2026-03-08T16:00:00.000Z")
        #expect(S.instantToLocal("2026-12-08T00:00:00.000Z", zone: "Asia/Seoul") == "2026-12-08T09:00")
        #expect(throws: S.Failure.self) { try S.localToInstant("2026-02-30T09:00", zone: "UTC") }
        #expect(throws: S.Failure.self) { try S.localToInstant("tomorrow", zone: "UTC") }
        #expect(throws: S.Failure.self) { try S.localToInstant("2026-12-08T09:00", zone: "Mars/Olympus") }
    }

    @Test func thePresetsBecomeTheSchedulesTheServerTakesAndBack() throws {
        let z = "Asia/Seoul"
        #expect(try S.presetToSchedule(.daily(time: "07:30"), zone: z) == .cron(expr: "30 7 * * *", tz: z))
        #expect(try S.presetToSchedule(.weekdays(time: "09:00"), zone: z) == .cron(expr: "0 9 * * 1-5", tz: z))
        #expect(try S.presetToSchedule(.weekly(day: 5, time: "17:00"), zone: z) == .cron(expr: "0 17 * * 5", tz: z))
        #expect(try S.presetToSchedule(.hours(2), zone: z) == .every(ms: 7_200_000, anchorMs: nil))
        #expect(try S.presetToSchedule(.once(local: "2026-12-08T09:00"), zone: z) == .at("2026-12-08T00:00:00.000Z"))
        #expect(throws: S.Failure.self) { try S.presetToSchedule(.hours(0), zone: z) }
        #expect(throws: S.Failure.self) { try S.presetToSchedule(.daily(time: "25:00"), zone: z) }
        for p: S.Preset in [.daily(time: "07:30"), .weekdays(time: "09:00"), .weekly(day: 0, time: "08:05"), .hours(6), .once(local: "2026-12-08T09:00")] {
            #expect(S.scheduleToPreset(try S.presetToSchedule(p, zone: z), zone: z) == p)
        }
        #expect(S.scheduleToPreset(.cron(expr: "*/15 * * * *", tz: z), zone: z) == nil)
        #expect(S.scheduleToPreset(.every(ms: 900_000, anchorMs: nil), zone: z) == nil)
    }

    @Test func aScheduleInPlainWordsInBothLanguages() {
        let z = "Asia/Seoul"
        #expect(S.words(.cron(expr: "0 9 * * 1-5", tz: z), lang: "en", zone: z) == "Every weekday at 09:00 (Asia/Seoul)")
        #expect(S.words(.cron(expr: "0 17 * * 5", tz: z), lang: "en", zone: z) == "Every Friday at 17:00 (Asia/Seoul)")
        #expect(S.words(.cron(expr: "30 7 * * *", tz: z), lang: "zh", zone: z).contains("每天 07:30"))
        #expect(S.words(.cron(expr: "0 9 * * 1", tz: z), lang: "zh", zone: z) == "每周一 09:00（Asia/Seoul）")
        #expect(S.words(.every(ms: 3_600_000, anchorMs: nil), lang: "en", zone: z) == "Every hour")
        #expect(S.words(.every(ms: 7_200_000, anchorMs: nil), lang: "en", zone: z) == "Every 2 hours")
        #expect(S.words(.every(ms: 900_000, anchorMs: nil), lang: "en", zone: z) == "Every 15 minutes")
        #expect(S.words(.cron(expr: "*/15 * * * *", tz: z), lang: "en", zone: z) == "*/15 * * * * (Asia/Seoul)")
        #expect(S.words(.at("2026-12-08T00:00:00.000Z"), lang: "en", zone: z).contains("09:00"))
    }

    @Test func onceDefaultsToTomorrowAtNineWhereThePersonIs() {
        let now = ISO8601.parse("2026-12-07T23:30:00Z")!
        #expect(S.tomorrowAtNine(zone: "Asia/Seoul", now: now) == "2026-12-09T09:00")
        #expect(S.tomorrowAtNine(zone: "UTC", now: now) == "2026-12-08T09:00")
    }

    @Test func theScheduleJSONTheRoutesTakeAndGive() throws {
        let decoded = try JSONDecoder().decode([OrderSchedule].self, from: Data(#"[{"kind":"cron","expr":"0 9 * * 1-5","tz":"Asia/Seoul"},{"kind":"at","at":"2026-12-08T00:00:00.000Z"},{"kind":"every","everyMs":7200000}]"#.utf8))
        #expect(decoded == [.cron(expr: "0 9 * * 1-5", tz: "Asia/Seoul"), .at("2026-12-08T00:00:00.000Z"), .every(ms: 7_200_000, anchorMs: nil)])
        #expect(decoded[0].json["tz"] as? String == "Asia/Seoul")
        #expect(decoded[2].json["everyMs"] as? Double == 7_200_000)
        #expect(S.zones(current: "Asia/Seoul").first == "Asia/Seoul")
    }
}
