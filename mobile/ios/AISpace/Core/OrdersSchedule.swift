import Foundation

/// Scheduled orders on the page (docs/orders.md#scheduled-orders), without a view
/// (src/web/orders/orders-schedule.ts, its tests ported to AISpaceTests/OrdersScheduleTests.swift): the
/// form's cadence presets to the server's schedule and back, and a schedule in plain words. Follows
/// docs/time.md: a cron carries its IANA zone (the phone's), an `at` is a UTC instant resolved from
/// a local date and time in that zone, an `every` is milliseconds.
enum OrdersSchedules {
    enum Failure: Error, Equatable { case invalid(String) }

    /// The form's cadences. `time` is `HH:MM` local to the zone; `local` is `YYYY-MM-DDTHH:MM` in it.
    enum Preset: Equatable {
        case daily(time: String)
        case weekdays(time: String)
        case weekly(day: Int, time: String)
        case hours(Int)
        case once(local: String)

        enum Kind: String, CaseIterable { case daily, weekdays, weekly, hours, once }
        var kind: Kind {
            switch self {
            case .daily: return .daily
            case .weekdays: return .weekdays
            case .weekly: return .weekly
            case .hours: return .hours
            case .once: return .once
            }
        }
    }

    static let hourMs = 3_600_000.0

    /// A preset for a new schedule: every weekday at 09:00.
    static let defaultPreset = Preset.weekdays(time: "09:00")

    /// The phone's IANA zone (docs/time.md: the detected zone when there is no saved preference).
    static var deviceZone: String { TimeZone.current.identifier }

    private static func zone(_ id: String) throws -> TimeZone {
        guard let tz = TimeZone(identifier: id) else { throw Failure.invalid("\(id) is not a time zone") }
        return tz
    }

    private static func hm(_ time: String) throws -> (h: Int, m: Int) {
        guard time.range(of: #"^([01]\d|2[0-3]):([0-5]\d)$"#, options: .regularExpression) != nil else {
            throw Failure.invalid("a time is HH:MM, not \(time)")
        }
        let parts = time.split(separator: ":").compactMap { Int($0) }
        return (parts[0], parts[1])
    }

    private static func gregorian(_ tz: TimeZone) -> Calendar {
        var c = Calendar(identifier: .gregorian)
        c.timeZone = tz
        return c
    }

    /// An instant as the API writes it: UTC with milliseconds, `…Z`.
    static func isoString(_ date: Date) -> String {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f.string(from: date)
    }

    /// A local `YYYY-MM-DDTHH:MM` in `zone` as a UTC instant (ISO, `Z`); throws on a date the calendar lacks.
    static func localToInstant(_ local: String, zone id: String) throws -> String {
        let nums = local.range(of: #"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$"#, options: .regularExpression) != nil
            ? local.split(whereSeparator: { $0 == "-" || $0 == "T" || $0 == ":" }).compactMap { Int($0) } : []
        guard nums.count == 5 else { throw Failure.invalid("a date and time is needed") }
        let tz = try zone(id)
        let cal = gregorian(tz)
        let parts = DateComponents(year: nums[0], month: nums[1], day: nums[2], hour: nums[3], minute: nums[4])
        guard nums[3] <= 23, nums[4] <= 59, parts.isValidDate(in: cal), let date = cal.date(from: parts) else {
            throw Failure.invalid("\(local) is not a real date")
        }
        return isoString(date)
    }

    /// A UTC instant as a local `YYYY-MM-DDTHH:MM` in `zone`.
    static func instantToLocal(_ iso: String, zone id: String) -> String {
        guard let date = ISO8601.parse(iso), let tz = TimeZone(identifier: id) else { return "" }
        return localString(date, tz)
    }

    private static func localString(_ date: Date, _ tz: TimeZone) -> String {
        let c = gregorian(tz).dateComponents([.year, .month, .day, .hour, .minute], from: date)
        return String(format: "%04d-%02d-%02dT%02d:%02d", c.year ?? 0, c.month ?? 0, c.day ?? 0, c.hour ?? 0, c.minute ?? 0)
    }

    /// A preset as the schedule the server takes.
    static func presetToSchedule(_ p: Preset, zone: String) throws -> OrderSchedule {
        switch p {
        case .hours(let n):
            guard (1...168).contains(n) else { throw Failure.invalid("every 1 to 168 hours") }
            return .every(ms: Double(n) * hourMs, anchorMs: nil)
        case .once(let local):
            return .at(try localToInstant(local, zone: zone))
        case .daily(let time), .weekdays(let time), .weekly(_, let time):
            let (h, m) = try hm(time)
            var dow = "*"
            if case .weekdays = p { dow = "1-5" }
            if case .weekly(let day, _) = p {
                guard (0...6).contains(day) else { throw Failure.invalid("a day of the week is 0 (Sunday) to 6") }
                dow = String(day)
            }
            return .cron(expr: "\(m) \(h) * * \(dow)", tz: zone)
        }
    }

    /// A schedule as one of the presets, for the form; nil for one the presets cannot say (a cron of another shape).
    static func scheduleToPreset(_ s: OrderSchedule, zone: String) -> Preset? {
        switch s {
        case .every(let ms, _):
            let hours = ms / hourMs
            return ms >= hourMs && hours == hours.rounded() ? .hours(Int(host: hours)) : nil
        case .at(let at):
            return .once(local: instantToLocal(at, zone: zone))
        case .cron(let expr, _):
            let parts = expr.trimmingCharacters(in: .whitespaces).components(separatedBy: " ")
            guard parts.count == 5, parts[2] == "*", parts[3] == "*",
                  parts[0].range(of: #"^\d{1,2}$"#, options: .regularExpression) != nil,
                  parts[1].range(of: #"^\d{1,2}$"#, options: .regularExpression) != nil,
                  parts[4].range(of: #"^(\*|1-5|[0-6])$"#, options: .regularExpression) != nil,
                  let m = Int(parts[0]), let h = Int(parts[1]), h <= 23, m <= 59 else { return nil }
            let time = String(format: "%02d:%02d", h, m)
            switch parts[4] {
            case "*": return .daily(time: time)
            case "1-5": return .weekdays(time: time)
            default: return .weekly(day: Int(parts[4]) ?? 0, time: time)
            }
        }
    }

    /// A weekday's name, 0 Sunday.
    static func dayName(_ day: Int, lang: String) -> String { OrdersWords.t("sched.day\(((day % 7) + 7) % 7)", lang) }

    /// A date and time in the language's words, in `zone` (24-hour, with the weekday).
    static func zonedDateTime(_ iso: String, lang: String, zone: String? = nil) -> String {
        guard let date = ISO8601.parse(iso) else { return iso }
        let f = DateFormatter()
        f.locale = Locale(identifier: lang == "zh" ? "zh-CN" : "en")
        f.timeZone = zone.flatMap(TimeZone.init(identifier:)) ?? .current
        f.setLocalizedDateFormatFromTemplate("yMMMdEEEHHmm")
        return f.string(from: date)
    }

    /// A schedule in plain words: "Every weekday at 09:00 (Asia/Seoul)", "每周一 09:00（Asia/Seoul）",
    /// "Every 2 hours", "Once, …". A cron the presets do not cover is shown as it is, with its zone.
    static func words(_ s: OrderSchedule, lang: String, zone: String = deviceZone) -> String {
        func withZone(_ text: String, _ tz: String?) -> String {
            guard let tz, !tz.isEmpty else { return text }
            return OrdersWords.t("sched.inZone", lang, ["text": text, "zone": tz])
        }
        switch s {
        case .every(let ms, _):
            if ms.truncatingRemainder(dividingBy: hourMs) == 0 {
                return ms == hourMs ? OrdersWords.t("sched.everyHour", lang) : OrdersWords.t("sched.everyHours", lang, ["n": "\(Int(host: ms / hourMs, .towardZero))"])
            }
            return OrdersWords.t("sched.everyMinutes", lang, ["n": "\(Int(host: ms / 60_000))"])
        case .at(let at):
            return withZone(OrdersWords.t("sched.onceOn", lang, ["when": zonedDateTime(at, lang: lang, zone: zone)]), zone)
        case .cron(let expr, let tz):
            switch scheduleToPreset(s, zone: tz ?? zone) {
            case .daily(let time)?: return withZone(OrdersWords.t("sched.dailyAt", lang, ["time": time]), tz)
            case .weekdays(let time)?: return withZone(OrdersWords.t("sched.weekdaysAt", lang, ["time": time]), tz)
            case .weekly(let day, let time)?: return withZone(OrdersWords.t("sched.weeklyAt", lang, ["day": dayName(day, lang: lang), "time": time]), tz)
            default: return withZone(expr, tz)
            }
        }
    }

    /// The `once` preset's default: tomorrow at 09:00 local to the zone.
    static func tomorrowAtNine(zone id: String, now: Date = Date()) -> String {
        guard let tz = TimeZone(identifier: id) else { return "" }
        let today = String(localString(now, tz).prefix(10))
        let utc = gregorian(TimeZone(identifier: "UTC")!)
        let parts = today.split(separator: "-").compactMap { Int($0) }
        guard parts.count == 3, let start = utc.date(from: DateComponents(year: parts[0], month: parts[1], day: parts[2])),
              let next = utc.date(byAdding: .day, value: 1, to: start) else { return "" }
        let c = utc.dateComponents([.year, .month, .day], from: next)
        return String(format: "%04d-%02d-%02dT09:00", c.year ?? 0, c.month ?? 0, c.day ?? 0)
    }

    /// The time zones the form offers: the phone's first, then the common ones, then every other.
    static func zones(current: String = deviceZone) -> [String] {
        var out = [current]
        for z in ["UTC", "Asia/Seoul", "Asia/Shanghai", "Asia/Tokyo", "Europe/London", "Europe/Berlin", "America/New_York", "America/Los_Angeles"] where !out.contains(z) {
            out.append(z)
        }
        return out + TimeZone.knownTimeZoneIdentifiers.sorted().filter { !out.contains($0) }
    }
}
