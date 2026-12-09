import Foundation

/// The Shortcuts page on this phone (docs/shortcuts.md#user-experience, src/web/Shortcuts.tsx): the
/// catalogue of actions that can run, with a search, and the recent runs with their status and
/// result. A run started here or in universal search keeps going on the Space when the page
/// closes; running runs are followed every 2 seconds while the page is open, the rest every 15.
/// An action's form and its run are ShortcutExecution's, the same as universal search's.
@MainActor
final class ShortcutsStore: HubStore {
    @Published private(set) var actions: [ShortcutAction]?
    @Published private(set) var runs: [ShortcutRun] = []
    // View state lives here, as on the other pages (no `@State`).
    @Published var query = ""
    /// The action whose form is open, by its catalogue key.
    @Published var selected: String?
    /// The run whose card is open in the recent list.
    @Published var openRun: Int?
    @Published var showingTasks = false

    private let fetch: (String) async throws -> Data
    private let send: ((String, [String: Any]) async throws -> Data)?
    /// A run's card in the recent list, made when it is opened, so a retry keeps its state.
    private var cards: [Int: ShortcutExecution] = [:]

    init(api: SpaceAPI, fetch: ((String) async throws -> Data)? = nil, send: ((String, [String: Any]) async throws -> Data)? = nil) {
        self.fetch = fetch ?? { try await api.data($0) }
        self.send = send
        super.init(api: api)
    }

    override func load() async throws {
        let fresh = try Hub.rows(ShortcutAction.self, "actions", from: try await fetch("/api/shortcuts/actions"))
        actions = fresh
        await loadRuns()
    }

    /// The recent runs; a failure leaves the list as it was.
    func loadRuns() async {
        guard let data = try? await fetch("/api/shortcuts/runs?limit=30"), let rows = try? Hub.rows(ShortcutRun.self, "runs", from: data) else { return }
        runs = rows
        // An open card follows the list: a run that ended elsewhere shows its end.
        for (id, card) in cards { if let r = rows.first(where: { $0.id == id }), card.run?.status != r.status, !card.busy { cards[id] = nil } }
    }

    /// Follows the runs while the page is on show.
    func follow(sleep: (Double) async -> Void = { try? await Task.sleep(nanoseconds: UInt64($0 * 1_000_000_000)) }) async {
        while !Task.isCancelled {
            await sleep(ShortcutsRules.pollInterval(runs))
            if Task.isCancelled { return }
            await loadRuns()
        }
    }

    var shown: [ShortcutAction] { ShortcutsRules.shown(actions ?? [], query: query) }
    var current: ShortcutAction? { (actions ?? []).first { $0.key == selected } }
    func action(of run: ShortcutRun) -> ShortcutAction? { ShortcutsRules.action(of: run, in: actions ?? []) }

    /// The title a run is listed under: its action's, in the app's language, else the one it was run with.
    func title(_ run: ShortcutRun) -> String { action(of: run)?.displayTitle ?? run.title }

    func toggle(_ key: String) { selected = selected == key ? nil : key }

    /// The card of an opened run: its result, and Retry where the run may be sent again.
    func card(_ run: ShortcutRun) -> ShortcutExecution {
        if let c = cards[run.id] { return c }
        let c = ShortcutExecution(api: api, action: action(of: run), run: run, send: send)
        cards[run.id] = c
        return c
    }
}
