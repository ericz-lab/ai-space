import Foundation

/// The Space's Remote Desktop on this phone (docs/desktop.md#the-viewer, src/web/remote-desktop/Desktop.tsx):
/// the machines and what each can do, the recent sessions of all of them, and one session at a time.
///
/// - Opening is the terminal's two requests: POST for a one-time ticket (the Space's origin, the
///   passphrase header when the machine wants one, the chosen quality and source), then the socket.
/// - Changing the quality opens a new session and keeps the last picture until the new one draws;
///   the new ticket is asked for before the old session is let go, so a screen the host unlocked is
///   not locked and unlocked again in between.
/// - A session that drops (neither the host nor the viewer ended it) is opened again after 1, 2, 4
///   and 8 s, inside the host's relock grace, then every 15 s for as long as it is on show, and at once
///   when the network changed (`wake`); an answer of the host's is never tried again. The old one still
///   has its place there until the host notices: it is ended once the new one has its ticket, which is
///   when the host no longer locks the screen for it.
/// - Leaving (Disconnect, the page closing, the app going to the background) says `bye`, closes the
///   socket and then ends the session by its route, so nothing stays open behind the phone. The home then
///   offers the machine the app was on when it went to the background (`last`).
/// - Passphrases are kept in memory only; the choices per machine in the app's defaults.
@MainActor
final class DesktopStore: HubStore {
    struct MachineView: Identifiable, Equatable {
        let machine: DeskMachine
        let status: DeskStatus?
        let state: DeskMachineState
        var id: String { machine.name }
    }

    struct Ask: Identifiable, Equatable {
        let machine: String
        var message: String?
        var id: String { machine }
    }

    @Published private(set) var status: DeskStatus?
    /// Each usable peer's own status: its system, lock state and recent rows. A peer that did not answer is absent.
    @Published private(set) var peers: [String: DeskStatus] = [:]
    /// The machine whose session is on show (connecting, open, closed or asking its passphrase).
    @Published private(set) var current: String?
    @Published private(set) var session: DesktopSession?
    @Published private(set) var info: DesktopInfo?
    @Published private(set) var reconnecting = false
    @Published private(set) var slowConnect = false
    @Published private(set) var toast: String?
    /// The machine whose session ended because the app went to the background.
    @Published private(set) var last: String?
    @Published var asking: Ask?
    // View state lives here, as on the other pages (no `@State`).
    @Published var passphraseDraft = ""
    @Published var keyboardUp = false
    @Published var showingWindows = false
    @Published var toolbarCollapsed = false
    @Published var optionsFor: String?
    @Published var howToOpen: Set<String> = []
    /// Sticky modifiers of the key row, for the next key.
    @Published var modifiers: [DesktopKeys.Modifier] = []
    @Published private(set) var prefsVersion = 0

    let sink: DesktopFrameSink
    private let prefsStore: DesktopPrefsStore
    private let fetch: (String) async throws -> DeskStatus
    private let ticket: (String, [String: Any], [String: String]) async throws -> (status: Int, data: Data)
    private let openSocket: (URL) async -> DesktopSocket
    private let end: (String) async -> Void
    private let sleep: (Double) async -> Void
    private let direct: (() -> DesktopDirectPath)?

    private var passphrases: [String: String] = [:]
    private var gen = 0
    private var leaving: DesktopSession?
    /// While a dropped session is on its way back.
    private var retries: Backoff?
    /// The sessions that dropped and may still hold a place at their host.
    private var dropped: [String] = []
    private var lastSource: DesktopSourceRef?
    private var unlockedSaid = false
    private var noticeSeen = 0
    private var slow = DesktopSlowPath()
    private var askedSources = false
    private var toastGen = 0

    init(api: SpaceAPI, space: String, sink: DesktopFrameSink, defaults: UserDefaults = .standard,
         fetch: ((String) async throws -> DeskStatus)? = nil,
         ticket: ((String, [String: Any], [String: String]) async throws -> (status: Int, data: Data))? = nil,
         openSocket: ((URL) async -> DesktopSocket)? = nil,
         end: ((String) async -> Void)? = nil,
         sleep: ((Double) async -> Void)? = nil,
         direct: (() -> DesktopDirectPath)? = nil) {
        self.sink = sink
        self.direct = direct
        prefsStore = DesktopPrefsStore(defaults: defaults, space: space)
        self.fetch = fetch ?? { [api] path in try await api.get(path, as: DeskStatus.self) }
        self.ticket = ticket ?? { [api] path, body, headers in try await api.answer("POST", path, json: body, headers: headers, timeout: 15) }
        self.openSocket = openSocket ?? { [api] url in WebSocketTaskSocket(task: await api.socket(url)) }
        self.end = end ?? { [api] path in _ = try? await api.answer("DELETE", path, json: [:]) }
        self.sleep = sleep ?? { seconds in try? await Task.sleep(nanoseconds: UInt64(seconds * 1_000_000_000)) }
        super.init(api: api)
    }

    // MARK: Home

    override func load() async throws {
        let s = try await fetch(DesktopRoute.status)
        status = s
        await withTaskGroup(of: (String, DeskStatus?).self) { group in
            for m in s.machines where m.peer != nil && m.enabled && m.health == "ok" {
                group.addTask { [fetch] in (m.name, try? await fetch(DesktopRoute.base(m))) }
            }
            var next: [String: DeskStatus] = [:]
            for await (name, st) in group { if let st { next[name] = st } }
            peers = next
        }
    }

    func statusOf(_ m: DeskMachine) -> DeskStatus? { m.peer == nil ? status : peers[m.name] }

    var machines: [MachineView] {
        (status?.machines ?? []).map { MachineView(machine: $0, status: statusOf($0), state: DesktopRules.state($0, statusOf($0))) }
    }

    func view(_ name: String) -> MachineView? { machines.first { $0.machine.name == name } }

    var recent: [DeskRecentRow] {
        DeskRecentRow.merge((status?.machines ?? []).map { ($0.name, statusOf($0)?.recent ?? []) })
    }

    func prefs(_ machine: String) -> DesktopPrefs { prefsStore.load(machine) }

    func setPrefs(_ machine: String, _ p: DesktopPrefs) {
        prefsStore.save(machine, p)
        prefsVersion += 1
        if machine == current { session?.setViewOnly(p.viewOnly) }
    }

    func editPrefs(_ machine: String, _ change: (inout DesktopPrefs) -> Void) {
        var p = prefs(machine)
        change(&p)
        setPrefs(machine, p)
    }

    // MARK: A session

    /// Opens a session on `name`; `keep` keeps the picture on screen (a quality change, or after a drop: `retry`).
    func connect(_ name: String, keep: Bool = false, quality: DesktopQuality? = nil, retry: Bool = false) async {
        guard let v = view(name) else { return }
        if !retry { retries = nil }
        endSession(keepOld: keep)
        let g = gen
        current = name
        last = nil
        asking = nil
        slowConnect = false
        slow = DesktopSlowPath()
        noticeSeen = 0
        askedSources = false
        if !keep {
            sink.clear()
            reconnecting = false
            unlockedSaid = false
            lastSource = nil
            modifiers = []
        } else {
            reconnecting = true
        }
        let pass = passphrases[name]
        if v.status?.passphrase == true, pass == nil {
            info = nil
            dropOld()
            reconnecting = false
            asking = Ask(machine: name)
            return
        }
        if !keep { info = DesktopInfo() }
        Task { [weak self] in
            await self?.sleep(3)
            if let self, g == self.gen, self.info?.state == .connecting || self.info?.drawn == false { self.slowConnect = true }
        }
        let p = prefs(name)
        let body = DesktopRules.sessionBody(quality ?? p.quality, status: v.status, display: p.display, keep: keep ? lastSource : nil)
        do {
            let answer = try await ticket(DesktopRoute.sessions(v.machine), body, pass.map { [DesktopRoute.passphraseHeader: $0] } ?? [:])
            guard g == gen else { return }
            switch DesktopTicket.read(status: answer.status, data: answer.data) {
            case .passphrase(let message):
                passphrases[name] = nil
                dropOld()
                info = nil
                reconnecting = false
                retries = nil
                asking = Ask(machine: name, message: message == "passphrase required" ? nil : message)
                return
            case .signIn:
                throw SpaceAPIError.authenticationRequired
            case .refused(let message):
                throw DesktopRefused(message: message, final: true)
            case .away(let message):
                // The place it wants may be the dropped session's own.
                endDropped()
                throw DesktopRefused(message: message, final: false)
            case .ticket(let id, let t):
                dropOld()
                endDropped()
                guard let url = DesktopRoute.socket(v.machine, ticket: t, space: api.base) else { throw SpaceAPIError.invalidResponse }
                let socket = await openSocket(url)
                guard g == gen else {
                    socket.close()
                    return
                }
                let s = DesktopSession(id: id, socket: socket, sink: sink, viewOnly: p.viewOnly, direct: direct)
                s.onInfo = { [weak self] i in self?.sessionChanged(g, v.machine, i) }
                session = s
                s.start()
            }
        } catch {
            guard g == gen else { return }
            dropOld()
            let refused = error as? DesktopRefused
            let note = refused?.message ?? HubStore.message(error)
            var final = refused?.final ?? false
            if case SpaceAPIError.authenticationRequired = error { final = true }
            if retry, retries != nil, !final {
                retryLater(name, DesktopInfo(state: .closed))
                return
            }
            retries = nil
            reconnecting = false
            info = DesktopInfo(state: .closed, note: note)
        }
    }

    /// The network is back or another one: a connection made over the last one is likely dead.
    func wake() {
        guard let name = current else { return }
        if let session, session.info.state == .open { return session.suspect() }
        guard info?.state == .connecting else { return }
        let again = retries != nil
        retries?.reset()
        Task { await connect(name, keep: again, retry: again) }
    }

    /// Back to the machines: the session ends (`bye`, then its route) and nothing waits to reopen it.
    /// `away`: the app went to the background, so the machine is offered on return.
    func leave(away: Bool = false) {
        last = away ? current : nil
        endDropped()
        let s = session ?? leaving
        let machine = current.flatMap { view($0)?.machine }
        retries = nil
        endSession(keepOld: false)
        current = nil
        info = nil
        asking = nil
        reconnecting = false
        slowConnect = false
        toast = nil
        keyboardUp = false
        showingWindows = false
        modifiers = []
        if let s, let machine, !s.id.isEmpty {
            // After the `bye`, so a session the host already ended for it is not ended twice.
            Task { [end, sleep] in
                await sleep(0.5)
                await end(DesktopRoute.session(machine, id: s.id))
            }
        }
        Task { await refresh() }
    }

    func submitPassphrase() {
        let p = passphraseDraft
        passphraseDraft = ""
        guard let ask = asking else { return }
        asking = nil
        guard !p.isEmpty else { return leave() }
        passphrases[ask.machine] = p
        Task { await connect(ask.machine) }
    }

    func reconnect() {
        guard let name = current else { return }
        Task { await connect(name) }
    }

    func setQuality(_ q: DesktopQuality) {
        guard let name = current else { return }
        let was = info?.quality ?? prefs(name).quality
        editPrefs(name) { $0.quality = q }
        if q != was { Task { await connect(name, keep: true, quality: q) } }
    }

    func setMode(_ m: DesktopMode) { session?.setMode(m) }

    func askSources() { session?.send(.sources) }

    func pickSource(_ ref: DesktopSourceRef) {
        session?.send(.source(ref))
        // A display is remembered for the next session; a window's id does not outlive the window.
        if let d = ref.display, let name = current { editPrefs(name) { $0.display = d } }
    }

    func lock() { session?.send(.lock) }

    func combo(_ codes: [String]) { session?.send(DesktopKeys.combo(codes)) }

    /// The clipboard's text, typed by the host.
    func paste(_ text: String?) {
        guard let text, !text.isEmpty else { return say(String(localized: "The clipboard holds no text.")) }
        guard let r = session?.type(text), r.sent else { return }
        say(r.cut ? String(localized: "Typed the first 2000 characters only.") : String(localized: "Typed \(text.unicodeScalars.count) characters"))
    }

    /// What the keyboard typed, with the key row's sticky modifiers on its first key.
    func typed(_ text: String) {
        session?.send(DesktopTyping.messages(for: text, modifiers: modifiers))
        modifiers = []
    }

    /// What an input method composed, once its composition ended: text the host types by itself.
    func commit(_ text: String) {
        session?.send([.text(DesktopText.clip(text).text)])
        modifiers = []
    }

    /// A key of the row (or Backspace), with the sticky modifiers.
    func press(_ code: String) {
        session?.send(DesktopKeys.press(code, modifiers: modifiers))
        modifiers = []
    }

    func toggle(_ m: DesktopKeys.Modifier) {
        if let i = modifiers.firstIndex(of: m) { modifiers.remove(at: i) } else { modifiers.append(m) }
    }

    func send(_ m: DesktopViewerMessage) { session?.send(m) }
    func send(_ ms: [DesktopViewerMessage]) { session?.send(ms) }

    /// Every session of this Space ends: it was signed out of, or removed.
    func closeAll() {
        if current != nil { leave() }
        passphrases = [:]
    }

    func forgetPrefs() { prefsStore.forget() }

    // MARK: Inside

    private func endSession(keepOld: Bool) {
        gen += 1
        leaving?.close()
        leaving = nil
        if keepOld { leaving = session } else { session?.close() }
        session = nil
    }

    private func dropOld() {
        leaving?.close()
        leaving = nil
    }

    private func endDropped() {
        let paths = dropped
        dropped = []
        guard !paths.isEmpty else { return }
        Task { [end] in for path in paths { await end(path) } }
    }

    private func retryLater(_ name: String, _ i: DesktopInfo) {
        var waits = retries ?? .desktop
        let wait = waits.next()
        retries = waits
        var waiting = i
        waiting.state = .connecting
        info = waiting
        reconnecting = true
        let g = gen
        Task { [weak self] in
            guard let self else { return }
            await self.sleep(wait)
            if g == self.gen { await self.connect(name, keep: true, retry: true) }
        }
    }

    private func sessionChanged(_ g: Int, _ m: DeskMachine, _ i: DesktopInfo) {
        guard g == gen else { return }
        if i.state == .closed, !i.left, i.drawn || retries != nil, DesktopReasons.reconnects(i.note, hostSaid: i.answered) {
            if let id = session?.id, !id.isEmpty { dropped.append(DesktopRoute.session(m, id: id)) }
            return retryLater(m.name, i)
        }
        if i.drawn { retries = nil }
        info = i
        if i.drawn, reconnecting { reconnecting = false }
        if i.state == .closed {
            reconnecting = false
            keyboardUp = false
        }
        if i.unlocked, !unlockedSaid {
            unlockedSaid = true
            say(String(localized: "The screen was locked; ai-space unlocked it."))
        }
        if let s = i.source { lastSource = s }
        if let n = i.notice, n.n != noticeSeen {
            noticeSeen = n.n
            if n.kind == "mode" { say(String(localized: "The video was too large for this path: switched to pictures")) }
            else if let text = DesktopReasons.sourceNotice(n.reason) { say(text) }
        }
        // The displays for the Display menu, once the host is ready.
        if !askedSources, i.mode != nil, !DesktopRules.sourceKinds(statusOf(m)).isEmpty {
            askedSources = true
            session?.send(.sources)
        }
        if slow.feed(mode: i.mode, remote: m.peer != nil || i.path == "channel", held: i.held, targetKbps: i.targetKbps, picturesOffered: i.modes.contains(.pictures)) {
            say(String(localized: "Slow path: switched to pictures"))
            session?.setMode(.pictures)
        }
    }

    /// A passing chip over the picture.
    func say(_ text: String) {
        toastGen += 1
        let g = toastGen
        toast = text
        Task { [weak self] in
            await self?.sleep(4)
            if let self, g == self.toastGen { self.toast = nil }
        }
    }
}

private struct DesktopRefused: Error {
    let message: String
    /// An answer, which trying again does not change.
    let final: Bool
}

private extension DesktopInfo {
    init(state: State, note: String? = nil) {
        self.init()
        self.state = state
        self.note = note
    }
}

/// The session's socket over `URLSessionWebSocketTask`, with room for a frame of the panel's own path (4 MB).
@MainActor
final class WebSocketTaskSocket: DesktopSocket {
    private let task: URLSessionWebSocketTask

    init(task: URLSessionWebSocketTask) {
        self.task = task
        task.maximumMessageSize = 8 << 20
    }

    func resume() { task.resume() }

    func send(_ text: String) { task.send(.string(text)) { _ in } }

    func send(_ text: String, sent: @escaping @MainActor () -> Void) {
        task.send(.string(text)) { _ in DispatchQueue.main.async { MainActor.assumeIsolated { sent() } } }
    }

    var canSend: Bool { task.state == .running && task.closeCode == .invalid }

    func receive() async throws -> DesktopSocketMessage {
        switch try await task.receive() {
        case .string(let s): return .text(s)
        case .data(let d): return .data(d)
        @unknown default: return .text("")
        }
    }

    func close() { task.cancel(with: .normalClosure, reason: Data("closed".utf8)) }

    var closeReason: String? { task.closeReason.flatMap { String(data: $0, encoding: .utf8) } }
}
