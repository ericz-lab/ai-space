import Foundation

/// The App Store on this phone (docs/app-catalog.md#the-app-store, src/web/AppCatalog.tsx
/// `useCatalog`): the catalog, and every change to it one at a time, with the owner's yes asked
/// over the page for a publisher this Space does not trust yet and for an update over source they
/// changed. Each change answers whether it went through; a refusal joins the ones before it in the
/// same run (so Update all lists every app that failed), and the catalog is read again after every
/// change. While an install, upgrade or build waits for its answer, its step is read every half second.
@MainActor
final class AppStoreStore: HubStore {
    enum How: Equatable { case install, upgrade, source, remove }

    struct Working: Equatable {
        var app: String
        var how: How
    }

    struct TrustAsk: Equatable, Identifiable {
        var app: String
        var publisher: StoreAnswer.Publisher
        var id: String { app }
    }

    @Published private(set) var view: StoreView?
    @Published private(set) var busy = false
    @Published private(set) var working: Working?
    @Published private(set) var progress: StoreProgress?
    /// The apps changed in this visit, for the line at the bottom.
    @Published private(set) var done: [String] = []
    /// Why changes were refused, one line each.
    @Published private(set) var failure = ""
    @Published private(set) var askTrust: TrustAsk?
    /// The app whose update would replace source the owner changed.
    @Published private(set) var askSource: String?
    // View state lives here, as on the other pages (no `@State`).
    @Published var tab = StoreTab.discover
    @Published var query = ""
    /// Batch Install: the ticks show only while it is on, and leaving it forgets them.
    @Published var selecting = false { didSet { if !selecting { picked = [] } } }
    @Published var picked: Set<String> = []
    /// The details' tick "with source you can change", on by default.
    @Published var withSource = true
    @Published var confirmingRemove: String?
    /// The app whose details are pushed (a debug launch switch can set it).
    @Published var detail: String?

    /// Called after each change that went through: the launcher reads its catalogue again and pins a new app.
    var onChange: (StoreChange) -> Void = { _ in }

    private let fetch: (String) async throws -> Data
    private let send: (String, String, [String: Any]) async throws -> (status: Int, data: Data)
    private let sleep: (Double) async -> Void
    private var refreshNext = false
    private var pending: CheckedContinuation<Bool, Never>?
    private var poller: Task<Void, Never>?
    /// The page is on show and the app in front: only then is a change's step read.
    private(set) var onShow = false

    init(api: SpaceAPI, fetch: ((String) async throws -> Data)? = nil,
         send: ((String, String, [String: Any]) async throws -> (status: Int, data: Data))? = nil,
         sleep: ((Double) async -> Void)? = nil) {
        self.fetch = fetch ?? { try await api.data($0) }
        // A change answers when everything is done: a download, a build, a start.
        self.send = send ?? { method, path, body in try await api.answer(method, path, json: body, timeout: 1800) }
        self.sleep = sleep ?? { try? await Task.sleep(nanoseconds: UInt64($0 * 1_000_000_000)) }
        super.init(api: api)
    }

    override func load() async throws {
        let fresh = refreshNext
        refreshNext = false
        view = try Hub.decode(StoreView.self, from: try await fetch("/api/app-catalog\(fresh ? "?refresh=1" : "")"))
    }

    /// Refresh: the catalog read now, not the Space's copy of the last 6 hours.
    func reread() async {
        refreshNext = true
        await refresh()
    }

    var updates: [StoreApp] { view?.updates ?? [] }
    var shown: [StoreApp] { view.map { StoreRules.tabApps($0.apps, tab, query: query) } ?? [] }
    var canSelect: Bool { StoreRules.canSelect(view, tab: tab) }
    var ticking: Bool { selecting && canSelect }

    /// The app being changed and how, so only the button that started it says so.
    func doing(_ app: String) -> How? { working?.app == app ? working?.how : nil }
    func progress(_ app: String) -> StoreProgress? { working?.app == app && progress?.app == app ? progress : nil }

    // MARK: Changes

    func install(_ app: String, _ req: StoreRequest = .package) async {
        await run { _ = await self.change(app, kind: "install", req) }
    }

    func upgrade(_ app: String, _ req: StoreRequest = StoreRequest()) async {
        await run { _ = await self.change(app, kind: "upgrade", req) }
    }

    /// Build what is in app-src/<app> and run it in place of the installed version.
    func rebuild(_ app: String) async {
        await run {
            await self.one(app, how: .source, method: "POST", path: "/api/studio/apps/\(SpacePath.escape(app))/build", action: .rebuilt)
        }
    }

    /// The package lifecycle's removal: the app stops and leaves the panel; its data and app-src/<app> stay.
    func remove(_ app: String) async {
        await run {
            await self.one(app, how: .remove, method: "DELETE", path: "/api/panel/packages/apps/\(SpacePath.escape(app))", action: .removed)
        }
        confirmingRemove = nil
    }

    /// The ticked apps one after the other, with their source; the first refusal stops the rest.
    func installPicked() async {
        let order = StoreRules.discoverOrder(view?.apps ?? []).map(\.name).filter(picked.contains)
        await run {
            for name in order {
                guard await self.change(name, kind: "install", StoreRequest(withSource: true)) else { break }
                self.picked.remove(name)
            }
            self.selecting = false
        }
    }

    /// Every app with a newer release, one after the other; a refusal stops none of the others.
    func updateAll() async {
        let names = updates.map(\.name)
        await run {
            for name in names { _ = await self.change(name, kind: "upgrade", StoreRequest()) }
        }
    }

    /// The owner's answer to the question on show.
    func answer(_ yes: Bool) {
        let p = pending
        pending = nil
        askTrust = nil
        askSource = nil
        p?.resume(returning: yes)
    }

    /// Runs changes with the store busy, then reads the catalog again.
    private func run(_ work: @escaping () async -> Void) async {
        guard !busy else { return }
        failure = ""
        busy = true
        await work()
        await refresh()
        busy = false
    }

    private func fail(_ line: String) {
        failure = failure.isEmpty ? line : failure + "\n" + line
    }

    private func report(_ c: StoreChange) {
        done = done.filter { $0 != c.app } + [c.app]
        onChange(c)
    }

    private func ask(_ question: () -> Void) async -> Bool {
        await withCheckedContinuation { c in
            pending = c
            question()
        }
    }

    private var pagesOnShow = 0
    private var inFront = true

    /// A Store page (the list, an app's details) came on show or went.
    func page(shown: Bool) {
        pagesOnShow = max(0, pagesOnShow + (shown ? 1 : -1))
        setOnShow(pagesOnShow > 0 && inFront)
    }

    /// The app came to the front or left it.
    func scene(active: Bool) {
        inFront = active
        setOnShow(pagesOnShow > 0 && inFront)
    }

    /// The page came on show or went (closed, covered, the app in the background). A change goes on
    /// either way and reads the catalog when it ends; only its step stops being read meanwhile.
    func setOnShow(_ on: Bool) {
        guard on != onShow else { return }
        onShow = on
        if on {
            if let w = working, w.how != .remove, poller == nil { startPoller(w) }
        } else {
            poller?.cancel()
            poller = nil
        }
    }

    /// One install or upgrade, asking about an untrusted publisher and changed source on the way.
    func change(_ app: String, kind: String, _ request: StoreRequest) async -> Bool {
        let before = view?.app(app)?.installed?.version
        var req = request
        begin(Working(app: app, how: req.from == "source" ? .source : (kind == "install" ? .install : .upgrade)))
        defer { end() }
        let path = "/api/app-catalog/\(SpacePath.escape(app))/\(kind)"
        do {
            var a = try await post(path, req)
            if !a.ok, a.code == "trust-required", let publisher = a.publisher {
                guard await ask({ askTrust = TrustAsk(app: app, publisher: publisher) }) else { return false }
                req.trust = true
                a = try await post(path, req)
            }
            if !a.ok, a.code == "source-modified" {
                guard await ask({ askSource = app }) else { return false }
                req.replaceSource = true
                a = try await post(path, req)
            }
            guard a.ok else {
                fail("\(app): \(a.error ?? "failed")")
                return false
            }
            report(StoreChange(app: app, action: kind == "install" ? .installed : .upgraded))
            return true
        } catch {
            // The answer was lost, not refused: wait until the Space is done with the app (so Update
            // all does not start the next one meanwhile) and judge by what the catalog says then.
            if StoreRules.answerLost(error) {
                await waitWhileWorking(app)
                await refresh()
                if StoreRules.landed(kind: kind, before: before, after: view?.app(app)) {
                    report(StoreChange(app: app, action: kind == "install" ? .installed : .upgraded))
                    return true
                }
            }
            fail("\(app): \(Self.message(error))")
            return false
        }
    }

    /// Reads the Space's changes in flight until `app` is no longer among them; a Space without the
    /// route, or one that cannot be reached for the length of an install, ends the wait.
    private func waitWhileWorking(_ app: String) async {
        for _ in 0..<1800 {
            if Task.isCancelled { return }
            do {
                let rows = try Hub.rows(StoreProgress.self, "progress", from: try await fetch("/api/app-catalog/progress"))
                if !rows.contains(where: { $0.app == app }) { return }
            } catch {
                if !StoreRules.answerLost(error) { return }
            }
            await sleep(1)
        }
    }

    private func one(_ app: String, how: How, method: String, path: String, action: StoreChange.Action) async {
        begin(Working(app: app, how: how))
        defer { end() }
        do {
            let r = try await send(method, path, [:])
            let a = StoreAnswer.read(r.data, status: r.status)
            if a.ok { report(StoreChange(app: app, action: action)) } else { fail("\(app): \(a.error ?? "failed")") }
        } catch {
            fail("\(app): \(Self.message(error))")
        }
    }

    private func post(_ path: String, _ req: StoreRequest) async throws -> StoreAnswer {
        let r = try await send("POST", path, req.body)
        if r.status == 401 || r.status == 403 { throw SpaceAPIError.authenticationRequired }
        return StoreAnswer.read(r.data, status: r.status)
    }

    private func begin(_ w: Working) {
        working = w
        progress = nil
        poller?.cancel()
        poller = nil
        guard w.how != .remove, onShow else { return }
        startPoller(w)
    }

    private func startPoller(_ w: Working) {
        poller = Task { [weak self] in
            while !Task.isCancelled {
                guard let self else { return }
                if let data = try? await self.fetch("/api/app-catalog/progress"),
                   let rows = try? Hub.rows(StoreProgress.self, "progress", from: data), !Task.isCancelled {
                    let mine = rows.first { $0.app == w.app }
                    if self.working == w, self.progress != mine { self.progress = mine }
                }
                await self.sleep(0.5)
            }
        }
    }

    private func end() {
        poller?.cancel()
        poller = nil
        working = nil
        progress = nil
    }
}

/// The App Store tile's badge: installed apps with a newer release, counted by the Space from the
/// catalogs it has cached (`GET /api/app-catalog/updates`), so asking never waits for the network.
/// Asked when the catalogue loads, every 5 minutes while the app is in front, and after each change.
@MainActor
final class StoreUpdates: ObservableObject {
    @Published private(set) var count = 0
    private let fetch: (String) async throws -> Data
    private var asking = false

    init(api: SpaceAPI, fetch: ((String) async throws -> Data)? = nil) {
        self.fetch = fetch ?? { try await api.data($0) }
    }

    func refresh() async {
        guard !asking else { return }
        asking = true
        defer { asking = false }
        struct Body: Decodable { var count: Int? }
        // A Space older than the route, or one that cannot be asked, shows no badge.
        let n = (try? await fetch("/api/app-catalog/updates")).flatMap { try? JSONDecoder().decode(Body.self, from: $0) }?.count ?? 0
        if n != count { count = n }
    }
}

/// The first-use card of a Space with no catalog app on it (src/web/AppCatalog.tsx
/// `CatalogWelcome`): how many apps the store offers, asked once per launch; Not now hides it on
/// this phone for this Space.
@MainActor
final class StoreWelcome: ObservableObject {
    @Published private(set) var offers = 0
    private let fetch: (String) async throws -> Data
    private let defaults: UserDefaults
    private let key: String
    private var asked = false

    init(api: SpaceAPI, space: String, defaults: UserDefaults = .standard, fetch: ((String) async throws -> Data)? = nil) {
        self.fetch = fetch ?? { try await api.data($0) }
        self.defaults = defaults
        key = "catalogWelcomeDismissed.\(space)"
    }

    var dismissed: Bool { defaults.bool(forKey: key) }

    func check() async {
        guard !asked, !dismissed else { return }
        asked = true
        let view = (try? await fetch("/api/app-catalog")).flatMap { try? Hub.decode(StoreView.self, from: $0) }
        offers = StoreRules.welcomeOffers(view)
        if offers == 0 { asked = view == nil ? false : true }
    }

    /// Not now: hidden on this phone for this Space.
    func dismiss() {
        defaults.set(true, forKey: key)
        offers = 0
    }

    /// Opening the store, or a change in it, puts the card away for this launch.
    func hide() { offers = 0; asked = true }
}

/// The add-app dialog (src/web/AppForms.tsx `AddForm`): a new app made by Studio from a title, a
/// name and what it should do, or a link app resolved from an address.
@MainActor
final class AddAppStore: ObservableObject, Identifiable {
    enum Mode: String, CaseIterable, Identifiable {
        case new, link
        var id: String { rawValue }
    }

    struct Made: Equatable {
        var app: String
        var version: String
        var dir: String
        var description: String
    }

    @Published var mode = Mode.new { didSet { if mode != oldValue { error = "" } } }
    @Published var link = ""
    @Published var title = "" { didSet { if !nameTouched { name = NewAppRules.slug(title) } } }
    @Published var name = ""
    @Published var nameTouched = false
    @Published var what = ""
    @Published private(set) var busy = false
    @Published private(set) var error = ""
    /// The screen a made or linked app is pinned to.
    let screen: String

    private let send: (String, String, [String: Any]) async throws -> (status: Int, data: Data)

    init(api: SpaceAPI, screen: String, send: ((String, String, [String: Any]) async throws -> (status: Int, data: Data))? = nil) {
        self.screen = screen
        // Making an app installs its template, which waits for it to start.
        self.send = send ?? { method, path, body in try await api.answer(method, path, json: body, timeout: 600) }
    }

    /// What was typed is not lost to a stray swipe.
    var dirty: Bool { ![link, title, name, what].allSatisfy { $0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty } }

    func setName(_ value: String) {
        name = value
        nameTouched = true
    }

    /// `POST /api/studio/apps`: the template copied, packed and installed.
    func create() async -> Made? {
        let n = name.trimmingCharacters(in: .whitespacesAndNewlines)
        let w = what.trimmingCharacters(in: .whitespacesAndNewlines)
        guard NewAppRules.validName(n) else { error = String(localized: "A name is lowercase letters, digits, dots or dashes, starting with a letter or digit"); return nil }
        guard !w.isEmpty else { error = String(localized: "Say in a sentence or two what the app should do"); return nil }
        var body: [String: Any] = ["name": n, "description": w]
        let t = title.trimmingCharacters(in: .whitespacesAndNewlines)
        if !t.isEmpty { body["title"] = t }
        struct Answer: Decodable {
            struct Build: Decodable { var app: String; var version: String }
            var dir: String
            var build: Build
        }
        guard let data = await go("POST", "/api/studio/apps", body), let a = try? Hub.decode(Answer.self, from: data) else { return nil }
        return Made(app: a.build.app, version: a.build.version, dir: a.dir, description: w)
    }

    /// `POST /api/apps { link }`: the app id of the link app made.
    func save() async -> String? {
        let l = link.trimmingCharacters(in: .whitespacesAndNewlines)
        guard NewAppRules.validLink(l) else { error = String(localized: "Enter a link (a repository or a service address)"); return nil }
        struct Answer: Decodable {
            struct App: Decodable { var id: String?; var name: String? }
            var app: App?
        }
        guard let data = await go("POST", "/api/apps", ["link": l]) else { return nil }
        let app = (try? Hub.decode(Answer.self, from: data))?.app
        return app?.id ?? app?.name ?? ""
    }

    private func go(_ method: String, _ path: String, _ body: [String: Any]) async -> Data? {
        guard !busy else { return nil }
        error = ""
        busy = true
        defer { busy = false }
        do {
            let r = try await send(method, path, body)
            if r.status == 401 || r.status == 403 { throw SpaceAPIError.authenticationRequired }
            let a = StoreAnswer.read(r.data, status: r.status)
            guard (200..<300).contains(r.status), a.ok else {
                error = a.error ?? "HTTP \(r.status)"
                return nil
            }
            return r.data
        } catch {
            self.error = HubStore.message(error)
            return nil
        }
    }
}

/// Uninstalling an app from its tile (src/web/AppForms.tsx `UninstallForm`): what happens to it,
/// then the request, to the hub's route for a peer's app. A package app (spec 2), which the apps
/// route refuses, goes through the package lifecycle instead.
@MainActor
final class AppUninstall: ObservableObject, Identifiable {
    let removal: AppRemoval
    @Published private(set) var busy = false
    @Published private(set) var error = ""
    private let send: (String, String, [String: Any]) async throws -> (status: Int, data: Data)

    init(api: SpaceAPI, removal: AppRemoval, send: ((String, String, [String: Any]) async throws -> (status: Int, data: Data))? = nil) {
        self.removal = removal
        self.send = send ?? { method, path, body in try await api.answer(method, path, json: body, timeout: 120) }
    }

    func run() async -> Bool {
        guard !busy else { return false }
        busy = true
        error = ""
        defer { busy = false }
        do {
            var r = try await send("DELETE", removal.path, [:])
            var a = StoreAnswer.read(r.data, status: r.status)
            if !a.ok, AppRemoval.isPackageRefusal(r.status, a.error ?? ""), let path = removal.packagePath {
                r = try await send("DELETE", path, [:])
                a = StoreAnswer.read(r.data, status: r.status)
            }
            if r.status == 401 || r.status == 403 { throw SpaceAPIError.authenticationRequired }
            guard (200..<300).contains(r.status), a.ok else {
                error = a.error ?? "HTTP \(r.status)"
                return false
            }
            return true
        } catch {
            self.error = HubStore.message(error)
            return false
        }
    }
}
