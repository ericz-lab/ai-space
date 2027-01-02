import Foundation

/// The catalogue of one saved Space, read from the Space's own panel routes with the cookies of
/// that Space's web session. It says plainly where it stands: a sign-in is needed, the Space
/// cannot be reached, or the address is not ai-space; the last known catalogue stays on show,
/// marked as such, while it cannot be refreshed.
@MainActor
final class CatalogueLoader: ObservableObject {
    enum Status: Equatable {
        case loading
        case ok
        case signInNeeded
        case unreachable(String)
        case incompatible(String)
    }

    let connection: Connection
    let api: SpaceAPI
    @Published private(set) var status: Status = .loading
    @Published private(set) var catalogue: Catalogue?
    /// True while the catalogue on show is not the latest refresh's answer: the saved one of an
    /// earlier launch, or this launch's while the Space has stopped answering since.
    @Published private(set) var isLastKnown = false
    private(set) var isRefreshing = false
    var onCatalogue: (Catalogue) -> Void = { _ in }
    /// The answer of `/api/widgets` in it, as the Space sent it.
    var onWidgets: (Data, Date) -> Void = { _, _ in }

    private let cache: CatalogueCache
    /// Counts the sign-outs; see `forget()`.
    private var session = 0
    private var refreshPending = false
    /// Reads one route of the Space; the API's own call unless a test supplies the answers.
    private let fetch: @MainActor (String) async throws -> Data

    init(connection: Connection, cache: CatalogueCache, cookies: @escaping @MainActor () async -> [HTTPCookie],
         fetch: (@MainActor (String) async throws -> Data)? = nil) {
        self.connection = connection
        self.cache = cache
        let api = SpaceAPI(base: connection.url, isRemote: connection.isPaired, cookies: cookies)
        self.api = api
        self.fetch = fetch ?? { try await api.data($0) }
        if let saved = cache.load(connection.id), let c = try? Catalogue.decode(saved) {
            catalogue = c
            isLastKnown = true
        }
    }

    /// `askingFirst`: one of the six requests goes ahead of the others, so a sign-in that ran out, or a Space
    /// that is away, is found with it and the rest are not sent.
    func refresh(afterCurrent: Bool = false, askingFirst: Bool = false) async {
        guard !isRefreshing else {
            if afterCurrent { refreshPending = true }
            return
        }
        isRefreshing = true
        // An answer counts only for the session that asked: `forget()` moves on to the next one.
        let session = self.session
        defer {
            if session == self.session && refreshPending {
                refreshPending = false
                Task { await refresh() }
            }
        }
        let outcome: Status
        do {
            var known: Data?
            if askingFirst {
                do { known = try await fetch(SpaceCheck.path) } catch SpaceAPIError.http(let code, _) where !SpaceCheck.isAway(code) {}
                guard session == self.session else { return }
            }
            let first = known
            async let apps = fetch("/api/apps")
            async let agents = fetch("/api/agents")
            async let widgets = fetch("/api/widgets")
            // A Space without peers, screens or a router still has a catalogue.
            async let peers = try? fetch("/api/peers")
            async let layout = askingFirst ? first : try? fetch(SpaceCheck.path)
            async let router = try? fetch("/api/router")
            let payload = CataloguePayload(apps: try await apps, agents: try await agents, widgets: try await widgets,
                                           peers: await peers, layout: await layout, router: await router, fetchedAt: Date())
            // Parsing widget blocks can be substantial; do not inherit this loader's main actor.
            let fresh = try await Task.detached(priority: .userInitiated) {
                try Catalogue.decode(payload)
            }.value
            try Task.checkCancellation()
            guard session == self.session else { return }
            cache.saveInBackground(payload, connection.id)
            onWidgets(payload.widgets, payload.fetchedAt)
            catalogue = fresh
            outcome = .ok
        } catch SpaceAPIError.authenticationRequired {
            outcome = .signInNeeded
        } catch SpaceAPIError.http(let code, let message) where SpaceCheck.isAway(code) {
            outcome = .unreachable("HTTP \(code) \(message)")
        } catch SpaceAPIError.http(let code, let message) {
            outcome = .incompatible("HTTP \(code) \(message)")
        } catch SpaceAPIError.invalidResponse {
            outcome = .incompatible(String(localized: "not an ai-space response"))
        } catch CatalogueError.notASpace(let route) {
            outcome = .incompatible(String(localized: "not an ai-space response") + " (\(route))")
        } catch where Task.isCancelled || (error as? URLError)?.code == .cancelled || error is CancellationError {
            // The view that asked went away (a theme change makes the views again): nothing was
            // learnt about the Space, so what is on show stays as it was.
            guard session == self.session else { return }
            isRefreshing = false
            if status == .loading { Task { await refresh() } }
            return
        } catch {
            outcome = .unreachable(error.localizedDescription)
        }
        guard session == self.session else { return }
        isRefreshing = false
        if status != outcome { status = outcome }
        let lastKnown = outcome != .ok && catalogue != nil
        if isLastKnown != lastKnown { isLastKnown = lastKnown }
        if outcome == .ok, let catalogue { onCatalogue(catalogue) }
        #if DEBUG
        NSLog("ai-space: catalogue %@ %@ apps=%d agents=%d widgets=%d", connection.name, String(describing: status),
              catalogue?.apps.count ?? -1, catalogue?.agents.count ?? -1, catalogue?.widgets.count ?? -1)
        #endif
    }

    /// A card the Space answered after an action or a refresh, in place of the one on show (its
    /// size and frame are the Space's, as in `GET /api/widgets`). The saved catalogue catches up on
    /// the next refresh.
    func replace(_ widget: CatalogWidget) {
        guard var c = catalogue, let i = c.widgets.firstIndex(where: { $0.id == widget.id }) else { return }
        c.widgets[i] = widget
        catalogue = c
    }

    /// A layout write drawn at once, before the Space has stored it (src/web/widgets/widget-layout.ts
    /// `applyWrite`): frames and sizes by widget id, a size alone dropping the frame, and the alignment.
    func apply(_ write: LayoutWrite) {
        guard var c = catalogue else { return }
        for (i, w) in c.widgets.enumerated() {
            guard let a = WidgetLayout.applied(write, id: w.id, size: w.size, frame: w.storedFrame) else { continue }
            c.widgets[i].size = a.size
            c.widgets[i].frame = a.frame.map { Lenient($0) }
        }
        if let align = write.widgetAlign { c.widgetAlign = align }
        if c != catalogue { catalogue = c }
    }

    /// Shows the widgets removed from the panel again (`hiddenWidgets: {id: false}`), for every device.
    func showHiddenWidgets() async throws {
        let ids = catalogue?.hiddenWidgets ?? []
        guard !ids.isEmpty else { return }
        _ = try await api.send("PUT", "/api/panel/layout", json: ["hiddenWidgets": Dictionary(uniqueKeysWithValues: ids.map { ($0, false) })])
        await refresh()
    }

    /// Signing out forgets what the Space showed, not only the session. A refresh on its way
    /// belongs to the session that ended: its answer is dropped, and it does not hold up the next one.
    func forget() {
        session += 1
        refreshPending = false
        isRefreshing = false
        cache.remove(connection.id)
        catalogue = nil
        isLastKnown = false
        status = .loading
    }
}
