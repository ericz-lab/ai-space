import CryptoKit
import Foundation

/// A widget of a Space on the phone's Home Screen: what it shows, when its data counts as old, and where a tap on it
/// leads. Foundation only; the extension, the app's preview and the tests share it.

/// Which widget a place on the Home Screen shows.
struct PhoneWidgetPick: Codable, Hashable, Identifiable {
    var space: UUID
    /// `<app>/<name>`, behind `<peer>/` for a peer's.
    var widget: String

    /// As iOS keeps it in the widget's settings.
    var key: String { "\(space.uuidString)|\(widget)" }
    var id: String { key }

    init(space: UUID, widget: String) { (self.space, self.widget) = (space, widget) }

    init?(key: String) {
        let parts = key.split(separator: "|", maxSplits: 1).map(String.init)
        guard parts.count == 2, let space = UUID(uuidString: parts[0]), !parts[1].isEmpty else { return nil }
        self.init(space: space, widget: parts[1])
    }
}

/// The name iOS knows the widget by. One that is placed is lost when it changes.
enum PhoneWidgetKind { static let id = "dev.ai-space.ios.widget" }

enum PhoneWidgetSize: String, CaseIterable, Identifiable {
    case small, medium, large
    var id: String { rawValue }

    /// The most lines tried in this size; how many there are is decided by the room and the reader's text size.
    var lines: Int {
        switch self {
        case .small: return 5
        case .medium: return 6
        case .large: return 20
        }
    }
}

/// One line of a widget: a block of its state card, or an entry of its list.
enum PhoneWidgetLine: Hashable {
    case block(WidgetBlock)
    case item(CatalogWidget.Item)

    var url: String? {
        switch self {
        case .block(let b): return b.url
        case .item(let i): return i.url
        }
    }
}

/// What a place on the Home Screen has to show.
enum PhoneWidgetState: Equatable {
    /// `readAt`: when the Space last said this.
    case card(CatalogWidget, readAt: Date)
    /// The widget is there, and its app has never said anything that could be shown.
    case failed(CatalogWidget, String)
    /// No widget was picked; `noSpace` when the app has no Space to pick one from.
    case unpicked(noSpace: Bool)
    case signedOut(space: String)
    /// The computer does not know this phone any more (docs/remote.md#pairing).
    case unpaired(space: String)
    case spaceGone
    case widgetGone(space: String)
    /// Nobody answered, and there is nothing from before.
    case unreachable(space: String)
}

/// What came of the last touch, said for a while.
struct PhoneWidgetNote: Codable, Equatable {
    var text: String
    var isError: Bool
    var at: Date

    var ends: Date { at.addingTimeInterval(isError ? 300 : 60) }
}

enum PhoneWidgetRules {
    /// Whether the picker's search finds a title. The keyboard puts a space after a word it suggests.
    static func matches(_ title: String, _ search: String) -> Bool {
        let words = search.trimmingCharacters(in: .whitespacesAndNewlines)
        return words.isEmpty || title.localizedCaseInsensitiveContains(words)
    }

    /// How often iOS is asked to read again; it gives a widget some forty to seventy turns a day.
    static let interval: TimeInterval = 30 * 60
    /// What one widget read counts for the others of its Space.
    static let shared: TimeInterval = 5 * 60
    /// How long after a touch its widget is drawn from what is kept, and when the Space is asked after that if what
    /// is kept may not be true.
    static let justTouched: TimeInterval = 10, soon: TimeInterval = 60
    /// From when a read without a time of its own counts as old.
    static let old: TimeInterval = 60 * 60

    /// The blocks of the first view, which are the card's own; else its list.
    static func lines(_ w: CatalogWidget) -> [PhoneWidgetLine] {
        let blocks = w.cardViews?.first?.blocks ?? w.blocks?.elements ?? []
        if !blocks.isEmpty { return blocks.map(PhoneWidgetLine.block) }
        return (w.items ?? []).filter { !$0.text.isEmpty }.map(PhoneWidgetLine.item)
    }

    /// Whether all lines are of one weight, a list of states or entries; else the first leads.
    static func isList(_ lines: [PhoneWidgetLine]) -> Bool {
        lines.allSatisfy {
            switch $0 {
            case .item: return true
            case .block(let b): return b.type == .status
            }
        }
    }

    /// How many lines to try in a height, the most first. Each try is drawn to see whether it fits, charts and all, and
    /// an extension has 30 MB for everything: so none that cannot fit, and only the few below the first that may.
    /// `line`: the height of one at the reader's type; what is counted here is the least each can take.
    static func counts(_ size: PhoneWidgetSize, of lines: [PhoneWidgetLine], isList: Bool, height: Double, line: Double) -> [Int] {
        let gap = size == .large ? 9.0 : 5.0
        var used = line + gap, fit = 0
        for (i, l) in lines.prefix(size.lines).enumerated() {
            // The first one leads. In a medium one the others stand beside it.
            let leads = !isList && i == 0
            let need = leads ? (size == .large ? lead(l, line) : 0) : line * 0.88 + chart(l, size)
            if fit > 0, used + need > height { break }
            used += leads && size != .large ? 0 : need + gap
            fit = i + 1
        }
        let most = max(1, fit)
        return Array(max(1, most - (isList ? 3 : 4))...most).reversed()
    }

    /// What a row has under its words.
    private static func chart(_ line: PhoneWidgetLine, _ size: PhoneWidgetSize) -> Double {
        guard case .block(let b) = line else { return 0 }
        switch b.type {
        case .trend: return size == .large ? 26 : 0
        case .progress: return 10
        case .gauge: return 16
        case .tanks: return 24
        default: return 0
        }
    }

    /// The first block of a large one, without its caption: its name, its value and its chart.
    private static func lead(_ line: PhoneWidgetLine, _ text: Double) -> Double {
        guard case .block(let b) = line, b.type != .status else { return text }
        return b.type == .tanks ? text + 24 : text * 2.7 + chart(line, .large) * 0.7
    }

    /// When the data stops counting as new: by its own word, else an hour after it was read.
    static func turnsOld(_ w: CatalogWidget, readAt: Date) -> Date {
        if let made = w.asOf.flatMap(ISO8601.parse), let ms = w.staleAfterMs, ms > 0 { return made.addingTimeInterval(ms / 1000) }
        return readAt.addingTimeInterval(old)
    }

    /// The time to show beside the data, once it is old; nil while it is new.
    static func age(_ w: CatalogWidget, readAt: Date, now: Date) -> Date? {
        guard now > turnsOld(w, readAt: readAt) else { return nil }
        return w.asOf.flatMap(ISO8601.parse) ?? readAt
    }

    /// When what is drawn changes with no new data: its age comes up, a word about a touch goes, and a day begins,
    /// which the times in it count from.
    static func moments(_ state: PhoneWidgetState, note: PhoneWidgetNote?, now: Date, calendar: Calendar = .current) -> [Date] {
        var dates: [Date] = []
        if let note { dates.append(note.ends) }
        if case .card(let w, let readAt) = state { dates.append(turnsOld(w, readAt: readAt).addingTimeInterval(1)) }
        if let day = calendar.date(byAdding: .day, value: 1, to: calendar.startOfDay(for: now)) { dates.append(day) }
        return [now] + Set(dates.filter { $0 > now }).sorted()
    }

    /// A check, or a button that asks nothing first, of a widget of this Space: what the Home Screen can send itself.
    static func sendable(_ a: WidgetAction?, of w: CatalogWidget) -> WidgetAction? {
        guard let a, w.ok != false, w.peer == nil, a.kind == .check || a.kind == .button, a.confirm == nil else { return nil }
        return a
    }

    /// The action as the widget has it now, if it is still the one that was touched: a check that has been turned
    /// over meanwhile would be turned back.
    static func current(_ id: String, done: Bool, in w: CatalogWidget) -> WidgetAction? {
        lines(w).lazy.compactMap { line -> WidgetAction? in
            guard case .block(let b) = line else { return nil }
            return sendable(b.action, of: w)
        }.first { $0.id == id && $0.done == done }
    }
}

/// A time that stays true however long the picture with it stands: the clock for today, else the day.
enum PhoneWidgetClock {
    static func text(_ date: Date, now: Date, lang: String = Lang.current, calendar: Calendar = .current) -> String {
        let f = DateFormatter()
        f.calendar = calendar
        f.timeZone = calendar.timeZone
        f.locale = locale(lang)
        // A day of the last months needs no year, also in January.
        let isNear = abs(now.timeIntervalSince(date)) < 180 * 86400
        f.setLocalizedDateFormatFromTemplate(calendar.isDate(date, inSameDayAs: now) ? "jmm" : isNear ? "MMMd" : "yMMMd")
        return f.string(from: date)
    }

    /// The reader's language with their region's clock.
    private static func locale(_ lang: String) -> Locale {
        let current = Locale.current
        if current.language.languageCode?.identifier == lang { return current }
        return Locale(identifier: lang == "zh" ? "zh-Hans" : lang)
    }
}

/// Where a widget on the Home Screen leads: links of the app's own, each with the Space it is for.
enum PhoneWidgetLink {
    /// The conversation that made it, else its app; for a widget of the Space's own, its place in the shell.
    static func open(_ w: CatalogWidget, space: UUID) -> URL {
        var links: [URL?] = [w.conversation?.value.flatMap { link("talk", [("id", $0)], space: space) }]
        if w.app == "space" {
            links.append(w.link.flatMap { link("open", [("place", $0)], space: space) })
        } else {
            links.append(link("open", [("app", w.peer.map { "\($0)/\(w.app)" } ?? w.app)], space: space))
        }
        // The app's own rules say what a link may be; one they refuse is not made.
        return links.lazy.compactMap { $0 }.first { DeepLink($0) != nil } ?? app(space)
    }

    /// A row's own page, for an address of the Space or the web; nil for anything else.
    static func row(_ url: String?, of w: CatalogWidget, space: UUID) -> URL? {
        guard let url, isPage(url) else { return nil }
        return link("widget", [("id", w.id), ("row", mark(url))], space: space)
    }

    /// The app, on that Space.
    static func app(_ space: UUID?) -> URL { link("show", [], space: space)! }

    /// The address a row's mark stands for, among the widget's own; nil when it has none such (any more).
    static func address(_ mark: String, in w: CatalogWidget, of space: URL) -> URL? {
        let blocks = (w.blocks?.elements ?? []) + (w.cardViews ?? []).flatMap(\.blocks)
        let urls = (w.items ?? []).map(\.url) + blocks.map(\.url)
        guard let url = urls.lazy.compactMap({ $0 }).first(where: { isPage($0) && Self.mark($0) == mark }) else { return nil }
        return URL(string: PagePlaceholders.fill(url, lang: Lang.current), relativeTo: space)?.absoluteURL
    }

    /// A path on the Space, or an http(s) address.
    private static func isPage(_ url: String) -> Bool {
        guard !url.isEmpty, let parts = URL(string: PagePlaceholders.fill(url, lang: "en")) else { return false }
        guard let scheme = parts.scheme?.lowercased() else { return true }
        return (scheme == "https" || scheme == "http") && parts.host?.isEmpty == false
    }

    private static func mark(_ url: String) -> String {
        SHA256.hash(data: Data(url.utf8)).prefix(8).map { String(format: "%02x", $0) }.joined()
    }

    private static func link(_ host: String, _ query: [(String, String)], space: UUID?) -> URL? {
        var parts = URLComponents()
        parts.scheme = DeepLink.scheme
        parts.host = host
        let items = (query + (space.map { [("space", $0.uuidString)] } ?? [])).map { URLQueryItem(name: $0.0, value: $0.1) }
        if !items.isEmpty { parts.queryItems = items }
        return parts.url
    }
}
