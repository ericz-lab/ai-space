import Foundation

/// The App Store (docs/app-catalog.md#the-app-store, src/web/Store.tsx and AppCatalog.tsx): the
/// shapes of `GET /api/app-catalog`, its progress and updates routes, and the page's rules: what a
/// tab lists, what a card's one button and an app's details offer, how a download count and a step
/// read. Foundation only; the requests are AppStoreStore's.

struct StoreLocalized: Decodable, Hashable {
    var en: String
    var zh: String?

    /// The text in the app's language, English when the catalog has no Chinese.
    func text(_ lang: String = Lang.current) -> String { lang == "zh" && !(zh ?? "").isEmpty ? zh! : en }
}

struct StoreApp: Decodable, Hashable, Identifiable {
    struct Publisher: Decodable, Hashable {
        var id: String
        var name: String
        var keyId: String
        var url: String?
        var trusted: Bool
    }

    struct Release: Decodable, Hashable {
        var version: String
        var tag: String
        var sourcePackage: Bool?
    }

    struct Installed: Decodable, Hashable {
        /// package, source or local.
        var origin: String
        var version: String
        var ref: String?
        var dev: Bool?
        /// pristine, modified or own, when app-src/<app> exists.
        var source: String?
    }

    enum State: String, Decodable {
        case available, installed, update, unreleased, legacy
    }

    var name: String
    var title: StoreLocalized
    var description: StoreLocalized
    var icon: String?
    var repo: String?
    var license: String?
    var recommended: Bool?
    var needs: [String]?
    var online: [StoreLocalized]?
    var downloads: Int?
    var publisher: Publisher
    var latest: Release?
    var installed: Installed?
    var state: State
    /// Pictures of the app, when a catalog carries them (format 1 has none yet; a later one may).
    var screenshots: [String]?

    var id: String { name }
    var isRecommended: Bool { recommended == true }
    var needsList: [String] { needs ?? [] }
    var onlineList: [StoreLocalized] { online ?? [] }
    var shownTitle: String { title.text() }
}

struct StoreSource: Decodable, Hashable {
    var url: String
    var ok: Bool
    var stale: Bool?
    var error: String?
    var fetchedAt: String?
    var apps: Int?
}

/// `GET /api/app-catalog`: the catalogs read, their apps, whether this machine has git.
struct StoreView: Decodable, Equatable {
    var sources: [StoreSource]
    var apps: [StoreApp]
    var git: Bool

    private enum Keys: String, CodingKey { case sources, apps, git }

    init(sources: [StoreSource], apps: [StoreApp], git: Bool) {
        self.sources = sources
        self.apps = apps
        self.git = git
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Keys.self)
        sources = try c.decodeIfPresent(Lossy<StoreSource>.self, forKey: .sources)?.elements ?? []
        apps = try c.decodeIfPresent(Lossy<StoreApp>.self, forKey: .apps)?.elements ?? []
        git = try c.decodeIfPresent(Bool.self, forKey: .git) ?? false
    }

    func app(_ name: String) -> StoreApp? { apps.first { $0.name == name } }
    var updates: [StoreApp] { apps.filter { $0.state == .update } }
    /// The catalogs that could not be read now (a stale one shows its last copy).
    var broken: [StoreSource] { sources.filter { !$0.ok } }
    /// When the oldest catalog was read, for the page's subtitle.
    var readAt: Date? { sources.compactMap { $0.fetchedAt.flatMap(ISO8601.parse) }.min() }
}

/// An install or upgrade in flight (`GET /api/app-catalog/progress`).
struct StoreProgress: Decodable, Equatable {
    var app: String
    var kind: String
    /// download, verify, install, source, clone, pull or build.
    var stage: String
    var received: Double?
    var total: Double?

    /// How far a download is, 0…1; nil for a step without a measure (the bar then moves on its own).
    var fraction: Double? {
        guard stage == "download", let total, total > 0 else { return nil }
        return min(1, (received ?? 0) / total)
    }
}

/// The answer of a change: `{ ok, error?, code?, publisher? }`, read from any status.
struct StoreAnswer: Decodable, Equatable {
    struct Publisher: Decodable, Equatable {
        var name: String
        var keyId: String
        var url: String?
    }

    var ok: Bool
    var error: String?
    var code: String?
    var publisher: Publisher?

    static func read(_ data: Data, status: Int) -> StoreAnswer {
        (try? JSONDecoder().decode(StoreAnswer.self, from: data)) ?? StoreAnswer(ok: false, error: "HTTP \(status)")
    }
}

/// What a change did, for the pages around the store (a new tile, a reload).
struct StoreChange: Equatable {
    enum Action: String { case installed, upgraded, rebuilt, removed }
    var app: String
    var action: Action
}

/// The request of an install or upgrade (`POST /api/app-catalog/:app/install|upgrade`).
struct StoreRequest: Equatable {
    var from: String?
    var withSource: Bool?
    var replaceSource = false
    var trust = false

    static let package = StoreRequest()
    static let source = StoreRequest(from: "source")

    var body: [String: Any] {
        var b: [String: Any] = [:]
        if let from { b["from"] = from }
        if let withSource { b["withSource"] = withSource }
        if replaceSource { b["replaceSource"] = true }
        if trust { b["trust"] = true }
        return b
    }
}

enum StoreTab: String, CaseIterable, Identifiable {
    case discover, installed, updates
    var id: String { rawValue }
}

/// What an app's details can do, in the order the page shows the buttons.
enum StoreAction: Equatable {
    case install, upgrade, replaceUpgrade, fromSource, rebuild, remove
}

/// What a card's one button is for the app's state.
enum StoreCardButton: Equatable {
    case install, upgrade, open, installed, fromSource, legacy, unreleased
}

enum StoreRules {
    /// A change's answer that never came (the link dropped, the app went to the background): the
    /// Space may still be making it, so the outcome is read from it rather than taken as a refusal.
    static func answerLost(_ error: Error) -> Bool {
        guard let e = error as? URLError else { return false }
        return e.code != .cancelled
    }

    /// Whether an install or upgrade whose answer was lost went through, judged from the catalog
    /// read after it: installed, and for an upgrade no longer behind (or on another version than before).
    static func landed(kind: String, before: String?, after: StoreApp?) -> Bool {
        guard let after, let now = after.installed else { return false }
        if kind == "install" { return true }
        return after.state != .update || now.version != before
    }

    /// Recommended apps first, otherwise the catalog's order.
    static func discoverOrder(_ apps: [StoreApp]) -> [StoreApp] {
        apps.enumerated().sorted { a, b in
            a.element.isRecommended != b.element.isRecommended ? a.element.isRecommended : a.offset < b.offset
        }.map(\.element)
    }

    /// Every word of the query somewhere in the name, the titles and descriptions in every language, or the publisher.
    static func matches(_ query: String, _ app: StoreApp) -> Bool {
        let words = CatalogueSearch.fold(query).split(whereSeparator: \.isWhitespace)
        guard !words.isEmpty else { return true }
        let hay = CatalogueSearch.fold([app.name, app.title.en, app.title.zh ?? "", app.description.en, app.description.zh ?? "", app.publisher.name].joined(separator: " "))
        return words.allSatisfy { hay.contains($0) }
    }

    /// What a tab lists, narrowed by the search.
    static func tabApps(_ apps: [StoreApp], _ tab: StoreTab, query: String = "") -> [StoreApp] {
        let list: [StoreApp]
        switch tab {
        case .discover: list = discoverOrder(apps)
        case .installed: list = apps.filter { $0.installed != nil }
        case .updates: list = apps.filter { $0.state == .update }
        }
        return list.filter { matches(query, $0) }
    }

    /// Batch Install is offered on Discover while some app can be installed.
    static func canSelect(_ view: StoreView?, tab: StoreTab) -> Bool {
        tab == .discover && view?.apps.contains { $0.state == .available } == true
    }

    /// A download count as the store shows it: whole below 10,000, then short; nil for 0 or none.
    static func downloadsText(_ n: Int?, lang: String = Lang.current) -> String? {
        guard let n, n >= 1 else { return nil }
        if n == 1 { return lang == "zh" ? "1 次下载" : "1 download" }
        let short: String
        if n >= 10_000 {
            short = n.formatted(.number.notation(.compactName).precision(.fractionLength(0...1)).locale(Locale(identifier: lang == "zh" ? "zh-CN" : "en")))
        } else {
            short = n.formatted(.number.locale(Locale(identifier: lang == "zh" ? "zh-CN" : "en")))
        }
        return lang == "zh" ? "\(short) 次下载" : "\(short) downloads"
    }

    /// Bytes as the progress line writes them: one decimal below 10 MB.
    static func megabytes(_ n: Double) -> String {
        String(format: n < 10_485_760 ? "%.1f MB" : "%.0f MB", n / 1_048_576)
    }

    static func cardButton(_ app: StoreApp, git: Bool, canOpen: Bool) -> StoreCardButton {
        switch app.state {
        case .available: return .install
        case .update: return .upgrade
        case .installed: return canOpen ? .open : .installed
        case .unreleased: return git ? .fromSource : .unreleased
        case .legacy: return .legacy
        }
    }

    /// Every change the details offer for the app, as Store.tsx `Detail` decides it.
    static func actions(_ app: StoreApp, git: Bool) -> [StoreAction] {
        var out: [StoreAction] = []
        let i = app.installed
        if app.state == .available { out.append(.install) }
        if app.state == .update { out.append(.upgrade) }
        if app.state == .update && i?.source == "modified" { out.append(.replaceUpgrade) }
        if git && (app.state == .available || app.state == .unreleased || (i != nil && i?.origin != "source")) { out.append(.fromSource) }
        if i?.source != nil { out.append(.rebuild) }
        if i != nil { out.append(.remove) }
        return out
    }

    /// The tick "with source you can change": only for an install whose release has a source package.
    static func offersWithSource(_ app: StoreApp) -> Bool {
        app.state == .available && app.latest?.sourcePackage == true
    }

    /// How many catalog apps a Space with none of them could install: the first-use card shows
    /// while there are some. A Space that has any catalog app, or an old deployment of one, has chosen already.
    static func welcomeOffers(_ view: StoreView?) -> Int {
        guard let view, !view.apps.contains(where: { $0.installed != nil || $0.state == .legacy }) else { return 0 }
        return view.apps.filter { $0.state == .available }.count
    }
}

/// The add-app dialog's rules (src/web/AppForms.tsx): a new app's name, the one made from its
/// title until one is typed, and a link app's address.
enum NewAppRules {
    /// `^[a-z0-9][a-z0-9._-]{0,63}$`
    static func validName(_ name: String) -> Bool {
        guard let first = name.unicodeScalars.first, name.unicodeScalars.count <= 64 else { return false }
        let start = CharacterSet(charactersIn: "abcdefghijklmnopqrstuvwxyz0123456789")
        let rest = start.union(CharacterSet(charactersIn: "._-"))
        return start.contains(first) && name.unicodeScalars.allSatisfy { rest.contains($0) }
    }

    /// A name from the title: lowercase ASCII words joined by dashes, at most 64 characters.
    static func slug(_ title: String) -> String {
        let folded = title.lowercased().decomposedStringWithCompatibilityMapping
        var out = ""
        var dash = false
        for u in folded.unicodeScalars {
            if ("a"..."z").contains(u) || ("0"..."9").contains(u) {
                if dash && !out.isEmpty { out.append("-") }
                dash = false
                out.unicodeScalars.append(u)
            } else if u.properties.generalCategory != .nonspacingMark {
                dash = true
            }
        }
        return String(out.prefix(64)).trimmingCharacters(in: CharacterSet(charactersIn: "-"))
    }

    static func validLink(_ link: String) -> Bool {
        let l = link.trimmingCharacters(in: .whitespacesAndNewlines)
        return l.hasPrefix("http://") || l.hasPrefix("https://")
    }

    /// What the Space Assistant is asked after a new app is made (the web's `create.ask`).
    static func ask(name: String, what: String, lang: String = Lang.current) -> String {
        if lang == "zh" {
            return "请做出应用 \(name)：它已经从模板建在本 workspace 的 app-src/\(name)/ 下（先读那里的 AGENTS.md）。它要做的是：\(what)\n直接修改那里的文件，保持 space.yaml 合法（spec 2），然后运行 `space app build \(name)` 并确认它能正常响应。最后告诉我你做了什么。"
        }
        return "Build the app \(name), made from the template in app-src/\(name)/ of this workspace (read its AGENTS.md first). What it should do: \(what)\nChange the files there, keep space.yaml valid (spec 2), then run `space app build \(name)` and check that it answers. Tell me what you made."
    }
}

/// What uninstalling an app from its tile does and which route does it (src/web/AppForms.tsx
/// `UninstallForm`): the hub's route for a peer's app, the panel's otherwise. An app a connected
/// Space shares is installed there and cannot be uninstalled here.
struct AppRemoval: Equatable {
    var name: String
    var peer: String?
    var port: Int?
    var manifestOnly: Bool
    var title: String

    var path: String {
        if let peer { return "/api/peers/\(SpacePath.escape(peer))/apps/\(SpacePath.escape(name))" }
        return "/api/apps/\(SpacePath.escape(name))"
    }

    /// A package app (spec 2) is refused by the apps route; the package lifecycle removes it instead.
    var packagePath: String? { peer == nil ? "/api/panel/packages/apps/\(SpacePath.escape(name))" : nil }

    static func isPackageRefusal(_ status: Int, _ message: String) -> Bool {
        status == 409 && message.contains("package lifecycle")
    }

    /// The entry's removal, when its tile may offer one.
    static func of(_ entry: CatalogueEntry) -> AppRemoval? {
        guard entry.kind == .app, entry.builtinID == nil, let facts = entry.app, facts.connection == nil else { return nil }
        return AppRemoval(name: facts.name, peer: entry.peer, port: facts.port, manifestOnly: facts.manifestOnly, title: entry.displayTitle())
    }
}
