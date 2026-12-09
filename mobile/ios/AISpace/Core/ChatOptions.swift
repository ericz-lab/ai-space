import Foundation

/// The chat's choices kept on the phone, per Space, as the panel keeps them in the browser
/// (src/web/Chat.tsx): the Claude model pick (`chat-model`), the permission (`chat-perm`), and
/// each agent's runtime/tier choice (`chat-base-model:<agent>`).
struct ChatPrefs {
    let defaults: UserDefaults
    let space: String

    private func key(_ name: String) -> String { "chat.\(space).\(name)" }

    var model: String {
        get { defaults.string(forKey: key("chat-model")) ?? "" }
        nonmutating set { defaults.set(newValue, forKey: key("chat-model")) }
    }

    var permission: ChatPermission {
        get { ChatPermission(rawValue: defaults.string(forKey: key("chat-perm")) ?? "") ?? .readOnly }
        nonmutating set { defaults.set(newValue.rawValue, forKey: key("chat-perm")) }
    }

    func baseModel(_ agent: String) -> String { defaults.string(forKey: key("chat-base-model:\(agent)")) ?? "" }
    func setBaseModel(_ agent: String, _ value: String) { defaults.set(value, forKey: key("chat-base-model:\(agent)")) }
}

/// The chat's model menu (src/web/Chat.tsx, chat-request.ts `queuedChatTurn`). An agent that
/// advertises runtime/tier choices, and Space Assistant, sends its own runtime/tier pick; any other
/// agent (an older peer's) the shared Claude model pick.
enum ChatModelMenu {
    struct Option: Equatable, Identifiable {
        var value: String
        var label: String
        /// Why it cannot be picked; nil when it can.
        var reason: String?
        var id: String { value }
    }

    struct Group: Equatable, Identifiable {
        var runtime: String
        var options: [Option]
        var id: String { runtime }
    }

    static func picksRuntime(_ a: AgentFacts) -> Bool {
        (a.app == "space" && a.name == "assistant") || a.modelOptions != nil
    }

    /// The model a turn is sent with: the agent's runtime pick, or the shared one.
    static func turnModel(_ a: AgentFacts, base: String, shared: String) -> String? {
        let v = picksRuntime(a) ? base : shared
        return v.isEmpty ? nil : v
    }

    /// The Claude model menu of an agent without runtime choices.
    static let shared: [Option] = [
        Option(value: "", label: String(localized: "default model")),
        Option(value: "haiku", label: String(localized: "haiku · fast")),
        Option(value: "sonnet", label: "sonnet"),
        Option(value: "opus", label: String(localized: "opus · strong")),
        Option(value: "fable", label: String(localized: "fable · strongest")),
    ]

    /// A tier's name as the panel says it (`modelTier.<tier>`).
    static func tier(_ t: String?) -> String {
        switch t {
        case "basic"?: return String(localized: "Basic")
        case "junior"?: return String(localized: "Junior")
        case "intermediate"?: return String(localized: "Intermediate")
        case "advanced"?: return String(localized: "Advanced")
        case let t?: return t.prefix(1).uppercased() + t.dropFirst()
        case nil: return ""
        }
    }

    /// The runtime choices grouped by runtime, each `runtime · Tier · model`; one that is not
    /// signed in or offline greyed with the reason.
    static func groups(_ options: [ModelChoice]) -> [Group] {
        var order: [String] = []
        var by: [String: [Option]] = [:]
        for o in options {
            let runtime = o.runtime ?? ""
            if by[runtime] == nil { order.append(runtime) }
            let label = [runtime, tier(o.tier), o.model ?? ""].filter { !$0.isEmpty }.joined(separator: " · ")
            by[runtime, default: []].append(Option(value: o.value, label: label.isEmpty ? o.value : label, reason: ModelChoiceText.reason(o.unavailable)))
        }
        return order.map { Group(runtime: $0, options: by[$0] ?? []) }
    }

    /// The first line of the runtime menu: the agent's default.
    static func defaultLabel(_ a: AgentFacts) -> String {
        [String(localized: "default model"), a.runtime ?? ""].filter { !$0.isEmpty }.joined(separator: " · ")
    }

    /// A saved choice the Space no longer offers, shown marked so nothing is rewritten unseen.
    static func savedNotOffered(_ value: String, _ a: AgentFacts) -> Bool {
        !value.isEmpty && !(a.modelOptions ?? []).contains { $0.value == value }
    }

    /// What the menu's button reads.
    static func shown(_ value: String, _ a: AgentFacts) -> String {
        if !picksRuntime(a) || a.modelOptions == nil {
            return shared.first { $0.value == value }?.label ?? value
        }
        if value.isEmpty { return defaultLabel(a) }
        if let o = groups(a.modelOptions ?? []).flatMap(\.options).first(where: { $0.value == value }) { return o.label }
        return ModelChoiceText.saved(value)
    }

    /// Changing runtime starts a new conversation: a session belongs to the runtime it ran on.
    static func changesRuntime(from old: String, to new: String, _ a: AgentFacts) -> Bool {
        func runtime(_ v: String) -> String { String((v.isEmpty ? (a.runtime ?? "") : v).split(separator: "/").first ?? "") }
        return runtime(old) != runtime(new)
    }

    /// The runtime choice of a stored session: its runtime and model among the options, else `runtime/model`.
    static func choice(of s: ChatSessionInfo, _ a: AgentFacts) -> String {
        let runtime = s.runtime ?? a.runtime ?? ""
        if let o = (a.modelOptions ?? []).first(where: { $0.runtime == runtime && $0.model == s.model }) { return o.value }
        return s.model.map { "\(runtime)/\($0)" } ?? ""
    }
}

/// A team member's one permission (docs/orders.md#team): orders and delegations use it, so for a
/// member the chat's permission menu shows and writes the team's (src/web/chat-request.ts).
enum ChatTeam {
    /// The member an agent is: its `[<peer>/]<app>/<agent>` among the members' agents.
    static func member(_ members: [OrdersMember], app: String, name: String, peer: String?) -> OrdersMember? {
        let id = "\(peer.map { "\($0)/" } ?? "")\(app)/\(name)"
        return members.first { $0.agent == id }
    }

    static func chat(_ p: OrdersPermission) -> ChatPermission {
        switch p {
        case .ask: return .readOnly
        case .edit: return .editFiles
        case .full: return .all
        }
    }

    static func team(_ p: ChatPermission) -> OrdersPermission {
        switch p {
        case .readOnly: return .ask
        case .editFiles: return .edit
        case .all: return .full
        }
    }

    static func body(role: String, _ p: ChatPermission) -> [String: Any] {
        ["members": [["role": role, "permission": team(p).rawValue]]]
    }
}

/// Bringing a conversation back (docs/panel.md#chat): the latest run of the agent, a transcript cut
/// where the run's own message starts, and the watch stream's news.
enum ChatRestore {
    /// How far back a run is restored when the chat opens: still going, or ended in the last half hour.
    static let recentSeconds = 1800

    /// The agent's newest run among `runs` (the Space lists them newest first).
    static func latest(_ runs: [ChatRun], agent: String) -> ChatRun? {
        runs.filter { $0.agent == agent }.max { $0.startedAt < $1.startedAt }
    }

    /// A running run on a session, by either of its ids.
    static func running(_ runs: [ChatRun], sid: String, except: Set<String> = []) -> ChatRun? {
        runs.first { $0.status == "running" && ($0.sessionId == sid || $0.sid == sid) && !except.contains($0.id) }
    }

    /// How many messages of a transcript come before the run: up to the last message of the person's
    /// that holds the run's own; all of them when none does (src/web/run-follow.ts `historyBeforeRun`).
    static func keep(_ messages: [(isUser: Bool, text: String)], before message: String?) -> Int {
        let own = (message ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard !own.isEmpty else { return messages.count }
        return messages.lastIndex { $0.isUser && $0.text.contains(own) } ?? messages.count
    }
}

/// One frame of `GET /api/agents/watch`: a run that started or changed, or a conversation's job list.
enum ChatWatchNews: Equatable {
    case run(ChatRun)
    case jobs(agent: String?, sessionID: String, jobs: [ChatJob])

    private struct Body: Decodable {
        var type: String
        var run: ChatRun?
        var agent: String?
        var sessionId: String?
        var jobs: Lossy<ChatJob>?
    }

    static func decode(_ line: String) -> ChatWatchNews? {
        guard let body = try? JSONDecoder().decode(Body.self, from: Data(line.utf8)) else { return nil }
        switch body.type {
        case "run": return body.run.map(ChatWatchNews.run)
        case "jobs":
            guard let sid = body.sessionId else { return nil }
            return .jobs(agent: body.agent, sessionID: sid, jobs: body.jobs?.elements ?? [])
        default: return nil
        }
    }
}
