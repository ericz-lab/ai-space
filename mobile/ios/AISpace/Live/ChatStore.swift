import Foundation

/// What a failed steer means: the Space answered that the turn cannot take the message (a 4xx:
/// 409 the turn just ended or has no live chat, 400 the message, 404 the run is gone), so it is
/// sent as the next turn; anything else (no answer, a 5xx) may have reached the turn.
enum ChatSteer {
    static func refused(_ error: Error) -> Bool {
        if case SpaceAPIError.http(let status, _) = error { return (400..<500).contains(status) }
        return false
    }
}

/// A delegation the chat opens, by id.
struct ChatDelegationRef: Identifiable, Equatable {
    let id: Int
}

/// One agent's conversation. A turn is a background run on the Space (docs/panel.md#chat): the
/// reply is followed over its event stream and survives the page closing; a stream that breaks
/// is picked up again from the last event seen. As on the panel (src/web/Chat.tsx):
/// - each turn goes with the model and permission picked when it was written (a team member's
///   permission is the team's, `/api/team`), remembered on the phone per Space;
/// - opening the chat brings back the agent's run that is going or ended in the last half hour,
///   and opening an earlier chat follows a turn running on it;
/// - while the page is open the watch stream (`GET /api/agents/watch`) brings the turns started
///   elsewhere on the conversation (an order's, a delegation's result, a background job's report)
///   and the conversation's background jobs.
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
        /// Tools the runtime refused for lack of permission, for Grant and retry.
        var denied: [String] = []
        /// A turn the agent started by itself on a background job's report.
        var background = false
    }

    typealias Ask = ChatAsk

    /// Where a turn comes from: written here, or a run on the Space attached to (restored, started
    /// elsewhere, or started by the agent itself).
    enum Source {
        case new(QueuedTurn)
        case attach(runID: String, background: Bool, elsewhere: Bool)
    }

    /// A turn written while one runs that it could not take, tied to the message it answers so its
    /// reply is inserted right after it, with the choices made when it was written.
    struct QueuedTurn {
        let bubble: UUID
        let text: String
        let images: [ChatImage]
        let intentID: String?
        let timezone: String?
        var model: String? = nil
        var permission: ChatPermission = .readOnly
    }

    let api: SpaceAPI
    let base: String
    /// The agent as runs name it: `<app>/<agent>`.
    let agentID: String
    /// `/api/agents` or a peer's.
    let root: String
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
    /// The agent's chat facts (runtime and its choices), from the catalogue.
    @Published var facts: AgentFacts?
    /// The permission menu's own value (an agent outside the team).
    @Published private(set) var permission: ChatPermission
    /// The shared Claude model pick, for an agent without runtime choices.
    @Published private(set) var sharedModel: String
    /// The agent's runtime/tier pick.
    @Published private(set) var baseModel: String
    /// The team member this agent is, when it is one: its permission is the team's.
    @Published private(set) var member: OrdersMember?
    @Published private(set) var permError: String?
    /// The conversation's background jobs, from the watch stream.
    @Published private(set) var jobs: [ChatJob] = []
    /// A delegation opened from the conversation, shown over it.
    @Published var delegationShown: ChatDelegationRef?
    private(set) var sessionID: String?
    private var runID: String?
    /// Called when a turn has settled, so the catalogue can show what the agent installed.
    var onTurnSettled: (() -> Void)?

    /// One thread's identity: New Chat and opening an earlier chat start another one, so a late
    /// answer for a steer of the old thread cannot land in the new one.
    private var conversation = UUID()
    private var queue: [QueuedTurn] = []
    /// Runs on the Space waiting to be attached after the turn followed now.
    private var attachQueue: [Source] = []
    private var pending: [String] = []
    private var steersSeen = 0
    private var stopRequested = false
    /// The run followed now was started elsewhere (an order's): leaving only detaches from it.
    private var followingElsewhere = false
    private var follower: Task<Void, Never>?
    /// Runs already followed or shown, so watch news of them is not taken as new.
    private var attached: Set<String> = []
    private var restored = false

    private let prefs: ChatPrefs
    private let fetch: (String) async throws -> Data
    private let call: (String, String, [String: Any]) async throws -> Data
    private let stream: (String, String, [String: Any]?) async throws -> (runID: String?, stream: AsyncThrowingStream<SSEMessage, Error>)
    private let sleep: (Duration) async throws -> Void

    /// The state and undo of the conversation's chat cards.
    let cardStores: ChatCardStores

    init(api: SpaceAPI, base: String, space: String = "", defaults: UserDefaults = .standard,
         fetch: ((String) async throws -> Data)? = nil,
         call: ((String, String, [String: Any]) async throws -> Data)? = nil,
         stream: ((String, String, [String: Any]?) async throws -> (runID: String?, stream: AsyncThrowingStream<SSEMessage, Error>))? = nil,
         sleep: ((Duration) async throws -> Void)? = nil) {
        self.api = api
        self.base = base
        let split = base.range(of: "/agents/", options: .backwards)
        root = split.map { String(base[..<$0.lowerBound]) + "/agents" } ?? "/api/agents"
        agentID = split.map { String(base[$0.upperBound...]).split(separator: "/").map { String($0).removingPercentEncoding ?? String($0) }.joined(separator: "/") } ?? ""
        prefs = ChatPrefs(defaults: defaults, space: space)
        permission = prefs.permission
        sharedModel = prefs.model
        baseModel = prefs.baseModel(agentID)
        self.fetch = fetch ?? { try await api.data($0) }
        // A refusal (a 403 from the team route, a 409 from steer) is the Space's answer in its own
        // words, as on the Orders desk, not a sign-in.
        self.call = call ?? { try HubStore.checked(try await api.answer($0, $1, json: $2)) }
        self.stream = stream ?? { try await api.events($0, $1, json: $2) }
        self.sleep = sleep ?? { try await Task.sleep(for: $0) }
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

    // MARK: Model and permission

    /// The permission a turn goes with: the team's for a member, else the menu's.
    var turnPermission: ChatPermission { member.map { ChatTeam.chat($0.permission) } ?? permission }

    /// The model a turn goes with, by the agent's menu.
    var turnModel: String? {
        guard let facts else { return sharedModel.isEmpty ? nil : sharedModel }
        return ChatModelMenu.turnModel(facts, base: baseModel, shared: sharedModel)
    }

    /// The model menu's value on show.
    var modelValue: String { facts.map { $0.modelOptions != nil } == true ? baseModel : sharedModel }

    /// A model picked in the menu. A runtime pick of another runtime starts a new conversation,
    /// as a session belongs to the runtime it ran on; the runtime menu is closed while a turn runs.
    func pickModel(_ value: String) {
        if let facts, facts.modelOptions != nil {
            guard !isRunning else { return }
            if ChatModelMenu.changesRuntime(from: baseModel, to: value, facts) { newChat() }
            baseModel = value
            prefs.setBaseModel(agentID, value)
        } else {
            sharedModel = value
            prefs.model = value
        }
    }

    /// A permission picked: the team's for a member (false when the team refused it), else the menu's.
    @discardableResult
    func pickPermission(_ p: ChatPermission) async -> Bool {
        if let member {
            do {
                let data = try await call("PUT", "/api/team", ChatTeam.body(role: member.role, p))
                if let team = try? JSONDecoder().decode(OrdersTeam.self, from: data) { setTeam(team.members) }
                permError = nil
                return true
            } catch {
                permError = String(format: String(localized: "The team's permission was not changed: %@"), HubStore.message(error))
                return false
            }
        }
        permission = p
        prefs.permission = p
        return true
    }

    /// Reads the team, so a member's permission is the team's. A caller that may not read it (not
    /// the owner) keeps the menu alone.
    func loadTeam() async {
        guard let data = try? await fetch("/api/team"), let team = try? JSONDecoder().decode(OrdersTeam.self, from: data) else { return }
        setTeam(team.members)
    }

    private func setTeam(_ members: [OrdersMember]) {
        guard let facts else { member = nil; return }
        member = ChatTeam.member(members, app: facts.app, name: facts.name, peer: peer)
    }

    /// The agent's machine when it is a peer's, for its team id.
    var peer: String? {
        guard root.hasPrefix("/api/peers/") else { return nil }
        let rest = root.dropFirst("/api/peers/".count)
        return rest.split(separator: "/").first.map { String($0).removingPercentEncoding ?? String($0) }
    }

    /// Grant and retry: the permission raised (all of them for a refused command, or from Edit
    /// files), then the agent asked to finish the step it was refused.
    func grantAndRetry(_ denied: [String]) async {
        let next = turnPermission.granting(denied)
        guard await pickPermission(next) else { return }
        send(text: String(localized: "I have granted more permissions. Please finish the step that was refused for lack of permission."))
    }

    // MARK: Conversations

    func loadSessions() async {
        guard let data = try? await fetch("\(base)/sessions") else { return }
        sessions = (try? Hub.rows(ChatSessionInfo.self, "sessions", from: data)) ?? []
    }

    /// Whether the conversation can be left: nothing of this phone's own is running.
    var canLeave: Bool { !isRunning || followingElsewhere }

    func newChat() {
        guard canLeave else { return }
        detach()
        sessionID = nil
        conversation = UUID()
        bubbles = []
        jobs = []
        error = nil
        imageError = nil
    }

    /// Stops following a run started elsewhere; it goes on on the Space.
    private func detach() {
        guard isRunning, followingElsewhere else { return }
        follower?.cancel()
        follower = nil
        queue = []
        attachQueue = []
        runID = nil
        followingElsewhere = false
        stopRequested = false
        stopping = false
        isRunning = false
    }

    private func transcript(_ sid: String) async throws -> [Bubble] {
        let stored = try Hub.rows(ChatStored.self, "messages", from: try await fetch("\(base)/sessions/\(SpacePath.escape(sid))"))
        return stored.compactMap { m in
            let isUser = m.role == "user"
            let steps = isUser ? [] : ChatRows.steps(of: m)
            let cards = isUser ? [] : ShownChatCard.restored(m.cards)
            guard !(m.text ?? "").isEmpty || !steps.isEmpty || !cards.isEmpty else { return nil }
            return Bubble(isUser: isUser, text: m.text ?? "", steps: steps, historic: !isUser, cards: cards)
        }
    }

    /// The transcript up to the run's own message.
    private static func cut(_ history: [Bubble], at message: String?) -> [Bubble] {
        Array(history.prefix(ChatRestore.keep(history.map { (isUser: $0.isUser, text: $0.text) }, before: message)))
    }

    /// Shows a stored conversation; the next message continues it. A turn running on it (an
    /// order's, one from another device) is followed, shown once after the transcript up to it.
    func open(_ session: ChatSessionInfo) async {
        guard canLeave else { return }
        if let facts, facts.modelOptions != nil {
            let choice = ChatModelMenu.choice(of: session, facts)
            baseModel = choice
            prefs.setBaseModel(agentID, choice)
        }
        detach()
        // Choosing another thread already ends the one on screen: a late answer for a message
        // written in it must not land in the history about to be shown.
        conversation = UUID()
        let thread = conversation
        var history: [Bubble]
        do {
            history = try await transcript(session.sid)
            error = nil
        } catch {
            history = []
            self.error = HubStore.message(error)
        }
        guard thread == conversation else { return }
        let runs = (try? await fetch("\(base)/runs?recent=0")).flatMap { try? JSONDecoder().decode(RunsResponse.self, from: $0) }?.runs ?? []
        guard thread == conversation else { return }
        sessionID = session.sid
        jobs = []
        if !isRunning, let run = ChatRestore.running(runs, sid: session.sid, except: attached) {
            let background = run.trigger == "background"
            bubbles = Self.cut(history, at: run.message) + (background ? [] : [Bubble(isUser: true, text: run.message)])
            attachRun(run.id, background: background, elsewhere: !background)
        } else {
            bubbles = history
        }
    }

    /// When the chat opens: the agent's latest run that is going, or ended in the last half hour,
    /// comes back as the conversation, once per opening of the app.
    func restore() async {
        guard !restored else { return }
        restored = true
        guard bubbles.isEmpty, !isRunning else { return }
        // The conversation on show when the wait began: the person may open an earlier chat or
        // start a new one meanwhile, and the run then belongs to none of what is on show.
        let thread = conversation
        func still() -> Bool { thread == conversation && bubbles.isEmpty && !isRunning }
        guard let data = try? await fetch("\(root)/runs?recent=\(ChatRestore.recentSeconds)"),
              let runs = try? JSONDecoder().decode(RunsResponse.self, from: data).runs,
              let run = ChatRestore.latest(runs, agent: agentID), !attached.contains(run.id), still() else { return }
        var history: [Bubble] = []
        if let sid = run.sessionId, let read = try? await transcript(sid) { history = Self.cut(read, at: run.message) }
        guard still(), !attached.contains(run.id) else { return }
        let sid = run.sid ?? run.sessionId
        if run.trigger == "background" {
            // A turn the agent started by itself has no message of the person's; one that ended is in the transcript.
            var shown = history
            if run.status != "running", let read = try? await transcript(sid ?? "") { shown = read }
            guard still(), !attached.contains(run.id) else { return }
            sessionID = sid
            bubbles = shown
            if run.status == "running" { attachRun(run.id, background: true, elsewhere: false) } else { attached.insert(run.id) }
            return
        }
        sessionID = sid
        bubbles = history + [Bubble(isUser: true, text: run.message)]
        attachRun(run.id, background: false, elsewhere: false)
    }

    // MARK: Watch

    /// Follows the watch stream while the page is open: turns started elsewhere on the conversation
    /// on show, and its background jobs. A stream that drops is opened again.
    func watch() async {
        var failures = 0
        while !Task.isCancelled {
            do {
                let (_, news) = try await stream("GET", "\(root)/watch", nil)
                failures = 0
                for try await message in news {
                    if let n = ChatWatchNews.decode(message.data) { await take(n) }
                }
            } catch {
                if Task.isCancelled { return }
                failures += 1
            }
            if Task.isCancelled { return }
            do { try await sleep(ChatReconnect.delay(after: max(1, failures))) } catch { return }
        }
    }

    /// One piece of watch news for this agent.
    func take(_ news: ChatWatchNews) async {
        guard let sid = sessionID else { return }
        switch news {
        case .jobs(let agent, let session, let list):
            guard agent == nil || agent == agentID, session == sid else { return }
            jobs = list
            for i in bubbles.indices where !bubbles[i].isUser && !bubbles[i].live {
                let next = ChatJob.apply(list, to: bubbles[i].steps)
                if next != bubbles[i].steps { bubbles[i].steps = next }
            }
        case .run(let run):
            guard run.agent == agentID, run.sessionId == sid || run.sid == sid, !attached.contains(run.id) else { return }
            let thread = conversation
            if run.status != "running" {
                // A turn that started and ended unseen: the transcript, which holds it, replaces what is shown.
                guard !isRunning else { return }
                attached.insert(run.id)
                if let history = try? await transcript(sid), thread == conversation, !isRunning { bubbles = history }
                return
            }
            // A turn of the person's while one is followed here is this phone's own.
            if run.trigger != "background" && run.trigger != "delegation" && isRunning { return }
            let background = run.trigger == "background"
            let source = Source.attach(runID: run.id, background: background, elsewhere: !background)
            let own = background ? [] : [Bubble(isUser: true, text: run.message)]
            if !isRunning, !background, let history = try? await transcript(sid) {
                // Marked attached only here, once it is begun or queued: a run dropped on the way
                // (another thread opened meanwhile) stays news for the next time it is told.
                guard thread == conversation, sessionID == sid, !isRunning, !attached.contains(run.id) else { return }
                bubbles = Self.cut(history, at: run.message) + own
            } else {
                guard thread == conversation, !attached.contains(run.id) else { return }
                bubbles += own
            }
            attached.insert(run.id)
            if isRunning { attachQueue.append(source) } else { begin(source) }
        }
    }

    // MARK: Sending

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

    private func turn(_ bubble: UUID, _ text: String, _ images: [ChatImage], _ intentID: String?, _ timezone: String?) -> QueuedTurn {
        QueuedTurn(bubble: bubble, text: text, images: images, intentID: intentID, timezone: timezone, model: turnModel, permission: turnPermission)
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
        begin(.new(turn(bubble.id, text, images, intentID, timezone)))
    }

    /// The person's answer to one of the running turn's approvals, or to its questions (`answers`;
    /// nil skips them). Returns nil when it reached the Space, else what the card shows.
    func answer(_ requestID: String, allow: Bool, answers: [String: [String]]? = nil) async -> String? {
        guard let runID else { return String(localized: "The answer did not reach the agent: no turn is running") }
        do {
            _ = try await call("POST", "\(base)/runs/\(SpacePath.escape(runID))/approvals/\(SpacePath.escape(requestID))", ChatRows.approvalBody(allow: allow, answers: answers))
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
                _ = try await call("POST", "\(base)/runs/\(SpacePath.escape(runID))/steer", body)
            } catch {
                // The person moved to another thread while the answer was on its way: the message
                // belongs to the one that is gone, not to the new one.
                guard self.conversation == conversation else { return }
                guard ChatSteer.refused(error) else {
                    // No answer (a timeout, a dropped link): the turn may have taken it, so it is
                    // not sent again; it stays waiting in the reply and the person is told.
                    self.error = String(format: String(localized: "The message may not have reached the agent: %@"), HubStore.message(error))
                    return
                }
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
        queue.append(turn(bubble.id, text, images, intentID, timezone))
    }

    /// Starts the next waiting turn when nothing runs.
    private func drain() {
        guard !isRunning else { return }
        if !queue.isEmpty { begin(.new(queue.removeFirst())) } else if !attachQueue.isEmpty { begin(attachQueue.removeFirst()) }
    }

    private func attachRun(_ id: String, background: Bool, elsewhere: Bool) {
        attached.insert(id)
        begin(.attach(runID: id, background: background, elsewhere: elsewhere))
    }

    private func begin(_ source: Source) {
        var reply = Bubble(isUser: false, text: "", activity: .starting, live: true)
        var index = bubbles.count
        switch source {
        case .new(let turn):
            // A queued turn's reply belongs right after its own message: with two waiting, appending it
            // at the end would separate each message from the turn that answers it.
            if let at = bubbles.firstIndex(where: { $0.id == turn.bubble }) { index = at + 1 }
            followingElsewhere = false
        case .attach(_, let background, let elsewhere):
            reply.activity = background ? .background : .reconnecting
            reply.background = background
            followingElsewhere = elsewhere
        }
        bubbles.insert(reply, at: index)
        isRunning = true
        stopRequested = false
        stopping = false
        runID = nil
        pending = []
        steersSeen = 0
        let thread = conversation
        follower = Task { [weak self] in
            await self?.follow(source, into: reply.id, thread: thread)
        }
    }

    private func follow(_ source: Source, into replyID: UUID, thread: UUID) async {
        var reply = ChatReply()
        if case .attach(_, let background, _) = source { reply.activity = background ? .background : .reconnecting }
        var asks: [String: Ask] = [:]
        var cards: [ShownChatCard] = []
        func show(final: Bool = false) {
            guard thread == conversation, let i = bubbles.firstIndex(where: { $0.id == replyID }) else { return }
            bubbles[i].text = reply.stopped ? [reply.text, String(localized: "Stopped.")].filter { !$0.isEmpty }.joined(separator: "\n\n") : reply.text
            bubbles[i].note = Self.note(of: reply)
            bubbles[i].tools = reply.tools
            bubbles[i].steps = jobs.isEmpty || !final ? reply.steps : ChatJob.apply(jobs, to: reply.steps)
            bubbles[i].asks = asks
            bubbles[i].cards = cards
            bubbles[i].denied = reply.denied
            bubbles[i].activity = final ? nil : reply.activity
            while steersSeen < reply.consumedSteers.count {
                takePending(reply.consumedSteers[steersSeen])
                steersSeen += 1
            }
            bubbles[i].pending = final ? [] : pending
            if final { bubbles[i].live = false }
        }
        do {
            var first: AsyncThrowingStream<SSEMessage, Error>?
            switch source {
            case .new(let turn):
                var body = ChatTurnRequest(message: turn.text, permission: turn.permission, images: turn.images, model: turn.model).body(sessionID: sessionID)
                if let intentID = turn.intentID {
                    body["intentId"] = intentID
                    body["timezone"] = turn.timezone ?? TimeZone.current.identifier
                }
                let (id, opened) = try await stream("POST", "\(base)/chat", body)
                if let id { attached.insert(id) }
                runID = id
                first = opened
            case .attach(let id, _, _):
                // Opened below, through the same tries as a reopen.
                runID = id
            }
            // Stop was pressed before the Space named the run: send it now that it has.
            if stopRequested, let id = runID { sendStop(id) }
            let end = try await RunEvents.read(opening: { after in
                if after == 0, let opened = first {
                    first = nil
                    return opened
                }
                // The stream ended without the run saying it was done: follow the run again.
                guard let run = self.runID else { return nil }
                return try await self.stream("GET", "\(self.base)/runs/\(SpacePath.escape(run))/events?after=\(after)", nil).stream
            }, sleep: sleep, reconnecting: {
                reply.activity = .reconnecting
                show()
            }) { line in
                reply.apply(line)
                // A new conversation is named by its first events: watch news of it counts from then on.
                if thread == self.conversation, self.sessionID == nil, let sid = reply.sessionID { self.sessionID = sid }
                if let more = ShownChatCard.event(line) { cards += more }
                ChatRows.track(line, in: &asks)
                show()
                return reply.finished
            }
            if end == .lost { reply.note = String(localized: "The connection was lost; the reply may still be running on the Space.") }
            // Detached (another conversation was opened): the run goes on; nothing here is touched.
            if end == .cancelled, thread != conversation || Task.isCancelled { return }
        } catch {
            if Task.isCancelled { return }
            reply.note = "⚠️ " + HubStore.message(error)
        }
        guard thread == conversation else { return }
        reply.endSteps()
        reply.activity = nil
        sessionID = reply.sessionID ?? sessionID
        runID = nil
        show(final: true)
        pending = []
        followingElsewhere = false
        // A message that could not join this turn goes now, in the order it was written; then a run
        // that started elsewhere meanwhile.
        if !queue.isEmpty {
            isRunning = false
            begin(.new(queue.removeFirst()))
        } else if !attachQueue.isEmpty {
            isRunning = false
            begin(attachQueue.removeFirst())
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
                _ = try await call("POST", "\(base)/runs/\(SpacePath.escape(run))/stop", [:])
            } catch {
                guard conversation == self.conversation, self.runID == run else { return }
                self.error = HubStore.message(error)
                self.stopRequested = false
                self.stopping = false
            }
        }
    }
}
