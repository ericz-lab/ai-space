import Foundation

/// Orders, the agent command desk (docs/orders.md, src/web/orders/Orders.tsx), on the phone: the topics
/// and what the page has open, read as the web page reads them (the list every 5 s while the page
/// is on screen and the app in front; the open topic again whenever the list says it changed), the
/// lead's and a delegate's running turns followed, and every change the desk makes: orders sent,
/// steered or queued, topics patched, renamed, archived, orders moved, resent or deleted,
/// delegations stopped, the settings, the team and the scheduled orders. Requests go through
/// `fetch` and `send`, so the tests answer them from a script.
@MainActor
final class OrdersStore: HubStore {
    enum Page: String, CaseIterable { case topics, board, scheduled }

    /// What is pushed over the list.
    enum Route: Hashable {
        case newOrder
        case topic(Int)
        case delegation(topic: Int, delegation: Int)
        case settings
    }

    /// The open topic's orders, delegations, imported room and the lead's conversation.
    struct TopicData: Equatable {
        var id: Int
        var orders: [OrderView]?
        var delegations: [DelegationView]?
        var imported: ImportedTranscript?
        var messages: [ChatStored]?
        var error: String?
    }

    /// An open delegation's delegate conversation; `unread` when its session could not be read.
    struct DelegateData: Equatable {
        var id: Int
        var messages: [ChatStored]?
        var unread = false
    }

    /// A pill's choices shown as a sheet (`/model`, `/effort`, `/to` open them from the box).
    enum Pill: String, Identifiable { case to, mode, model, effort, permission; var id: String { rawValue } }

    /// The schedule form (new, or Edit).
    struct ScheduleDraft: Equatable {
        var id: Int?
        var title = ""
        var text = ""
        var to = "director"
        var model = ""
        var preset = OrdersSchedules.defaultPreset
        var into = "new"
        /// A schedule the presets cannot say, kept as it is until a preset is picked.
        var custom: OrderSchedule?
        var zone = OrdersSchedules.deviceZone
    }

    // MARK: State

    @Published private(set) var list: OrdersList?
    @Published var archived = false {
        didSet { if archived != oldValue { listGen += 1; list = nil; Task { await refresh() } } }
    }
    @Published var page = Page.topics
    @Published var query = ""
    @Published var showEarlier = false
    @Published var path: [Route] = [] {
        didSet { if path != oldValue { listGen += 1 } }
    }
    @Published private(set) var seen: OrdersSeen
    @Published private(set) var team: OrdersTeam?
    /// Why the team could not be read (the Space refused, or it failed); the editor is hidden then.
    @Published private(set) var teamError: String?
    /// Each agent's own runtime, for what a member's new conversation starts on.
    @Published private(set) var runtimes: [String: String] = [:]

    @Published private(set) var topicData: TopicData?
    @Published private(set) var delegateData: DelegateData?
    /// Why the last change from the rail failed.
    @Published var actError: String?
    /// Why the box's last change (a pill, a send) failed.
    @Published var boxError: String?
    @Published private(set) var stopping = false
    @Published private(set) var stoppingDelegation: Int?
    @Published var delegationError: String?

    // The message box: a draft per place, one picture, Queue for the next send.
    @Published var drafts: [String: String] = [:]
    @Published var image: ChatImage?
    @Published private(set) var sending = false
    @Published var queueNext = false
    /// The box's words a `/` or `@` list was closed at.
    @Published var dismissed: String?
    @Published var pill: Pill?
    @Published var showHelp = false
    // New order: who gets it, its mode and effort; the model is remembered on the phone.
    @Published var newTo = "director"
    @Published var newMode: String?
    @Published var newEffort: String?
    @Published var newModel: String? { didSet { defaults.set(newModel, forKey: "orders-new-model") } }
    // A line for a running delegate.
    @Published var say = ""
    @Published private(set) var saying = false
    @Published var sayError: String?

    // The rail.
    @Published var showRail = false
    @Published var renaming: String?

    // Settings.
    @Published var settingsError: String?
    /// The Space refused a change of the settings (owner-only): they are shown read-only.
    @Published private(set) var settingsReadOnly = false
    @Published var teamSaveError: String?
    @Published var addAgent = ""
    @Published var addRole = ""
    @Published var addTitle = ""
    @Published var addSummary = ""

    // Scheduled orders.
    @Published private(set) var schedules: [ScheduleView]?
    @Published var scheduleError: String?
    @Published var scheduleWords = ""
    @Published private(set) var proposing = false
    @Published var proposal: ScheduleProposal?
    @Published var proposalTo = "director"
    @Published var proposalInto = "new"
    @Published var scheduleNote: String?
    @Published var draft: ScheduleDraft?
    @Published private(set) var savingSchedule = false

    let leadRun: RunFollower
    let delegateRun: RunFollower

    private let fetch: (String) async throws -> Data
    private let send: (String, String, [String: Any]) async throws -> (status: Int, data: Data)
    private let sleep: (Double) async throws -> Void
    private let defaults: UserDefaults
    private let seenKey: String
    /// Whether this opening chose what to show (New order when there are no topics).
    private var chosen = false
    private var topicRequest = 0
    /// Bumped by every change of `path` or `archived`: a list asked for before it may not know a
    /// topic opened since (an order just sent), so it does not close what is open.
    private var listGen = 0

    init(api: SpaceAPI, seenKey: String = "orders-seen", defaults: UserDefaults = .standard,
         fetch: ((String) async throws -> Data)? = nil,
         send: ((String, String, [String: Any]) async throws -> (status: Int, data: Data))? = nil,
         sleep: ((Double) async throws -> Void)? = nil,
         leadRun: RunFollower? = nil, delegateRun: RunFollower? = nil) {
        self.fetch = fetch ?? { try await api.data($0) }
        self.send = send ?? { try await api.answer($0, $1, json: $2) }
        self.sleep = sleep ?? { try await Task.sleep(nanoseconds: UInt64($0 * 1_000_000_000)) }
        self.defaults = defaults
        self.seenKey = seenKey
        let stored = defaults.data(forKey: seenKey)
        seen = OrdersSeen.parse(stored)
        self.leadRun = leadRun ?? RunFollower(api: api)
        self.delegateRun = delegateRun ?? RunFollower(api: api)
        super.init(api: api)
        newModel = defaults.string(forKey: "orders-new-model")
        if stored == nil, let data = try? JSONEncoder().encode(seen) { defaults.set(data, forKey: seenKey) }
    }

    // MARK: Requests

    /// One change; its answer, or why it was refused (the route's `error`).
    @discardableResult
    func call(_ method: String, _ path: String, _ body: [String: Any] = [:]) async throws -> Data {
        try HubStore.checked(try await send(method, path, body))
    }

    private func why(_ error: Error) -> String { HubStore.message(error) }

    // MARK: The list

    override func load() async throws {
        let asked = listGen, shelf = archived
        let fresh = try Hub.decode(OrdersList.self, from: try await fetch("/api/orders\(shelf ? "?archived=1" : "")"))
        // The other shelf's list, asked before a switch: the read the switch asked for brings this one's.
        guard shelf == archived else { return }
        list = fresh
        if asked == listGen { settle() }
    }

    /// The list, every 5 s, while the caller's task runs (the page on screen, the app in front).
    func poll(every seconds: Double = 5) async {
        while !Task.isCancelled {
            await refresh()
            do { try await sleep(seconds) } catch { return }
        }
    }

    /// What stays open once the list changed (OrdersRules.resolve); New order on a first opening without topics.
    private func settle() {
        guard let list else { return }
        if !chosen {
            chosen = true
            if path.isEmpty, list.topics.isEmpty, !archived { path = [.newOrder] }
            return
        }
        var next: [Route] = []
        for route in path {
            let sel: OrdersRules.Selection?
            switch route {
            case .newOrder, .settings: next.append(route); continue
            case .topic(let id): sel = .topic(id)
            case .delegation(let t, let d): sel = .delegation(topic: t, delegation: d)
            }
            switch OrdersRules.resolve(sel, list.topics) {
            case .topic(let id)?: next.append(.topic(id))
            case .delegation(let t, let d)?: next.append(.delegation(topic: t, delegation: d))
            default: break
            }
        }
        // A delegation that fell back to its topic leaves the topic twice in a row.
        var deduped: [Route] = []
        for r in next where deduped.last != r { deduped.append(r) }
        if deduped != path { path = deduped }
    }

    /// The team (members, the models a turn may take) and each agent's runtime: once per opening and after a change.
    func loadTeam() async {
        do {
            team = try Hub.decode(OrdersTeam.self, from: try await fetch("/api/team"))
            teamError = nil
        } catch {
            teamError = why(error)
        }
        struct Agents: Decodable {
            struct Agent: Decodable { var id: String; var runtime: String?; var peer: String? }
            var agents: Lossy<Agent>
        }
        if let a = try? Hub.decode(Agents.self, from: try await fetch("/api/agents")) {
            runtimes = Dictionary(a.agents.elements.filter { $0.peer == nil }.compactMap { x in x.runtime.map { (x.id, $0) } }, uniquingKeysWith: { a, _ in a })
        }
    }

    var topics: [TopicView] { list?.topics ?? [] }
    var members: [OrdersMember] { team?.members ?? [] }
    var shownTopics: [TopicView] { OrdersRules.search(topics, query) }
    func topic(_ id: Int) -> TopicView? { topics.first { $0.id == id } }

    func isUnread(_ t: TopicView, open: Bool = false) -> Bool { !open && seen.isUnread(id: t.id, lastActiveAt: t.lastActiveAt) }

    /// An open topic is read: what it says now is seen (kept on the phone).
    func markSeen(_ t: TopicView) {
        let next = seen.marking(id: t.id, lastActiveAt: t.lastActiveAt)
        guard next != seen else { return }
        seen = next
        if let data = try? JSONEncoder().encode(next) { defaults.set(data, forKey: seenKey) }
    }

    // MARK: Moving

    func open(_ route: Route) {
        page = .topics
        boxError = nil
        switch route {
        case .delegation(let t, _):
            // A delegation sits over its topic, so Back goes to the conversation it came from.
            if path.last != .topic(t) { path = [.topic(t)] }
            path.append(route)
        case .settings:
            path.append(route)
        default:
            path = [route]
        }
    }

    /// New order to a member (the board's strip, the hero's chips).
    func newOrder(to role: String) {
        newTo = role
        open(.newOrder)
    }

    /// Opens the topic of an order (a schedule's last run): in the archive when it is there, on its waiting delegation.
    func openOrder(_ id: Int) async {
        struct Answer: Decodable { var topic: TopicView? }
        do {
            guard let t = try Hub.decode(Answer.self, from: try await fetch("/api/orders/\(id)")).topic else { return }
            if t.archived != archived { archived = t.archived }
            page = .topics
            if let waits = t.delegations?.first(where: { $0.state == .waiting }) {
                path = [.topic(t.id), .delegation(topic: t.id, delegation: waits.id)]
            } else {
                path = [.topic(t.id)]
            }
        } catch {
            scheduleError = why(error)
        }
    }

    // MARK: A topic

    /// The open topic's orders, delegations and imported room, and its lead's conversation.
    func loadTopic(_ t: TopicView) async {
        topicRequest += 1
        let mine = topicRequest
        if topicData?.id != t.id {
            topicData = TopicData(id: t.id)
            actError = nil
        }
        do {
            let d = try Hub.decode(TopicDetail.self, from: try await fetch("/api/orders/topics/\(t.id)"))
            guard mine == topicRequest else { return }
            topicData?.orders = d.orders
            topicData?.delegations = d.topic?.delegations ?? d.delegations
            topicData?.imported = d.transcript
            topicData?.error = nil
        } catch {
            guard mine == topicRequest, !Task.isCancelled else { return }
            topicData?.error = why(error)
        }
        // The conversation is the lead's: the Director's, or the member's the topic was given to.
        guard let session = t.sessionId else {
            if mine == topicRequest { topicData?.messages = [] }
            return
        }
        let base = OrdersRules.agentPath(OrdersRules.lead(of: t).agent)
        let messages = (try? Hub.rows(ChatStored.self, "messages", from: try await fetch("\(base)/sessions/\(SpacePath.escape(session))"))) ?? []
        if mine == topicRequest { topicData?.messages = messages }
    }

    /// The topic's delegations as the list or the topic's own read gives them.
    func delegations(of t: TopicView) -> [DelegationView] {
        t.delegations ?? (topicData?.id == t.id ? topicData?.delegations : nil) ?? []
    }

    /// Whether the lead's turn is followed: it runs and the topic works or waits on it.
    static func watching(_ t: TopicView) -> Bool { t.runId != nil && (t.state == .working || t.state == .needsYou) }

    /// Follows the lead's running turn until it ends (then reads again) or the caller's task is cancelled.
    func followLead(_ t: TopicView) async {
        guard Self.watching(t), let run = t.runId else {
            leadRun.clear()
            return
        }
        stopping = false
        await leadRun.follow(base: OrdersRules.agentPath(OrdersRules.lead(of: t).agent), runID: run) {
            Task { await self.refresh(); await self.loadTopic(t) }
        }
    }

    func stopLead(_ t: TopicView) async {
        guard let run = t.runId else { return }
        stopping = true
        do {
            try await call("POST", "\(OrdersRules.agentPath(OrdersRules.lead(of: t).agent))/runs/\(SpacePath.escape(run))/stop")
        } catch {
            stopping = false
            topicData?.error = String(localized: "The stop did not reach the Space: \(why(error))")
        }
    }

    /// A change made from the rail; the list and the topic are read again after it.
    func act(_ t: TopicView, _ method: String, _ path: String, _ body: [String: Any] = [:]) async {
        do {
            try await call(method, path, body)
            actError = nil
        } catch {
            actError = why(error)
        }
        await refresh()
        if let fresh = topic(t.id) { await loadTopic(fresh) }
    }

    /// A topic's mode, effort or model from the box's pills: next turns take it.
    func patch(_ t: TopicView, _ body: [String: Any]) async {
        do {
            try await call("PATCH", "/api/orders/topics/\(t.id)", body)
            boxError = nil
        } catch {
            boxError = why(error)
        }
        await refresh()
    }

    func rename(_ t: TopicView) async {
        let title = (renaming ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        renaming = nil
        guard !title.isEmpty, title != t.title else { return }
        await act(t, "PATCH", "/api/orders/topics/\(t.id)", ["title": title])
    }

    func setArchived(_ t: TopicView, _ on: Bool) async {
        await act(t, "PATCH", "/api/orders/topics/\(t.id)", ["archived": on])
    }

    /// Move an order to a new topic named by its first line.
    func move(_ o: OrderView, in t: TopicView) async {
        let line = o.text.components(separatedBy: "\n").first { !$0.trimmingCharacters(in: .whitespaces).isEmpty } ?? ""
        let title = String(line.prefix(40))
        await act(t, "POST", "/api/orders/\(o.id)/move", ["title": title.isEmpty ? String(localized: "Orders") : title])
    }

    // MARK: A delegation

    func loadDelegate(_ d: DelegationView) async {
        if delegateData?.id != d.id {
            delegateData = DelegateData(id: d.id)
            delegationError = nil
            stoppingDelegation = nil
            say = ""
            sayError = nil
        }
        guard let session = d.to.session else {
            delegateData?.messages = []
            return
        }
        let base = OrdersRules.agentPath(d.to.agent, machine: d.to.machine)
        do {
            let messages = try Hub.rows(ChatStored.self, "messages", from: try await fetch("\(base)/sessions/\(SpacePath.escape(session))"))
            guard delegateData?.id == d.id else { return }
            delegateData?.messages = messages
            delegateData?.unread = false
        } catch {
            guard delegateData?.id == d.id, !Task.isCancelled else { return }
            if delegateData?.messages == nil { delegateData?.messages = [] }
            delegateData?.unread = true
        }
    }

    func followDelegate(_ d: DelegationView) async {
        guard !d.ended, let run = d.to.runId else {
            delegateRun.clear()
            return
        }
        await delegateRun.follow(base: OrdersRules.agentPath(d.to.agent, machine: d.to.machine), runID: run) {
            Task { await self.refresh(); await self.loadDelegate(d) }
        }
    }

    func stopDelegation(_ id: Int) async {
        stoppingDelegation = id
        do {
            try await call("POST", "/api/delegations/\(id)/stop")
            delegationError = nil
        } catch {
            stoppingDelegation = nil
            delegationError = String(localized: "The stop did not reach the Space: \(why(error))")
        }
        await refresh()
    }

    /// A board card's Stop: the delegation, or the lead's run.
    func stop(card: OrdersRules.Card) async {
        if let d = card.delegation {
            await stopDelegation(d.id)
        } else if let run = card.topic.runId {
            _ = try? await call("POST", "\(OrdersRules.agentPath(OrdersRules.lead(of: card.topic).agent))/runs/\(SpacePath.escape(run))/stop")
            await refresh()
        }
    }

    /// One line for a running delegate, through its run's own steer route.
    func sendSay(_ d: DelegationView) async {
        let message = say.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !message.isEmpty, !saying, let run = d.to.runId else { return }
        saying = true
        defer { saying = false }
        do {
            try await call("POST", "\(OrdersRules.agentPath(d.to.agent, machine: d.to.machine))/runs/\(SpacePath.escape(run))/steer", ["message": message])
            say = ""
            sayError = nil
        } catch {
            sayError = String(localized: "Not taken: \(why(error))")
        }
    }

    // MARK: The message box

    func draftKey(_ t: TopicView?) -> String { t.map { "topic:\($0.id)" } ?? "new" }

    func text(_ t: TopicView?) -> String { drafts[draftKey(t)] ?? "" }

    func setText(_ value: String, _ t: TopicView?) {
        drafts[draftKey(t)] = value.isEmpty ? nil : value
    }

    func member(_ role: String) -> OrdersMember? { members.first { $0.role == role } }

    /// The member a new order goes to: the chosen one, else the Director's row.
    var newMember: OrdersMember? { member(newTo) ?? members.first { $0.agent == OrdersRules.directorAgent } }

    /// What the lead's runtime takes, for the open topic or a new order.
    func features(_ t: TopicView?) -> ChatFeatures {
        OrdersRules.features(list?.capabilities, runtime(t))
    }

    func runtime(_ t: TopicView?) -> String? {
        if let t {
            let lead = OrdersRules.lead(of: t)
            return OrdersRules.leadRuntime(topicRuntime: t.runtime, chosenModel: t.model, memberModel: member(lead.role)?.model,
                                           director: lead.agent == OrdersRules.directorAgent, directorRuntime: list?.director?.runtime, agentRuntime: runtimes[lead.agent])
        }
        let m = newMember
        let director = m == nil || m?.agent == OrdersRules.directorAgent
        return OrdersRules.leadRuntime(chosenModel: chosenNewModel, memberModel: m?.model, director: director,
                                       directorRuntime: list?.director?.runtime, agentRuntime: m.flatMap { runtimes[$0.agent] })
    }

    /// The remembered model of a new order while it is still offered.
    var chosenNewModel: String? {
        guard let v = newModel, team?.options.contains(where: { $0.value == v && $0.isAvailable }) == true else { return nil }
        return v
    }

    /// The models the box offers: a topic's conversation keeps to its runtime.
    func modelOptions(_ t: TopicView?) -> [ModelChoice] {
        let all = team?.options ?? []
        guard let runtime = t?.runtime else { return all }
        return all.filter { $0.runtime == runtime }
    }

    /// What Default stands for: the conversation's last model, the member's, the Director's.
    func modelDefault(_ t: TopicView?) -> String {
        if let runtime = t?.runtime { return String(localized: "as the conversation last ran (\(runtime))") }
        let m = t.map { member(OrdersRules.lead(of: $0).role) } ?? newMember
        let options = team?.options ?? []
        if m == nil || m?.agent == OrdersRules.directorAgent {
            let d = list?.director
            if let v = d?.model, let o = options.first(where: { $0.value == v }) { return o.label }
            return d?.model ?? d?.runtime ?? String(localized: "Space default")
        }
        if let v = m?.model, let o = options.first(where: { $0.value == v }) { return o.label }
        return m?.model ?? m.flatMap { runtimes[$0.agent] } ?? String(localized: "Space default")
    }

    var running: Bool { leadRun.live }

    /// The order whose answer was lost, without its id, and the id it went under.
    private var unsure: (order: NSDictionary, id: String)?

    /// Sends the box's words (or `words`): a new order, a follow-up, a message to the running turn
    /// or one queued for the next. Answers the topic a new order went to.
    @discardableResult
    func sendOrder(_ t: TopicView?, when: OrdersRules.When, words: String? = nil) async -> Int? {
        let typed = words ?? text(t)
        let message = typed.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !message.isEmpty, !sending else { return nil }
        if words == nil, let whole = OrdersRules.slashWithText(message), whole.command == .schedule || whole.command == .queue {
            await command(whole.command, rest: whole.rest, t)
            return nil
        }
        sending = true
        defer { sending = false }
        var body: [String: Any] = ["text": message, "via": "type"]
        if let image { body["image"] = ["mediaType": image.mediaType, "data": image.bytes.base64EncodedString()] }
        if let t {
            body["topic"] = t.id
        } else {
            if let role = newMember?.role, role != "director", newMember?.agent != OrdersRules.directorAgent { body["to"] = role }
            if let model = chosenNewModel { body["model"] = model }
            if let mode = newMode, features(nil).plan { body["mode"] = mode }
            if let effort = newEffort, features(nil).effort { body["effort"] = effort }
        }
        if when == .queue { body["when"] = "queue" }
        // The same order after an answer that was lost keeps its id, so the Space does not take it twice.
        let order = body as NSDictionary
        let id = unsure.flatMap { $0.order == order ? $0.id : nil } ?? UUID().uuidString.lowercased()
        body["id"] = id
        do {
            struct Answer: Decodable { var order: OrderView }
            let answer = try Hub.decode(Answer.self, from: try await call("POST", "/api/orders", body))
            unsure = nil
            setText("", t)
            image = nil
            boxError = nil
            queueNext = false
            await refresh()
            if let t {
                if let fresh = topic(t.id) { await loadTopic(fresh) }
            } else if let id = answer.order.topic {
                path = [.topic(id)]
            }
            return answer.order.topic
        } catch {
            unsure = ChatSteer.refused(error) ? nil : (order, id)
            boxError = why(error)
            return nil
        }
    }

    /// What Send does with the box's words where it is.
    func sendWhen(_ t: TopicView?) -> OrdersRules.When {
        if queueNext { return .queue }
        return t == nil ? .now : OrdersRules.sendWhen(running: running, canSteer: features(t).steer, queue: false)
    }

    /// A `/` command chosen in the box.
    func command(_ c: OrdersRules.Command, rest: String? = nil, _ t: TopicView?) async {
        setText("", t)
        dismissed = nil
        switch c {
        case .new: open(.newOrder)
        case .plan:
            guard features(t).plan else { return }
            if let t { await patch(t, ["mode": t.mode == "plan" ? NSNull() : "plan"]) } else { newMode = newMode == "plan" ? nil : "plan" }
        case .model: pill = .model
        case .effort: pill = .effort
        case .to: pill = .to
        case .stop: if let t { await stopLead(t) }
        case .queue:
            if let rest, !rest.isEmpty { await sendOrder(t, when: .queue, words: rest) } else { queueNext = true }
        case .schedule:
            page = .scheduled
            path = []
            scheduleWords = rest ?? ""
            proposal = nil
            scheduleNote = nil
        case .board:
            page = .board
            path = []
        case .settings: path.append(.settings)
        case .help: showHelp = true
        case .rename:
            if let t { renaming = t.title; showRail = true }
        case .archive:
            if let t { await setArchived(t, !t.archived) }
        }
    }

    /// The topic's queued orders, waiting as chips above the box.
    func queued(_ t: TopicView) -> [OrderView] {
        (topicData?.id == t.id ? topicData?.orders : nil)?.filter { $0.waiting && $0.queued == true } ?? []
    }

    func sendNow(_ o: OrderView, in t: TopicView) async { await act(t, "POST", "/api/orders/\(o.id)/now") }
    func unqueue(_ o: OrderView, in t: TopicView) async { await act(t, "DELETE", "/api/orders/\(o.id)") }

    /// A member's permission from the box's Permission pill: the member's setting on the team.
    func setPermission(_ role: String, _ p: OrdersPermission) async {
        do {
            team = try Hub.decode(OrdersTeam.self, from: try await call("PUT", "/api/team", ["members": [["role": role, "permission": p.rawValue]]]))
            boxError = nil
        } catch {
            boxError = String(localized: "The permission was not changed: \(why(error))")
        }
        await refresh()
    }

    // MARK: Settings and the team

    func saveSettings(_ body: [String: Any]) async {
        do {
            try await call("PUT", "/api/orders/settings", body)
            settingsError = nil
        } catch SpaceAPIError.http(403, let message) {
            settingsReadOnly = true
            settingsError = message
        } catch {
            settingsError = why(error)
        }
        await refresh()
    }

    /// One change of the team; true when it was taken.
    @discardableResult
    func putTeam(_ body: [String: Any]) async -> Bool {
        do {
            team = try Hub.decode(OrdersTeam.self, from: try await call("PUT", "/api/team", body))
            teamSaveError = nil
            await refresh()
            return true
        } catch {
            teamSaveError = why(error)
            return false
        }
    }

    /// A member's title in the page's language: Chinese goes to `i18n.zh`, else the plain title.
    func renameMember(_ m: OrdersMember, to title: String, lang: String = Lang.current) async {
        let v = title.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !v.isEmpty, v != m.name(lang) else { return }
        if lang == "zh" {
            await putTeam(["members": [["role": m.role, "i18n": ["zh": ["title": v]]]]])
        } else {
            await putTeam(["members": [["role": m.role, "title": v]]])
        }
    }

    /// A short lowercase role from an agent's name: `ai-design/designer` → `designer`.
    static func role(of agent: String) -> String {
        let last = (agent.split(separator: "/").last.map(String.init) ?? "").lowercased()
        let dashed = last.replacingOccurrences(of: "[^a-z0-9-]+", with: "-", options: .regularExpression)
            .replacingOccurrences(of: "^-+|-+$", with: "", options: .regularExpression)
        return String(dashed.prefix(32))
    }

    func pickAgent(_ id: String) {
        let a = team?.agents.first { $0.id == id }
        addAgent = id
        addRole = id.isEmpty ? "" : Self.role(of: id)
        addTitle = a?.title ?? ""
        addSummary = a?.description ?? ""
    }

    func addMember() async {
        let role = addRole.trimmingCharacters(in: .whitespaces), title = addTitle.trimmingCharacters(in: .whitespaces)
        guard !addAgent.isEmpty, !role.isEmpty, !title.isEmpty else { return }
        if await putTeam(["members": [["role": role, "agent": addAgent, "title": title, "summary": addSummary]]]) { pickAgent("") }
    }

    // MARK: Scheduled orders

    func loadSchedules() async {
        do {
            schedules = try Hub.rows(ScheduleView.self, "schedules", from: try await fetch("/api/orders/schedules"))
            scheduleError = nil
        } catch {
            scheduleError = why(error)
        }
    }

    /// The person's words read as a schedule by the Space; a time it cannot read opens the form with them.
    func propose(zone: String = OrdersSchedules.deviceZone) async {
        let text = scheduleWords.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty, !proposing else { return }
        proposing = true
        scheduleNote = nil
        defer { proposing = false }
        do {
            let (status, data) = try await send("POST", "/api/orders/schedules/propose", ["text": text, "timezone": zone])
            struct Answer: Decodable { var proposal: ScheduleProposal?; var error: String? }
            let answer = try? JSONDecoder().decode(Answer.self, from: data)
            if status == 422 {
                scheduleNote = String(localized: "No time was understood (\(answer?.error ?? "")). Set it up below.")
                draft = ScheduleDraft(text: text, zone: zone)
            } else if (200..<300).contains(status), let p = answer?.proposal {
                proposal = p
                proposalTo = "director"
                proposalInto = "new"
            } else {
                scheduleNote = answer?.error ?? "HTTP \(status)"
            }
        } catch {
            scheduleNote = why(error)
        }
    }

    func createProposal() async {
        guard let p = proposal else { return }
        var body: [String: Any] = ["title": p.title, "text": p.text, "schedule": p.schedule.json, "into": proposalInto]
        if proposalTo != "director" { body["to"] = proposalTo }
        await saveSchedule(body, id: nil)
    }

    func editProposal(zone: String = OrdersSchedules.deviceZone) {
        guard let p = proposal else { return }
        let preset = OrdersSchedules.scheduleToPreset(p.schedule, zone: zone)
        draft = ScheduleDraft(title: p.title, text: p.text, to: proposalTo, preset: preset ?? OrdersSchedules.defaultPreset,
                              into: proposalInto, custom: preset == nil ? p.schedule : nil, zone: zone)
    }

    func edit(_ s: ScheduleView, zone: String = OrdersSchedules.deviceZone) {
        // A cron keeps its own zone; anything else is read in the phone's.
        var z = zone
        if case .cron(_, let tz?) = s.schedule, TimeZone(identifier: tz) != nil { z = tz }
        let preset = OrdersSchedules.scheduleToPreset(s.schedule, zone: z)
        draft = ScheduleDraft(id: s.id, title: s.title, text: s.text, to: s.to ?? "director", model: s.model ?? "",
                              preset: preset ?? OrdersSchedules.defaultPreset, into: s.into, custom: preset == nil ? s.schedule : nil, zone: z)
        proposal = nil
    }

    /// The form's kind changed: keep its time, start Once tomorrow at 09:00.
    static func preset(_ kind: OrdersSchedules.Preset.Kind, from p: OrdersSchedules.Preset, zone: String, now: Date = Date()) -> OrdersSchedules.Preset {
        var time = "09:00"
        switch p {
        case .daily(let t), .weekdays(let t), .weekly(_, let t): time = t
        default: break
        }
        switch kind {
        case .daily: return .daily(time: time)
        case .weekdays: return .weekdays(time: time)
        case .weekly: return .weekly(day: 1, time: time)
        case .hours: return .hours(2)
        case .once: return .once(local: OrdersSchedules.tomorrowAtNine(zone: zone, now: now))
        }
    }

    /// The form's schedule, or why it is not one.
    static func schedule(of d: ScheduleDraft) -> Result<OrderSchedule, Error> {
        if let custom = d.custom { return .success(custom) }
        return Result { try OrdersSchedules.presetToSchedule(d.preset, zone: d.zone) }
    }

    func saveDraft() async {
        guard let d = draft else { return }
        guard !d.title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, !d.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            scheduleError = String(localized: "A title and an instruction are needed.")
            return
        }
        switch Self.schedule(of: d) {
        case .failure(let e):
            if case OrdersSchedules.Failure.invalid(let why) = e { scheduleError = why } else { scheduleError = e.localizedDescription }
        case .success(let schedule):
            await saveSchedule([
                "title": d.title.trimmingCharacters(in: .whitespacesAndNewlines), "text": d.text.trimmingCharacters(in: .whitespacesAndNewlines),
                "schedule": schedule.json, "into": d.into, "to": d.to == "director" ? NSNull() : d.to, "model": d.model.isEmpty ? NSNull() : d.model,
            ], id: d.id)
        }
    }

    private func saveSchedule(_ body: [String: Any], id: Int?) async {
        savingSchedule = true
        defer { savingSchedule = false }
        do {
            try await call(id == nil ? "POST" : "PATCH", id.map { "/api/orders/schedules/\($0)" } ?? "/api/orders/schedules", body)
            scheduleError = nil
            draft = nil
            proposal = nil
            scheduleWords = ""
            scheduleNote = nil
            await loadSchedules()
        } catch {
            scheduleError = why(error)
        }
    }

    func scheduleAct(_ method: String, _ path: String, _ body: [String: Any] = [:]) async {
        do {
            try await call(method, path, body)
            scheduleError = nil
        } catch {
            scheduleError = why(error)
        }
        await loadSchedules()
    }

    func setEnabled(_ s: ScheduleView, _ on: Bool) async { await scheduleAct("PATCH", "/api/orders/schedules/\(s.id)", ["enabled": on]) }
    func runNow(_ s: ScheduleView) async { await scheduleAct("POST", "/api/orders/schedules/\(s.id)/run") }
    func deleteSchedule(_ s: ScheduleView) async { await scheduleAct("DELETE", "/api/orders/schedules/\(s.id)") }
}
