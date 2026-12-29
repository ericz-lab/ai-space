import Foundation

/// The Space's terminal on this phone: where a shell can open, the sessions open here with
/// their tabs, and the passphrases typed for them. Kept while the app runs, so leaving the page
/// keeps the sessions and their scrollback. What is written down is the key of each open session, so its
/// shell is found again when iOS ended the app in the background: no output, no passphrase.
@MainActor
final class TerminalStore: HubStore {
    /// A machine waiting for its passphrase, with what the Space said about the last one.
    struct Ask: Identifiable {
        let machine: TerminalMachine
        var message: String?
        /// The closed tab the new session takes the place of.
        var replacing: UUID?
        /// The tab whose shell waits to be taken up again.
        var waiting: UUID?
        var id: String { machine.id }
    }

    @Published private(set) var status: TerminalStatus?
    @Published private(set) var tabs: [TerminalTab] = []
    @Published var current: UUID?
    @Published var asking: Ask?
    /// What is being typed for it; view state lives here, as on the other pages (no `@State`).
    @Published var passphraseDraft = ""
    @Published var showingRecent = false
    /// The open tab whose end is being asked about.
    @Published var confirmingEnd: UUID?
    var openLink: (URL) -> Void = { _ in }

    /// By machine, in memory only, as the panel's page keeps it for a page load.
    private var passphrases: [String: String] = [:]
    private var counters: [String: Int] = [:]
    /// Nil in tests: nothing is remembered.
    private let shelf: URL?

    var machines: [TerminalMachine] { status?.machines ?? [] }
    var currentTab: TerminalTab? { tabs.first { $0.id == current } }

    init(api: SpaceAPI, shelf: URL? = nil) {
        self.shelf = shelf
        super.init(api: api)
        guard let shelf, let data = try? Data(contentsOf: shelf),
              let list = try? JSONDecoder().decode([TerminalKeptTab].self, from: data) else { return }
        for row in list {
            tabs.append(tab(on: TerminalMachine(name: row.machine, peer: row.peer), title: row.title, kept: row.kept))
        }
        current = tabs.last?.id
    }

    /// Every shell looks at its connection again: the app is back, or the network changed.
    func wake() {
        for tab in tabs { tab.session.wake() }
    }

    override func load() async throws {
        status = try await api.get(TerminalRoute.status, as: TerminalStatus.self)
    }

    /// A new shell on that machine, after its passphrase when the Space says it wants one. With
    /// `old`, it takes that tab's place in the strip.
    func open(on machine: TerminalMachine, replacing old: UUID? = nil) {
        if machine.peer == nil, status?.passphrase == true, passphrases[machine.id] == nil {
            asking = Ask(machine: machine, replacing: old)
            return
        }
        counters[machine.id, default: 0] += 1
        while tabs.contains(where: { $0.title == title(machine) }) { counters[machine.id, default: 0] += 1 }
        let tab = tab(on: machine, title: title(machine), kept: nil)
        if let old, let replaced = tabs.first(where: { $0.id == old }) { replaced.session.close() }
        tabs = TerminalTabRules.place(tab, replacing: old, in: tabs)
        current = tab.id
    }

    private func title(_ machine: TerminalMachine) -> String { "\(machine.name) #\(counters[machine.id] ?? 1)" }

    private func tab(on machine: TerminalMachine, title: String, kept: TerminalKept?) -> TerminalTab {
        let session = TerminalSession(space: api.base, machine: machine, transport: .api(api), kept: kept)
        let tab = TerminalTab(title: title, session: session) { [weak self] in self?.openLink($0) }
        session.passphrase = { [weak self] in self?.passphrases[machine.id] }
        session.onPassphrase = { [weak self, weak tab] message in
            guard let self, let tab else { return }
            self.passphrases[machine.id] = nil
            if tab.session.state == .lost {
                self.asking = Ask(machine: machine, message: message, waiting: tab.id)
            } else {
                // The tab never had a shell; the next try is a new one.
                self.remove(tab)
                self.asking = Ask(machine: machine, message: message)
            }
        }
        session.onKept = { [weak self] _ in self?.remember() }
        session.onClosed = { [weak self] in Task { await self?.refresh() } }
        return tab
    }

    private func remember() {
        guard let shelf else { return }
        let list = tabs.compactMap { tab in
            tab.session.kept.map { TerminalKeptTab(kept: $0, machine: tab.session.machine.name, peer: tab.session.machine.peer, title: tab.title) }
        }
        guard !list.isEmpty, let data = try? JSONEncoder().encode(list) else { return Self.forget(shelf) }
        try? FileManager.default.createDirectory(at: shelf.deletingLastPathComponent(), withIntermediateDirectories: true)
        // Caches is in no backup.
        try? data.write(to: shelf, options: Self.locked)
    }

    /// Readable while the phone is unlocked only. A Mac has no such files and refuses to write one.
    #if targetEnvironment(macCatalyst)
    private static let locked: Data.WritingOptions = [.atomic]
    #else
    private static let locked: Data.WritingOptions = [.atomic, .completeFileProtection]
    #endif

    static func forget(_ shelf: URL) {
        try? FileManager.default.removeItem(at: shelf)
    }

    /// A closed tab's machine again, in the same place in the strip.
    func reopen(_ tab: TerminalTab) {
        let machine = machines.first { $0.id == tab.session.machine.id } ?? tab.session.machine
        open(on: machine, replacing: tab.id)
    }

    func submit(_ ask: Ask) {
        let machine = ask.machine
        let passphrase = passphraseDraft
        passphraseDraft = ""
        asking = nil
        guard !passphrase.isEmpty else { return }
        passphrases[machine.id] = passphrase
        if let waiting = ask.waiting, let tab = tabs.first(where: { $0.id == waiting }) { return tab.session.wake() }
        open(on: machine, replacing: ask.replacing)
    }

    /// The tab's ✕: an open session is asked about first, a closed one goes at once.
    func requestEnd(_ tab: TerminalTab) {
        if TerminalTabRules.asksBeforeEnding(closed: tab.session.state == .closed) {
            confirmingEnd = tab.id
        } else {
            close(tab)
        }
    }

    /// Closes the tab; its shell is hung up by the Space.
    func close(_ tab: TerminalTab) {
        tab.session.close()
        remove(tab)
    }

    /// Every session of this Space ends: it was signed out of, or removed.
    func closeAll() {
        for tab in tabs { tab.session.close() }
        tabs = []
        current = nil
        passphrases = [:]
        asking = nil
        confirmingEnd = nil
    }

    private func remove(_ tab: TerminalTab) {
        guard let i = tabs.firstIndex(where: { $0.id == tab.id }) else { return }
        tabs.remove(at: i)
        if current == tab.id { current = tabs.indices.contains(i) ? tabs[i].id : tabs.last?.id }
    }
}
