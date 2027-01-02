import Foundation

/// The Home Screen widget's way to its Spaces, by the sign-in the app shared (ShareAccess): one read of
/// `GET /api/widgets` serves every widget of a Space that is placed, and a touch is sent once.
@MainActor
final class PhoneWidgetReader {
    enum Outcome: Equatable { case read, signedOut, unpaired, unreachable }

    /// A device the computer no longer knows, apart from a sign-in that ran out.
    struct Unpaired: Error {}

    private let store: PhoneWidgetStore
    private let spaces: () throws -> [Connection]
    private let session: (Connection) throws -> [HTTPCookie]?
    private let get: (Connection) async throws -> Data
    private let post: (Connection, String, [String: Any]) async throws -> (status: Int, data: Data)
    private let now: () -> Date
    private var reading: [UUID: Task<Outcome, Never>] = [:]
    /// What just failed, for the other widgets of the same Space that iOS asks about in the same moment.
    private var failed: [UUID: (outcome: Outcome, at: Date)] = [:]
    private var sending: Set<String> = []
    /// The last touch on its way for each widget.
    private var last: [PhoneWidgetPick: Task<Void, Never>] = [:]

    static let shared: PhoneWidgetReader? = (try? ShareAccess.widgets()).map { PhoneWidgetReader(store: $0) }

    init(store: PhoneWidgetStore,
         spaces: @escaping () throws -> [Connection] = { try ShareAccess.store().connections() },
         session: @escaping (Connection) throws -> [HTTPCookie]? = { try ShareAccess.session(for: $0, .widgets) },
         get: ((Connection) async throws -> Data)? = nil,
         post: ((Connection, String, [String: Any]) async throws -> (status: Int, data: Data))? = nil,
         now: @escaping () -> Date = Date.init) {
        self.store = store
        self.spaces = spaces
        self.session = session
        self.now = now
        func api(_ c: Connection) -> (SpaceAPI, () -> Bool) {
            // Asked for with each request: a sign-out takes it away at once.
            let api = SpaceAPI(base: c.url, isRemote: c.isPaired, isBrief: true) { (try? session(c)) ?? [] }
            var unpaired = false
            api.onUnpaired = { unpaired = true }
            return (api, { unpaired })
        }
        self.get = get ?? { c in
            let (api, unpaired) = api(c)
            do { return try await api.data("/api/widgets") } catch { throw unpaired() ? Unpaired() : error }
        }
        self.post = post ?? { c, path, body in
            try await api(c).0.answer("POST", path, json: body, timeout: 15)
        }
    }

    // MARK: Reading

    /// The Spaces a widget can be picked from.
    func connections() -> [Connection] { (try? spaces()) ?? [] }

    /// What is kept of a Space, read anew first when it is not new.
    func content(_ space: Connection) async -> (outcome: Outcome, content: PhoneWidgetStore.Content?) {
        let outcome = await read(space)
        return (outcome, store.content(space.id))
    }

    private func read(_ space: Connection) async -> Outcome {
        do { if try session(space) == nil { return .signedOut } } catch { return .unreachable }
        // Before what failed here: the app may have signed in and read since.
        if store.content(space.id)?.isNew(now()) == true { return .read }
        if let running = reading[space.id] { return await running.value }
        if let last = failed[space.id], abs(now().timeIntervalSince(last.at)) < 20 { return last.outcome }
        let task = Task { await ask(space) }
        reading[space.id] = task
        let outcome = await task.value
        reading[space.id] = nil
        // A touch ended it: the Space did not fail.
        if task.isCancelled { return outcome }
        failed[space.id] = outcome == .read ? nil : (outcome, now())
        return outcome
    }

    private func ask(_ space: Connection) async -> Outcome {
        let before = store.content(space.id)?.born, asked = now()
        do {
            let body = try await get(space)
            // A sign-out meanwhile took the content away, and it stays away, also when someone signed in again since.
            let taken = try store.save(body, at: now(), asked: asked, for: space.id, after: before) { (try? session(space)) != nil }
            if (try? session(space)) == nil { return .signedOut }
            return taken ? .read : .unreachable
        } catch is Unpaired {
            shut(space, asked)
            return .unpaired
        } catch SpaceAPIError.authenticationRequired {
            shut(space, asked)
            return .signedOut
        } catch {
            return .unreachable
        }
    }

    /// The Space lets this phone in no more, for instance after a sign-out on its page: what it said goes too, and is
    /// not shown again when the Space is out of reach. Not what the app read since, having signed in again.
    private func shut(_ space: Connection, _ asked: Date) {
        if let kept = store.content(space.id), kept.readAt <= asked { try? store.remove(space.id) }
    }

    /// What a place on the Home Screen shows, and the word about its last touch. `isUnasked`: that is what was kept
    /// when a touch was over, and the Space still has to be asked whether it is true.
    func state(_ pick: PhoneWidgetPick?) async -> (state: PhoneWidgetState, note: PhoneWidgetNote?, isUnasked: Bool) {
        let saved = connections()
        guard let pick else { return (.unpicked(noSpace: saved.isEmpty), nil, false) }
        guard let space = saved.first(where: { $0.id == pick.space }) else { return (.spaceGone, nil, false) }
        if (try? session(space)) != nil, let kept = store.content(space.id), kept.isJustTouched(pick.widget, now()), let widget = kept.widget(pick.widget) {
            let (state, note) = shown(widget, in: kept)
            return (state, note, !kept.isNew(now()))
        }
        let (outcome, content) = await content(space)
        switch outcome {
        case .signedOut: return (.signedOut(space: space.name), nil, false)
        case .unpaired: return (.unpaired(space: space.name), nil, false)
        case .read, .unreachable: break
        }
        guard let content else { return (.unreachable(space: space.name), nil, false) }
        guard let widget = content.widget(pick.widget) else {
            // An old answer cannot say that the widget is gone.
            return (outcome == .read ? .widgetGone(space: space.name) : .unreachable(space: space.name), nil, false)
        }
        let (state, note) = shown(widget, in: content)
        return (state, note, false)
    }

    private func shown(_ widget: CatalogWidget, in content: PhoneWidgetStore.Content) -> (PhoneWidgetState, PhoneWidgetNote?) {
        let note = content.notes[widget.id].flatMap { $0.ends > now() ? $0 : nil }
        if widget.ok == false { return (.failed(widget, widget.error ?? ""), note) }
        return (.card(widget, readAt: content.readAt(widget.id)), note)
    }

    // MARK: Touches

    /// Sends the action of a check or a button that was touched, once: not while the same one is on its way, and not
    /// when it has changed since the picture that was touched. Others of the widget go one after the other, since
    /// each answer is the whole widget.
    func send(_ action: String, done: Bool, from pick: PhoneWidgetPick) async {
        let key = "\(pick.key)|\(action)"
        guard sending.insert(key).inserted else { return }
        defer { sending.remove(key) }
        let before = last[pick]
        let task = Task {
            await before?.value
            await deliver(action, done: done, from: pick)
        }
        last[pick] = task
        await task.value
        if last[pick] == task { last[pick] = nil }
    }

    private func deliver(_ action: String, done: Bool, from pick: PhoneWidgetPick) async {
        guard let space = connections().first(where: { $0.id == pick.space }), (try? session(space)) != nil,
              let content = store.content(space.id), let widget = content.widget(pick.widget) else { return }
        /// What came of it goes to the content it was sent from: none of it is left after a sign-out.
        func settle(with answer: Data? = nil, _ text: String? = nil, isError: Bool = true) {
            try? store.settle(pick.widget, with: answer, note: text.map { PhoneWidgetNote(text: $0, isError: isError, at: now()) }, at: now(), in: space.id, of: content.born)
        }
        guard let touched = PhoneWidgetRules.current(action, done: done, in: widget) else { return settle() }
        // Before it goes: iOS may end this process while it waits, and the next one is to ask what became of it.
        try? store.send(pick.widget, at: now(), in: space.id, of: content.born)
        // iOS makes the timelines of a widget one after the other: one that waits for a slow read keeps back the one
        // that draws the tick, for an answer from before the touch.
        reading[space.id]?.cancel()
        do {
            let path = WidgetRequest.path(app: widget.app, name: widget.name, "action")
            let (status, data) = try await post(space, path, WidgetRequest.actionBody(touched))
            // The look that follows finds the same, says it, and takes the content away.
            if (300..<400).contains(status) || status == 401 || (status == 403 && SpaceCheck.refusal(status, data) == nil) { return }
            switch WidgetAnswer.decode(status: status, data: data) {
            case .ok(_, let message):
                settle(with: data, WidgetRequest.message(message), isError: false)
            case .failed(let why):
                let reason = why.hasPrefix("HTTP") ? "" : String(why.prefix(120))
                settle(reason.isEmpty ? String(localized: "Not done") : String(format: String(localized: "Not done: %@"), reason))
            }
        } catch let error as URLError where [.notConnectedToInternet, .cannotConnectToHost, .cannotFindHost, .dnsLookupFailed].contains(error.code) {
            settle(String(localized: "Not sent: no connection"))
        } catch {
            // It may have arrived.
            settle(String(localized: "No answer. Check in the app."))
        }
    }
}

extension ShareAccess {
    /// What the Home Screen widgets show.
    static func widgets() throws -> PhoneWidgetStore { PhoneWidgetStore(directory: try folder("Widgets")) }
}
