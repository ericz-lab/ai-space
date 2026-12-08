import Foundation

/// What one of the Space's pages has read, asked from the Space with its session each time the
/// page comes up and when it is pulled down. Nothing is kept on the phone.
@MainActor
class HubStore: ObservableObject {
    let api: SpaceAPI
    @Published private(set) var isLoading = false
    /// The first answer has arrived.
    @Published private(set) var loaded = false
    /// Why the last read failed, until one succeeds.
    @Published private(set) var error: String?
    /// Why the last change was not taken, until the next one is.
    @Published var saveError: String?
    @Published private(set) var isSaving = false
    /// A refresh was asked for while one was on its way (the window or filter changed): read again after it.
    private var again = false

    init(api: SpaceAPI) {
        self.api = api
    }

    /// Subclasses read their routes here.
    func load() async throws {}

    func refresh() async {
        if isLoading {
            again = true
            return
        }
        isLoading = true
        repeat {
            again = false
            do {
                try await load()
                error = nil
                loaded = true
            } catch where Task.isCancelled || (error as? URLError)?.code == .cancelled || error is CancellationError {
                // The page that asked went away; nothing was learnt.
            } catch {
                self.error = Self.message(error)
            }
        } while again
        isLoading = false
    }

    /// One change to the Space; the page reads again after it.
    func save(_ work: () async throws -> Void) async {
        guard !isSaving else { return }
        isSaving = true
        do {
            try await work()
            saveError = nil
        } catch {
            saveError = Self.message(error)
        }
        isSaving = false
    }

    static func message(_ error: Error) -> String {
        switch error as? SpaceAPIError {
        case .authenticationRequired: return String(localized: "Sign in to this Space first.")
        case .http(let code, let text): return "\(text) (HTTP \(code))"
        case .invalidResponse: return String(localized: "The Space's answer could not be read.")
        case nil: return error.localizedDescription
        }
    }

    /// Names and icons of every app, headless and hidden ones too; a failure leaves the bare names.
    /// Asked once, beside the page's own rows, which do not wait for it.
    @Published private(set) var labels: [String: AppLabel] = [:]
    private var askedLabels = false

    func loadLabels() {
        Task { await fetchLabels() }
    }

    /// For a page that orders its rows by these names: it waits, so the rows do not move under the reader.
    func fetchLabels() async {
        guard !askedLabels else { return }
        askedLabels = true
        guard let data = try? await api.data("/api/apps?all=1"), let apps = try? Hub.rows(AppLabel.self, "apps", from: data) else {
            askedLabels = false
            return
        }
        // Keyed by id: a peer's app is `<peer>/<app>`, as its calls and model rows name it.
        labels = Dictionary(apps.map { ($0.id ?? $0.name, $0) }, uniquingKeysWith: { a, _ in a })
    }

    func title(_ app: String) -> String { labels[app]?.displayTitle ?? app }
}

final class TasksStore: HubStore {
    @Published private(set) var tasks: [SpaceTask] = []
    @Published private(set) var options: [ModelChoice] = []
    /// On a hub, each peer's tasks after the local ones, each peer read on its own.
    @Published private(set) var peers: [PeerTasks] = []
    /// A peer's own model choices, read when one of its tasks opens.
    @Published private(set) var peerOptions: [String: [ModelChoice]] = [:]
    /// Runs and their errors by task key (TaskPaths.key).
    @Published private(set) var runs: [String: [TaskRun]] = [:]
    @Published private(set) var runErrors: [String: String] = [:]

    private let fetch: (String) async throws -> Data
    private let patch: (String, [String: Any]) async throws -> Data

    init(api: SpaceAPI, fetch: ((String) async throws -> Data)? = nil, patch: ((String, [String: Any]) async throws -> Data)? = nil) {
        self.fetch = fetch ?? { try await api.data($0) }
        self.patch = patch ?? { try await api.send("PATCH", $0, json: $1) }
        super.init(api: api)
    }

    override func load() async throws {
        if options.isEmpty {
            Task {
                guard let data = try? await fetch(TaskPaths.models(nil)) else { return }
                options = (try? Hub.rows(ModelChoice.self, "models", from: data)) ?? []
            }
        }
        async let names: Void = fetchLabels()
        async let peerList = try? fetch("/api/peers")
        let fresh = try Hub.rows(SpaceTask.self, "tasks", from: try await fetch(TaskPaths.base(nil)))
        await names
        tasks = fresh
        let peerNames = ((await peerList).flatMap { try? Hub.rows(PeerStatus.self, "peers", from: $0) } ?? []).map(\.name).sorted()
        // A refresh keeps what a peer showed until its answer is in.
        peers = peerNames.map { name in peers.first { $0.peer == name } ?? PeerTasks(peer: name) }
        await withTaskGroup(of: PeerTasks.self) { group in
            for name in peerNames { group.addTask { await self.loadPeer(name) } }
            for await p in group {
                if let i = peers.firstIndex(where: { $0.peer == p.peer }) { peers[i] = p }
            }
        }
    }

    private func loadPeer(_ peer: String) async -> PeerTasks {
        do {
            return PeerTasks.read(peer: peer, data: try await fetch(TaskPaths.base(peer)))
        } catch SpaceAPIError.http(let status, let text) where PeerAppModels.isOlderCore(status: status, error: text) {
            return PeerTasks(peer: peer, old: true)
        } catch {
            return PeerTasks(peer: peer, error: Self.message(error))
        }
    }

    /// The tasks by app, apps by title, tasks by name.
    var groups: [(app: String, tasks: [SpaceTask])] { groups(tasks) }

    func groups(_ list: [SpaceTask], peer: String? = nil) -> [(app: String, tasks: [SpaceTask])] {
        let key = { (app: String) in peer.map { "\($0)/\(app)" } ?? app }
        return Dictionary(grouping: list, by: \.app)
            .map { (app: $0.key, tasks: $0.value.sorted { $0.name < $1.name }) }
            .sorted { title(key($0.app)).localizedCaseInsensitiveCompare(title(key($1.app))) == .orderedAscending }
    }

    /// Every task on the page, here and on the peers, for the counts.
    var allTasks: [SpaceTask] { tasks + peers.flatMap { $0.tasks ?? [] } }

    func task(_ id: String, peer: String? = nil) -> SpaceTask? {
        guard let peer else { return tasks.first { $0.id == id } }
        return peers.first { $0.peer == peer }?.tasks?.first { $0.id == id }
    }

    func options(peer: String?) -> [ModelChoice] { peer.map { peerOptions[$0] ?? [] } ?? options }

    /// A peer's model choices, the first time one of its tasks opens.
    func loadOptions(peer: String) async {
        guard peerOptions[peer] == nil, let data = try? await fetch(TaskPaths.models(peer)) else { return }
        peerOptions[peer] = (try? Hub.rows(ModelChoice.self, "models", from: data)) ?? []
    }

    func loadRuns(_ id: String, peer: String? = nil) async {
        let key = TaskPaths.key(id, peer: peer)
        do {
            runs[key] = try Hub.rows(TaskRun.self, "runs", from: try await fetch(TaskPaths.runs(id, peer: peer)))
            runErrors[key] = nil
        } catch {
            runErrors[key] = Self.message(error)
        }
    }

    /// Sets the model the task runs on from its next run, or returns it to its default with nil.
    func setModel(_ id: String, _ value: String?, peer: String? = nil) async {
        await save {
            let answer = try await patch(TaskPaths.model(id, peer: peer), ["model": value ?? NSNull()])
            struct Body: Decodable { var task: SpaceTask }
            guard let fresh = try? Hub.decode(Body.self, from: answer).task else { return }
            if let peer {
                if let p = peers.firstIndex(where: { $0.peer == peer }), let i = peers[p].tasks?.firstIndex(where: { $0.id == id }) { peers[p].tasks?[i] = fresh }
            } else if let i = tasks.firstIndex(where: { $0.id == id }) {
                tasks[i] = fresh
            }
        }
    }
}

final class ModelUsageStore: HubStore {
    static let windows = ["5h", "24h", "7d", "30d"]
    @Published var window = "24h"
    @Published private(set) var usage: ModelUsage?
    @Published private(set) var calls: [ModelCall] = []

    override func load() async throws {
        loadLabels()
        let asked = window
        async let recent = try? api.data("/api/model/calls?limit=30")
        let fresh = try Hub.decode(ModelUsage.self, from: try await api.data("/api/model/usage?window=\(asked)"))
        let c = await recent
        // The window changed while this one was on its way.
        guard asked == window else { return }
        usage = fresh
        calls = c.flatMap { try? Hub.rows(ModelCall.self, "calls", from: $0) } ?? []
    }
}

final class AppUsageStore: HubStore {
    static let windows = ["7d", "30d", "90d", "all"]
    static let kinds = ["all", "app", "agent", "builtin"]
    @Published var window = "30d"
    @Published var kind = "all"
    @Published private(set) var rows: [AppUsageRow] = []
    /// The same entries over 30 days, for the trend, whatever the window.
    @Published private(set) var month: [String: AppUsageRow] = [:]

    @Published private(set) var devices: [DeviceUsageRow] = []
    @Published private(set) var devicesError: String?
    @Published private(set) var devicesLoaded = false
    private let fetch: (String) async throws -> Data

    init(api: SpaceAPI, fetch: ((String) async throws -> Data)? = nil) {
        self.fetch = fetch ?? { try await api.data($0) }
        super.init(api: api)
    }

    override func load() async throws {
        let (w, k) = (window, kind)
        let q = k == "all" ? "" : "&kind=\(k)"
        devicesLoaded = false
        devicesError = nil
        devices = []
        // Device support can be unavailable on an older Space without hiding application use.
        await loadDevices(window: w)
        let fresh = try Hub.rows(AppUsageRow.self, "usage", from: try await fetch("/api/usage?window=\(w)\(q)"))
        var thirty = fresh
        if w != "30d", let data = try? await fetch("/api/usage?window=30d\(q)") {
            thirty = (try? Hub.rows(AppUsageRow.self, "usage", from: data)) ?? []
        }
        guard w == window, k == kind else { return }
        rows = fresh
        month = Dictionary(thirty.map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a })
    }

    private func loadDevices(window asked: String) async {
        do {
            struct Response: Decodable { var devices: [DeviceUsageRow] }
            let answer = try Hub.decode(Response.self, from: try await fetch("/api/usage/devices?window=\(asked)"))
            guard asked == window, !Task.isCancelled else { return }
            devices = answer.devices
            devicesLoaded = true
        } catch {
            guard asked == window, !Task.isCancelled else { return }
            devicesError = HubStore.message(error)
        }
    }

    var opens: Int { rows.reduce(0) { $0 + $1.opens } }
    var activeMs: Double { rows.reduce(0) { $0 + ($1.activeMs ?? 0) } }
}

final class AppModelsStore: HubStore {
    @Published private(set) var apps: [AppModelRows] = []
    @Published private(set) var options: [ModelChoice] = []
    /// On a hub, each peer's apps after the local ones, each peer read on its own so a slow one
    /// holds up only its part.
    @Published private(set) var peers: [PeerAppModels] = []

    override func load() async throws {
        async let names: Void = fetchLabels()
        async let peerList = try? api.data("/api/peers")
        let data = try await api.data("/api/model/apps")
        await names
        options = (try? Hub.rows(ModelChoice.self, "options", from: data)) ?? []
        apps = try Hub.rows(AppModelRows.self, "apps", from: data)
        let peerNames = ((await peerList).flatMap { try? Hub.rows(PeerStatus.self, "peers", from: $0) } ?? []).map(\.name).sorted()
        peers = peerNames.map { name in peers.first { $0.peer == name } ?? PeerAppModels(peer: name) }
        for name in peerNames {
            Task {
                let fresh = await loadPeer(name)
                if let i = peers.firstIndex(where: { $0.peer == name }) { peers[i] = fresh }
            }
        }
    }

    private func loadPeer(_ peer: String) async -> PeerAppModels {
        do {
            return PeerAppModels.read(peer: peer, data: try await api.data("/api/peers/\(SpacePath.escape(peer))/model/apps"))
        } catch SpaceAPIError.http(let status, let text) where PeerAppModels.isOlderCore(status: status, error: text) {
            return PeerAppModels(peer: peer, old: true)
        } catch {
            return PeerAppModels(peer: peer, error: Self.message(error))
        }
    }

    /// The apps by title.
    var sorted: [AppModelRows] { sorted(apps) }

    func sorted(_ apps: [AppModelRows], peer: String? = nil) -> [AppModelRows] {
        apps.sorted { title($0.app, peer: peer).localizedCaseInsensitiveCompare(title($1.app, peer: peer)) == .orderedAscending }
    }

    /// A peer's app by its own title when the hub lists it (`<peer>/<app>`), else by its name.
    func title(_ app: String, peer: String?) -> String {
        guard let peer else { return title(app) }
        return labels["\(peer)/\(app)"]?.displayTitle ?? app
    }

    /// The hub's icon for a peer's app, else the peer's own (the hub's list leaves out a peer app
    /// with the same link as a local one).
    func icon(_ app: String, peer: String?) -> String? {
        guard let peer else { return labels[app]?.icon }
        return labels["\(peer)/\(app)"]?.icon ?? "/api/peers/\(SpacePath.escape(peer))/apps/\(SpacePath.escape(app))/icon"
    }

    /// Sets the panel's override for an app's calls, or for one tag of them; nil clears it. A peer's
    /// app is saved on that peer, where its calls run.
    func setModel(app: String, peer: String? = nil, tag: String?, _ value: String?) async {
        await save {
            var body: [String: Any] = ["model": value ?? NSNull()]
            if let tag { body["tag"] = tag }
            let path = peer.map { "/api/peers/\(SpacePath.escape($0))/apps/\(SpacePath.escape(app))/model" } ?? "/api/panel/apps/\(SpacePath.escape(app))/model"
            let answer = try await api.send("PATCH", path, json: body)
            guard let fresh = try? Hub.decode(AppModelRows.self, from: answer) else { return }
            if let peer {
                if let p = peers.firstIndex(where: { $0.peer == peer }), let i = peers[p].apps?.firstIndex(where: { $0.app == app }) { peers[p].apps?[i] = fresh }
            } else if let i = apps.firstIndex(where: { $0.app == app }) {
                apps[i] = fresh
            }
        }
    }
}

/// Settings → Models: the agent CLIs on each machine (src/web/MachineClis.tsx), checked again on
/// demand, and a CLI found on the Space's own machine added as a runtime.
final class MachineClisStore: HubStore {
    @Published private(set) var machines: [MachineInventory] = []
    /// The runtime just added; ai-space offers it after a restart.
    @Published private(set) var added: String?
    /// Kinds added here and not running until ai-space restarts.
    @Published private(set) var pending: Set<String> = []

    /// magpie and the runtimes that answer through the built-in gateway, for the link to Settings → Gateway.
    @Published private(set) var gateways = InventoryGateways()

    override func load() async throws {
        let data = try await api.data("/api/model/inventory")
        _ = try MachineInventory.decode(data)
        show(data)
    }

    private func show(_ data: Data) {
        guard let fresh = try? MachineInventory.decode(data) else { return }
        machines = fresh
        gateways = InventoryGateways.decode(data)
    }

    /// Probes every runtime and CLI again now; the answer is the fresh list.
    func recheck() async {
        await save {
            let data = try await api.send("POST", "/api/model/status/probe", json: [:])
            _ = try MachineInventory.decode(data)
            show(data)
        }
    }

    /// Adds the CLI of this kind found on the Space's own machine to runtimes.yaml.
    func add(_ kind: String) async {
        await save {
            struct Added: Decodable { var runtime: String }
            let answer = try await api.send("POST", "/api/model/runtimes", json: ["kind": kind])
            added = (try? Hub.decode(Added.self, from: answer))?.runtime ?? kind
            pending.insert(kind)
        }
        await refresh()
    }
}

/// Settings → Feedback (src/web/FeedbackSettings.tsx, docs/feedback.md): the button on app pages,
/// what happens to what is sent with it, where the Fix Engineer runs and on which model, which apps
/// show the button (a peer's too, on a hub), and the feedback sent lately.
final class FeedbackStore: HubStore {
    @Published private(set) var view: FeedbackView?
    @Published private(set) var items: [FeedbackItem] = []
    /// What the last Fix now said.
    @Published private(set) var notice: String?
    @Published private(set) var fixing = false
    /// Only the answer to the newest change is shown, so a slower earlier one cannot undo a later choice.
    private var saves = 0

    override func load() async throws {
        async let recent = try? api.data("/api/panel/feedback?limit=20")
        view = try Hub.decode(FeedbackView.self, from: try await api.data("/api/panel/feedback/settings"))
        if let data = await recent { items = (try? Hub.rows(FeedbackItem.self, "items", from: data)) ?? items }
    }

    /// Something is being fixed: the list is read again while it is.
    var isActive: Bool { items.contains(where: \.isActive) }

    /// Shows the change at once and saves it; the menu stays usable meanwhile.
    func change(_ change: FeedbackChange) async {
        guard let current = view else { return }
        saves += 1
        let n = saves
        view = current.applying(change)
        saveError = nil
        do {
            let answer = try await api.send("PUT", "/api/panel/feedback/settings", json: change.json)
            if n == saves, let fresh = try? Hub.decode(FeedbackView.self, from: answer) { view = fresh }
        } catch {
            saveError = Self.message(error)
            await refresh()
        }
    }

    /// Starts waiting feedback now: one row (`ids`), or everything waiting here or on a peer.
    func fix(peer: String? = nil, ids: [Int]? = nil) async {
        fixing = true
        defer { fixing = false }
        var body: [String: Any] = [:]
        if let peer { body["peer"] = peer }
        if let ids { body["ids"] = ids }
        do {
            struct Queued: Decodable { var queued: Int }
            let answer = try await api.send("POST", "/api/panel/feedback/fix", json: body)
            let n = (try? Hub.decode(Queued.self, from: answer))?.queued ?? 0
            notice = String(localized: "Sent \(n) to the Fix Engineer.")
            saveError = nil
        } catch {
            saveError = Self.message(error)
        }
        await refresh()
    }
}

final class EventsStore: HubStore {
    @Published private(set) var events: [SpaceEvent] = []
    @Published private(set) var capabilities: [CapabilityApp] = []
    @Published private(set) var deliveries: [Int: [EventDelivery]] = [:]
    @Published private(set) var deliveryErrors: [Int: String] = [:]

    override func load() async throws {
        events = try Hub.rows(SpaceEvent.self, "events", from: try await api.data("/api/events?limit=100"))
        if let data = try? await api.data("/api/capabilities") {
            capabilities = ((try? Hub.rows(CapabilityApp.self, "apps", from: data)) ?? []).filter { !$0.isEmpty }
        }
    }

    func loadDeliveries(_ id: Int) async {
        do {
            deliveries[id] = try Hub.rows(EventDelivery.self, "deliveries", from: try await api.data("/api/events/\(id)"))
            deliveryErrors[id] = nil
        } catch {
            deliveryErrors[id] = Self.message(error)
        }
    }
}

/// Settings › Packages (src/web/Packages.tsx): the packages here and on connected Spaces, each app's
/// process and run mode, install / roll back / remove, and the connections with what they share and
/// may do. An upload not seen to finish is kept (by connection) and checked until the Space says.
final class PackagesStore: HubStore {
    @Published private(set) var catalogue: PackageCatalogue?
    @Published private(set) var links: [SpaceLink] = []
    @Published private(set) var operations: [PackageOperation] = []
    @Published private(set) var pending: PendingPackage?
    /// What the pending upload is doing now, in words.
    @Published private(set) var progress: String?
    /// A new connection's token, shown once.
    @Published var invite: String?
    @Published private(set) var busy = false

    private let fetch: (String) async throws -> Data
    private let send: (String, String, [String: Any]) async throws -> (status: Int, data: Data)
    private let upload: (Data, [String: String]) async throws -> (status: Int, data: Data)
    private let defaults: UserDefaults
    private let pendingKey: String

    init(api: SpaceAPI, pendingKey: String = "package-operation", defaults: UserDefaults = .standard,
         fetch: ((String) async throws -> Data)? = nil,
         send: ((String, String, [String: Any]) async throws -> (status: Int, data: Data))? = nil,
         upload: ((Data, [String: String]) async throws -> (status: Int, data: Data))? = nil) {
        self.fetch = fetch ?? { try await api.data($0) }
        self.send = send ?? { try await api.answer($0, $1, json: $2) }
        self.upload = upload ?? { try await api.sendBytes("POST", "/api/panel/packages", body: $0, headers: $1) }
        self.defaults = defaults
        self.pendingKey = pendingKey
        pending = defaults.data(forKey: pendingKey).flatMap { try? JSONDecoder().decode(PendingPackage.self, from: $0) }
        super.init(api: api)
    }

    override func load() async throws {
        catalogue = try Hub.decode(PackageCatalogue.self, from: try await fetch("/api/panel/package-catalogue"))
        if let data = try? await fetch("/api/panel/connections") {
            links = (try? Hub.rows(SpaceLink.self, "connections", from: data)) ?? []
        }
        if let data = try? await fetch("/api/panel/packages") {
            operations = (try? Hub.rows(PackageOperation.self, "operations", from: data)) ?? []
        }
    }

    private func remember(_ p: PendingPackage?) {
        pending = p
        if let p, let data = try? JSONEncoder().encode(p) { defaults.set(data, forKey: pendingKey) } else { defaults.removeObject(forKey: pendingKey) }
    }

    /// One change, then everything read again; its refusal is the save error.
    @discardableResult
    func act(_ work: () async throws -> Void) async -> Bool {
        guard !busy else { return false }
        busy = true
        saveError = nil
        defer { busy = false }
        do {
            try await work()
            await refresh()
            return true
        } catch {
            saveError = Self.message(error)
            await refresh()
            return false
        }
    }

    private func call(_ method: String, _ path: String, _ body: [String: Any] = [:]) async throws -> Data {
        let (status, data) = try await send(method, path, body)
        return try SpaceWrite.checked(status, data)
    }

    private func appPath(_ app: String, _ rest: String = "") -> String { "/api/panel/packages/apps/\(SpacePath.escape(app))\(rest)" }
    private func linkPath(_ link: SpaceLink) -> String { "/api/panel/connections/\(SpacePath.escape(link.id))" }

    func control(_ app: PackageApp, _ c: PackageRules.Control) async {
        let action: String = { switch c { case .start: return "start"; case .stop: return "stop"; case .restart: return "restart" } }()
        await act { try await call("POST", appPath(app.app, "/runtime"), ["action": action]) }
    }

    func setMode(_ app: PackageApp, _ mode: String) async {
        await act { try await call("POST", appPath(app.app, "/runtime"), PackageRules.modeBody(mode, declared: app.runtime?.declaredMode)) }
    }

    func rollback(_ app: PackageApp, to operation: PackageOperation) async {
        await act { try await call("POST", appPath(app.app, "/rollback"), ["operationId": operation.id]) }
    }

    func remove(_ app: PackageApp) async {
        await act { try await call("DELETE", appPath(app.app)) }
    }

    /// Installs (or upgrades) a package file. The id goes first into the pending record, so an answer
    /// that never comes can still be checked.
    func install(_ file: Data, unsigned: Bool, upgrade: Bool, id: String = UUID().uuidString.lowercased()) async {
        guard pending == nil else { return }
        let p = PendingPackage(id: id, upgrade: upgrade)
        remember(p)
        progress = String(localized: "Uploading and installing…")
        await act {
            let (status, data) = try await upload(file, PackageRules.uploadHeaders(id: id, unsigned: unsigned, upgrade: upgrade))
            struct Step: Decodable { var error: String?; var state: String? }
            struct Body: Decodable { var ok: Bool?; var error: String?; var change: Step?; var operation: Step? }
            let body = try? JSONDecoder().decode(Body.self, from: data)
            let state = body?.change?.state ?? body?.operation?.state
            if let state, !["pending", "installing"].contains(state) { remember(nil) }
            progress = nil
            if !(200..<300).contains(status) || body?.ok == false {
                throw SpaceAPIError.http(status, body?.error ?? body?.change?.error ?? body?.operation?.error ?? String(localized: "Installation failed"))
            }
        }
    }

    /// Looks the pending upload up; done once it is no longer pending or installing.
    func check() async {
        guard let p = pending else { return }
        do {
            let rows = try Hub.rows(PackageOperation.self, p.listKey, from: try await fetch(p.listPath))
            guard let op = rows.first(where: { $0.id == p.id }) else {
                progress = String(localized: "Not recorded yet. The upload may still be arriving; check again before retrying.")
                return
            }
            progress = PackageOperation.stateText(op.state)
            if !op.running {
                remember(nil)
                await refresh()
            }
        } catch {
            saveError = Self.message(error)
        }
    }

    /// Forgets the pending upload; the Space's work goes on.
    func dismissPending() {
        remember(nil)
        progress = nil
    }

    /// Turns a connection on or off. The connection itself stays.
    func setEnabled(_ link: SpaceLink, _ on: Bool) async {
        await act { try await call("PATCH", linkPath(link), ["enabled": on]) }
    }

    /// Shares one of this Space's apps over a connection, or stops sharing it.
    func setShared(_ link: SpaceLink, app: String, _ on: Bool) async {
        await act { try await call("PATCH", linkPath(link), ["apps": PackageRules.apps(link.apps ?? [], toggling: app, on: on)]) }
    }

    /// The name the other Space has here; empty uses the name it gives itself.
    func setAlias(_ link: SpaceLink, _ alias: String) async {
        let a = alias.trimmingCharacters(in: .whitespaces)
        await act { try await call("PATCH", linkPath(link), ["alias": a.isEmpty ? NSNull() : a]) }
    }

    func setFullTrust(_ link: SpaceLink, _ on: Bool) async {
        await act { try await call("PATCH", linkPath(link), ["fullTrust": on]) }
    }

    func setScope(_ link: SpaceLink, _ scope: String, _ on: Bool) async {
        await act { try await call("PATCH", linkPath(link), ["scopes": PackageRules.scopes(link.scopes ?? [], toggling: scope, on: on)]) }
    }

    func removeLink(_ link: SpaceLink) async {
        await act { try await call("DELETE", linkPath(link)) }
    }

    /// Makes a connection; one a peer makes to this Space answers with its token, shown once.
    @discardableResult
    func addLink(remote: String, outgoing: Bool, endpoint: String, credential: String) async -> Bool {
        await act {
            struct Body: Decodable { var token: String? }
            let data = try await call("POST", "/api/panel/connections", PackageRules.connectionBody(remote: remote, outgoing: outgoing, endpoint: endpoint, credential: credential))
            invite = (try? JSONDecoder().decode(Body.self, from: data))?.token
        }
    }
}

final class InboxStore: HubStore {
    @Published var filter = InboxFilter.all
    @Published private(set) var items: [InboxThread] = []
    @Published private(set) var summary: InboxSummary?

    private struct Body: Decodable {
        var items: Lossy<InboxThread>?
        var summary: InboxSummary?
    }

    private let fetch: (String) async throws -> Data
    private let post: (String, [String: Any]) async throws -> Void
    /// The last change on its way: each one waits for the one before, so a quick second tap is
    /// sent after the first instead of being dropped while the first is saving.
    private var changes: Task<Void, Never>?
    private var pendingChanges = 0

    init(api: SpaceAPI, fetch: ((String) async throws -> Data)? = nil, post: ((String, [String: Any]) async throws -> Void)? = nil) {
        self.fetch = fetch ?? { try await api.data($0) }
        self.post = post ?? { _ = try await api.send("POST", $0, json: $1) }
        super.init(api: api)
    }

    override func load() async throws {
        let asked = filter
        let body = try Hub.decode(Body.self, from: try await fetch("/api/inbox?\(asked.query)&limit=200"))
        guard asked == filter else { return }
        items = body.items?.elements ?? []
        summary = body.summary ?? summary
    }

    func item(_ thread: String) -> InboxThread? { items.first { $0.thread == thread } }

    func mark(_ thread: String, read: Bool? = nil, done: Bool? = nil) async {
        var body: [String: Any] = ["threads": [thread]]
        if let read { body["read"] = read }
        if let done { body["done"] = done }
        // Shown at once; the next read says what the Space kept.
        if let i = items.firstIndex(where: { $0.thread == thread }) {
            if let read { items[i].unread = !read }
            if let done { items[i].done = done }
        }
        await change { try await self.post("/api/inbox/mark", body) }
    }

    func readAll() async {
        await change { try await self.post("/api/inbox/read-all", [:]) }
    }

    /// Sends one change after those already on their way, then reads again once the last of them
    /// is in, so an earlier answer does not undo a later tap shown at once.
    private func change(_ work: @escaping () async throws -> Void) async {
        let previous = changes
        pendingChanges += 1
        let mine = Task { @MainActor in
            await previous?.value
            await self.save(work)
        }
        changes = mine
        await mine.value
        pendingChanges -= 1
        if pendingChanges == 0 { await refresh() }
    }
}

/// One agent's conversation. A turn is a background run on the Space (docs/panel.md#chat): the
/// reply is followed over its event stream and survives the page closing; a stream that breaks
/// is picked up again from the last event seen.
@MainActor
final class ChatStore: ObservableObject {
    struct Bubble: Identifiable, Equatable {
        let id = UUID()
        var isUser: Bool
        var text: String
        var tools: [String] = []
        var activity: ChatActivity?
        /// The turn's work: an approval waiting on the person, or a message they added while it ran.
        var steps: [ChatStep] = []
        /// Messages added to the running turn that the agent has not read yet.
        var pending: [String] = []
        /// The questions among the approvals, by the approval step's id, with the answers once given.
        var asks: [String: Ask] = [:]
        /// What the turn ended with besides the agent's words: an error, a lost connection, a stop.
        var note: String?
        /// The pictures sent with the person's message.
        var images: [ChatImage] = []
        var live = false
        /// A reply of a stored conversation, opened from the history: its runs of calls open folded.
        var historic = false
        /// What the turn's tools did, as chat cards (docs/chat-cards.md); live ones carry their token.
        var cards: [ShownChatCard] = []
    }

    typealias Ask = ChatAsk

    let api: SpaceAPI
    let base: String
    @Published var draft = ""
    /// Pictures to go with the next message (docs/panel.md#agent-chat-images).
    @Published var images: [ChatImage] = []
    @Published var imageError: String?
    @Published private(set) var bubbles: [Bubble] = []
    @Published private(set) var isRunning = false
    /// Stop was pressed and the turn has not ended yet.
    @Published private(set) var stopping = false
    @Published private(set) var sessions: [ChatSessionInfo] = []
    @Published private(set) var error: String?
    private var sessionID: String?
    private var runID: String?
    /// Called when a turn has settled, so the catalogue can show what the agent installed.
    var onTurnSettled: (() -> Void)?

    /// One thread's identity: New Chat and opening an earlier chat start another one, so a late
    /// answer for a steer of the old thread cannot land in the new one.
    private var conversation = UUID()
    /// Turns written while one runs that it could not take, each tied to the message it answers so
    /// its reply is inserted right after that message.
    private struct QueuedTurn {
        let bubble: UUID
        let text: String
        let images: [ChatImage]
        let intentID: String?
        let timezone: String?
    }
    private var queue: [QueuedTurn] = []
    private var pending: [String] = []
    private var steersSeen = 0
    private var stopRequested = false

    /// The state and undo of the conversation's chat cards.
    let cardStores: ChatCardStores

    init(api: SpaceAPI, base: String) {
        self.api = api
        self.base = base
        cardStores = ChatCardStores(api: api, base: base)
    }

    /// Whether a reply's cards may act: no message of the person after it (src/web/Chat.tsx).
    func cardsActionable(_ bubble: Bubble) -> Bool {
        guard let index = bubbles.firstIndex(where: { $0.id == bubble.id }) else { return false }
        return ChatCardRules.actionable(isUser: bubbles.map(\.isUser), at: index)
    }

    var canSend: Bool { !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !images.isEmpty }
    /// Whether the next message continues a conversation the Space keeps, or starts a new one.
    var inSession: Bool { sessionID != nil }

    /// Adds a picture to the next message within the Space's limits; false when it does not fit.
    @discardableResult
    func attach(_ image: ChatImage) -> Bool {
        guard ChatImage.validate(images + [image]) else {
            imageError = String(localized: "Add up to 4 images, 5 MB each and 10 MB in total.")
            return false
        }
        images.append(image)
        imageError = nil
        return true
    }

    func loadSessions() async {
        guard let data = try? await api.data("\(base)/sessions") else { return }
        sessions = (try? Hub.rows(ChatSessionInfo.self, "sessions", from: data)) ?? []
    }

    func newChat() {
        guard !isRunning else { return }
        sessionID = nil
        conversation = UUID()
        bubbles = []
        error = nil
        imageError = nil
    }

    /// Shows a stored conversation; the next message continues it.
    func open(_ session: ChatSessionInfo) async {
        guard !isRunning else { return }
        // Choosing another thread already ends the one on screen: a late answer for a message
        // written in it must not land in the history about to be shown.
        conversation = UUID()
        do {
            let stored = try Hub.rows(ChatStored.self, "messages", from: try await api.data("\(base)/sessions/\(SpacePath.escape(session.sid))"))
            bubbles = stored.compactMap { m in
                let isUser = m.role == "user"
                let steps = isUser ? [] : ChatRows.steps(of: m)
                let cards = isUser ? [] : ShownChatCard.restored(m.cards)
                guard !(m.text ?? "").isEmpty || !steps.isEmpty || !cards.isEmpty else { return nil }
                return Bubble(isUser: isUser, text: m.text ?? "", steps: steps, historic: !isUser, cards: cards)
            }
            sessionID = session.sid
            error = nil
        } catch {
            self.error = HubStore.message(error)
        }
    }

    func send(intentID: String? = nil, timezone: String? = nil) {
        let text = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        let images = self.images
        guard !text.isEmpty || !images.isEmpty else { return }
        draft = ""
        self.images = []
        imageError = nil
        submit(text: text, images: images, intentID: intentID, timezone: timezone)
    }

    /// Sends `text` as it is, leaving the field and its pictures alone: a question asked from
    /// universal search must not take what is being written here, nor send its pictures.
    func send(text: String, intentID: String? = nil, timezone: String? = nil) {
        let text = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return }
        submit(text: text, images: [], intentID: intentID, timezone: timezone)
    }

    private func submit(text: String, images: [ChatImage], intentID: String?, timezone: String?) {
        error = nil
        // A message written while a turn runs joins that turn (docs/runtimes.md#live-chat); a turn
        // that cannot take it is queued and sent next. An intent keeps its own route through chat,
        // so it is queued instead.
        if isRunning {
            if intentID != nil || !queue.isEmpty || stopRequested {
                enqueue(text: text, images: images, intentID: intentID, timezone: timezone)
            } else {
                steer(text: text, images: images, intentID: intentID, timezone: timezone)
            }
            return
        }
        let bubble = Bubble(isUser: true, text: text, images: images)
        bubbles.append(bubble)
        start(QueuedTurn(bubble: bubble.id, text: text, images: images, intentID: intentID, timezone: timezone))
    }

    /// The person's answer to one of the running turn's approvals, or to its questions (`answers`;
    /// nil skips them). Returns nil when it reached the Space, else what the card shows.
    func answer(_ requestID: String, allow: Bool, answers: [String: [String]]? = nil) async -> String? {
        guard let runID else { return String(localized: "The answer did not reach the agent: no turn is running") }
        do {
            _ = try await api.send("POST", "\(base)/runs/\(SpacePath.escape(runID))/approvals/\(SpacePath.escape(requestID))", json: ChatRows.approvalBody(allow: allow, answers: answers))
            return nil
        } catch {
            return String(localized: "The answer did not reach the agent: \(HubStore.message(error))")
        }
    }

    /// Hands the message to the running turn; when that is refused (the turn just ended, or its
    /// runtime has no live chat) it becomes the next turn.
    private func steer(text: String, images: [ChatImage], intentID: String?, timezone: String?) {
        guard let runID else {
            enqueue(text: text, images: images, intentID: intentID, timezone: timezone)
            drain()
            return
        }
        let conversation = self.conversation
        // A picture-only message reads as the panel's label for it (src/web/Chat.tsx).
        let label = text.isEmpty ? "🖼 ×\(images.count)" : text
        markPending(label, add: true)
        var body: [String: Any] = ["message": text]
        if !images.isEmpty { body["images"] = images.map(\.body) }
        Task { [weak self, body] in
            guard let self else { return }
            do {
                _ = try await api.send("POST", "\(base)/runs/\(SpacePath.escape(runID))/steer", json: body)
            } catch {
                // The person moved to another thread while the answer was on its way: the message
                // belongs to the one that is gone, not to the new one.
                guard self.conversation == conversation else { return }
                markPending(label, add: false)
                enqueue(text: text, images: images, intentID: intentID, timezone: timezone)
                drain()
            }
        }
    }

    private func markPending(_ text: String, add: Bool) {
        if add {
            pending.append(text)
        } else if let at = pending.lastIndex(of: text) {
            pending.remove(at: at)
        }
        guard let i = bubbles.lastIndex(where: { !$0.isUser && $0.live }) else { return }
        bubbles[i].pending = pending
    }

    /// The reply took one added message in: its text names it. A picture-only message is named
    /// by the Space's own words for it, so the oldest waiting one goes instead, as on the panel.
    private func takePending(_ text: String) {
        guard !pending.isEmpty else { return }
        pending.remove(at: pending.firstIndex(of: text) ?? 0)
    }

    private func enqueue(text: String, images: [ChatImage], intentID: String?, timezone: String?) {
        let bubble = Bubble(isUser: true, text: text, images: images)
        bubbles.append(bubble)
        queue.append(QueuedTurn(bubble: bubble.id, text: text, images: images, intentID: intentID, timezone: timezone))
    }

    private func takeQueued() -> QueuedTurn? {
        queue.isEmpty ? nil : queue.removeFirst()
    }

    /// Starts the next waiting turn when nothing runs.
    private func drain() {
        guard !isRunning, let next = takeQueued() else { return }
        start(next)
    }

    private func start(_ turn: QueuedTurn) {
        let reply = Bubble(isUser: false, text: "", activity: .starting, live: true)
        // A queued turn's reply belongs right after its own message: with two waiting, appending it
        // at the end would separate each message from the turn that answers it.
        let index: Int
        if let at = bubbles.firstIndex(where: { $0.id == turn.bubble }) {
            index = at + 1
            bubbles.insert(reply, at: index)
        } else {
            index = bubbles.count
            bubbles.append(reply)
        }
        isRunning = true
        stopRequested = false
        stopping = false
        runID = nil
        pending = []
        steersSeen = 0
        Task { [weak self] in
            await self?.follow(turn, into: index)
        }
    }

    private func follow(_ turn: QueuedTurn, into index: Int) async {
        var reply = ChatReply()
        var asks: [String: Ask] = [:]
        var cards: [ShownChatCard] = []
        // The phone has no permission picker: its turns run as "Ask before changes", whose
        // approvals the reply shows as cards.
        var body = ChatTurnRequest(message: turn.text, permission: .readOnly, images: turn.images).body(sessionID: sessionID)
        if let intentID = turn.intentID {
            body["intentId"] = intentID
            body["timezone"] = turn.timezone ?? TimeZone.current.identifier
        }
        func show() {
            guard bubbles.indices.contains(index) else { return }
            bubbles[index].text = reply.stopped ? [reply.text, String(localized: "Stopped.")].filter { !$0.isEmpty }.joined(separator: "\n\n") : reply.text
            bubbles[index].note = Self.note(of: reply)
            bubbles[index].tools = reply.tools
            bubbles[index].steps = reply.steps
            bubbles[index].asks = asks
            bubbles[index].cards = cards
            bubbles[index].activity = reply.activity
            while steersSeen < reply.consumedSteers.count {
                takePending(reply.consumedSteers[steersSeen])
                steersSeen += 1
            }
            bubbles[index].pending = pending
        }
        do {
            let (id, first) = try await api.events("POST", "\(base)/chat", json: body)
            runID = id
            // Stop was pressed before the Space named the run: send it now that it has.
            if stopRequested, let id { sendStop(id) }
            let end = try await RunEvents.read(first, reopen: { after in
                // The stream ended without the run saying it was done: follow the run again.
                guard let run = self.runID else { return nil }
                return try await self.api.events("GET", "\(self.base)/runs/\(SpacePath.escape(run))/events?after=\(after)").stream
            }, reconnecting: {
                reply.activity = .reconnecting
                show()
            }) { line in
                reply.apply(line)
                if let more = ShownChatCard.event(line) { cards += more }
                ChatRows.track(line, in: &asks)
                show()
                return reply.finished
            }
            if end == .lost { reply.note = String(localized: "The connection was lost; the reply may still be running on the Space.") }
        } catch {
            if !Task.isCancelled { reply.note = "⚠️ " + HubStore.message(error) }
        }
        reply.endSteps()
        reply.activity = nil
        sessionID = reply.sessionID ?? sessionID
        runID = nil
        if bubbles.indices.contains(index) {
            bubbles[index].text = reply.stopped ? [reply.text, String(localized: "Stopped.")].filter { !$0.isEmpty }.joined(separator: "\n\n") : reply.text
            bubbles[index].note = Self.note(of: reply)
            bubbles[index].tools = reply.tools
            bubbles[index].steps = reply.steps
            bubbles[index].asks = asks
            bubbles[index].cards = cards
            bubbles[index].activity = nil
            bubbles[index].pending = []
            bubbles[index].live = false
        }
        pending = []
        // A message that could not join this turn goes now, in the order it was written.
        if let next = takeQueued() {
            start(next)
        } else {
            stopRequested = false
            stopping = false
            isRunning = false
        }
        onTurnSettled?()
    }

    /// What a reply drawn as its steps shows after them: the note the steps do not carry, and a stop.
    private static func note(of reply: ChatReply) -> String? {
        let parts = [reply.note, reply.stopped ? String(localized: "Stopped.") : nil].compactMap { $0 }.filter { !$0.isEmpty }
        return parts.isEmpty ? nil : parts.joined(separator: "\n\n")
    }

    /// Stops the run on the Space; the stream then ends by itself. Before the Space has named the
    /// new run, the stop is sent as soon as it does (`follow`).
    func stop() {
        guard isRunning, !stopping else { return }
        stopRequested = true
        stopping = true
        guard let run = runID else { return }
        sendStop(run)
    }

    /// A stop the Space did not take is said, and Stop can be pressed again.
    private func sendStop(_ run: String) {
        let conversation = self.conversation
        Task { [weak self] in
            guard let self else { return }
            do {
                _ = try await api.send("POST", "\(base)/runs/\(SpacePath.escape(run))/stop", json: [:])
            } catch {
                guard conversation == self.conversation, self.runID == run else { return }
                self.error = HubStore.message(error)
                self.stopRequested = false
                self.stopping = false
            }
        }
    }
}
