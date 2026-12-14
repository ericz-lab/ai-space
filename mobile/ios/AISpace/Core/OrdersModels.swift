import Foundation

/// The shapes the Orders page reads (docs/orders.md, src/space/orders/api.ts, src/web/orders-rules.ts):
/// the topics with their lead and delegations, the orders of a topic, the team, the settings and
/// the scheduled orders. A field the TypeScript marks optional is optional here, so an older or a
/// newer Space still decodes.

enum TopicState: String, Decodable, Hashable {
    case working
    case needsYou = "needs-you"
    case done
    case failed
}

enum OrdersPermission: String, Decodable, Hashable, CaseIterable {
    case ask, edit, full
}

/// Who leads a topic: the Director's row, or the member it was given to (`role: ""` once that member was removed).
struct LeadView: Decodable, Hashable {
    var agent: String
    var role: String
    var title: String
    var i18n: I18n?
    var permission: OrdersPermission

    func name(_ lang: String) -> String { Lang.pick(title, i18n, \.title, lang: lang) }
}

/// One note of a delegation's record: the brief, an added message, the stop, the result.
struct DelegationNote: Decodable, Hashable {
    var seq: Int
    var at: String
    var kind: String
    var text: String
    var taken: Bool?
    var readAt: String?
    var reason: String?
}

/// A delegation as the routes and the run event give it (src/space/agents/delegation-view.ts).
struct DelegationView: Decodable, Hashable, Identifiable {
    struct From: Decodable, Hashable {
        var agent: String
        var session: String?
    }
    struct To: Decodable, Hashable {
        var agent: String
        var role: String
        var title: String
        var machine: String
        var session: String?
        var runId: String?
    }
    enum State: String, Decodable, Hashable {
        case running, waiting, done, error, stopped, timeout, interrupted
    }

    var id: Int
    var label: String
    var from: From
    var to: To
    var state: State
    var permission: OrdersPermission
    var orderId: Int?
    var continued: Int?
    var createdAt: String
    var endedAt: String?
    var notes: [DelegationNote]
    var delivered: String?
    var asking: [String]
    var unreachableSince: String?

    var ended: Bool { [.done, .error, .stopped, .timeout, .interrupted].contains(state) }

    init(id: Int, label: String? = nil, from: From = From(agent: "space/director", session: nil), to: To, state: State,
         permission: OrdersPermission = .ask, orderId: Int? = nil, continued: Int? = nil, createdAt: String, endedAt: String? = nil,
         notes: [DelegationNote] = [], delivered: String? = nil, asking: [String] = [], unreachableSince: String? = nil) {
        self.id = id
        self.label = label ?? "Delegation #\(id)"
        self.from = from
        self.to = to
        self.state = state
        self.permission = permission
        self.orderId = orderId
        self.continued = continued
        self.createdAt = createdAt
        self.endedAt = endedAt
        self.notes = notes
        self.delivered = delivered
        self.asking = asking
        self.unreachableSince = unreachableSince
    }

    private enum CodingKeys: String, CodingKey {
        case id, label, from, to, state, permission, orderId, continued, createdAt, endedAt, notes, delivered, asking, unreachableSince
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(Int.self, forKey: .id)
        label = try c.decodeIfPresent(String.self, forKey: .label) ?? "Delegation #\(id)"
        from = try c.decodeIfPresent(From.self, forKey: .from) ?? From(agent: "", session: nil)
        to = try c.decode(To.self, forKey: .to)
        state = try c.decode(State.self, forKey: .state)
        permission = (try? c.decodeIfPresent(OrdersPermission.self, forKey: .permission)) ?? .ask
        orderId = try c.decodeIfPresent(Int.self, forKey: .orderId)
        continued = try c.decodeIfPresent(Int.self, forKey: .continued)
        createdAt = try c.decodeIfPresent(String.self, forKey: .createdAt) ?? ""
        endedAt = try c.decodeIfPresent(String.self, forKey: .endedAt)
        notes = try c.decodeIfPresent([DelegationNote].self, forKey: .notes) ?? []
        delivered = try c.decodeIfPresent(String.self, forKey: .delivered)
        asking = try c.decodeIfPresent([String].self, forKey: .asking) ?? []
        unreachableSince = try c.decodeIfPresent(String.self, forKey: .unreachableSince)
    }
}

struct TopicView: Decodable, Hashable, Identifiable {
    var id: Int
    var title: String
    var sessionId: String?
    var runId: String?
    var state: TopicState
    var summary: String
    var createdAt: String
    var lastActiveAt: String
    var archived: Bool
    var orders: Int?
    var asking: [String]?
    var delegations: [DelegationView]?
    var full: Bool?
    /// The topic's own model for its next turn; nil: the lead's setting.
    var model: String?
    /// The runtime its conversation runs on, when it has one: a model for it must be of this runtime.
    var runtime: String?
    /// Its lead; absent only from an older Space, read as the Director.
    var lead: LeadView?
    /// `plan`: its next turns run in plan mode.
    var mode: String?
    /// The effort its next turns run with; nil: the runtime's default.
    var effort: String?
    /// How many of its waiting orders were queued for the next turn.
    var queued: Int?
}

struct OrderView: Decodable, Hashable, Identifiable {
    struct Image: Decodable, Hashable {
        var mime: String
        var bytes: Int
        var url: String
    }

    var id: Int
    var label: String
    var topic: Int?
    var text: String
    var via: String?
    var image: Image?
    var createdAt: String
    var routedBy: String?
    var waiting: Bool
    var queued: Bool?
    var runId: String?
}

/// An imported room's conversation (hive): read-only; the first new turn in the topic was given it.
struct ImportedTranscript: Decodable, Hashable {
    struct Line: Decodable, Hashable {
        var at: String
        var who: String
        var text: String
    }
    var source: String
    var given: Bool
    var lines: [Line]
}

/// What each runtime's chat takes (`GET /api/orders` → `capabilities`).
struct ChatFeatures: Decodable, Hashable {
    var plan: Bool
    var effort: Bool
    var steer: Bool

    static let all = ChatFeatures(plan: true, effort: true, steer: true)
}

/// A team member as `GET /api/team` lists it.
struct OrdersMember: Decodable, Hashable, Identifiable {
    var role: String
    var title: String
    var i18n: I18n?
    var agent: String
    var summary: String
    var model: String?
    var permission: OrdersPermission
    var enabled: Bool
    var builtin: Bool
    var updatedAt: String?

    var id: String { role }
    func name(_ lang: String) -> String { Lang.pick(title, i18n, \.title, lang: lang) }
}

/// An agent a member may be; a peer's carries its machine, whether it answers, why it cannot be used, and its machine's models.
struct TeamAgent: Decodable, Hashable, Identifiable {
    var id: String
    var title: String
    var description: String?
    var builtin: Bool?
    var peer: String?
    var offline: Bool?
    var unavailable: String?
    var models: [ModelChoice]?
}

struct OrdersTeam: Decodable, Hashable {
    var members: [OrdersMember]
    var options: [ModelChoice]
    var permissions: [OrdersPermission]?
    var agents: [TeamAgent]

    private enum CodingKeys: String, CodingKey { case members, options, permissions, agents }

    init(members: [OrdersMember], options: [ModelChoice] = [], permissions: [OrdersPermission]? = nil, agents: [TeamAgent] = []) {
        self.members = members
        self.options = options
        self.permissions = permissions
        self.agents = agents
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        members = try c.decodeIfPresent(Lossy<OrdersMember>.self, forKey: .members)?.elements ?? []
        options = try c.decodeIfPresent(Lossy<ModelChoice>.self, forKey: .options)?.elements ?? []
        permissions = try? c.decodeIfPresent([OrdersPermission].self, forKey: .permissions)
        agents = try c.decodeIfPresent(Lossy<TeamAgent>.self, forKey: .agents)?.elements ?? []
    }
}

struct OrdersSettings: Decodable, Hashable {
    var topicDays: Int
    var notify: String
}

/// `GET /api/orders`: the topics, the count being sorted, the settings, the Director's setting, what each runtime takes.
struct OrdersList: Decodable, Hashable {
    struct Director: Decodable, Hashable {
        var model: String?
        var runtime: String?
    }

    var topics: [TopicView]
    var sorting: Int
    var settings: OrdersSettings
    var channels: [String]
    var full: Bool
    var director: Director?
    var capabilities: [String: ChatFeatures]?

    private enum CodingKeys: String, CodingKey { case topics, sorting, settings, channels, full, director, capabilities }

    init(topics: [TopicView], sorting: Int = 0, settings: OrdersSettings = OrdersSettings(topicDays: 3, notify: "default"), channels: [String] = [],
         full: Bool = false, director: Director? = nil, capabilities: [String: ChatFeatures]? = nil) {
        self.topics = topics
        self.sorting = sorting
        self.settings = settings
        self.channels = channels
        self.full = full
        self.director = director
        self.capabilities = capabilities
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        topics = try c.decodeIfPresent(Lossy<TopicView>.self, forKey: .topics)?.elements ?? []
        sorting = try c.decodeIfPresent(Int.self, forKey: .sorting) ?? 0
        settings = try c.decodeIfPresent(OrdersSettings.self, forKey: .settings) ?? OrdersSettings(topicDays: 3, notify: "default")
        channels = try c.decodeIfPresent([String].self, forKey: .channels) ?? []
        full = try c.decodeIfPresent(Bool.self, forKey: .full) ?? false
        director = try c.decodeIfPresent(Director.self, forKey: .director)
        capabilities = try? c.decodeIfPresent([String: ChatFeatures].self, forKey: .capabilities)
    }
}

/// `GET /api/orders/topics/:id`: the topic with its orders, delegations and an imported room.
struct TopicDetail: Decodable {
    var topic: TopicView?
    var orders: [OrderView]
    var delegations: [DelegationView]?
    var transcript: ImportedTranscript?

    private enum CodingKeys: String, CodingKey { case topic, orders, delegations, transcript }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        topic = try? c.decodeIfPresent(TopicView.self, forKey: .topic)
        orders = try c.decodeIfPresent(Lossy<OrderView>.self, forKey: .orders)?.elements ?? []
        delegations = try c.decodeIfPresent(Lossy<DelegationView>.self, forKey: .delegations)?.elements
        transcript = try? c.decodeIfPresent(ImportedTranscript.self, forKey: .transcript)
    }
}

/// A scheduled order (docs/orders.md#scheduled-orders), `ScheduleView` of the routes.
struct ScheduleView: Decodable, Hashable, Identifiable {
    var id: Int
    var title: String
    var text: String
    var to: String?
    var model: String?
    var schedule: OrderSchedule
    var into: String
    var topicId: Int?
    var enabled: Bool
    var createdAt: String
    var lastAt: String?
    var nextAt: String?
    var lastOrderId: Int?
}

/// What `POST /api/orders/schedules/propose` read out of the person's words.
struct ScheduleProposal: Decodable, Hashable {
    var title: String
    var text: String
    var schedule: OrderSchedule
    var nextAt: String
}

/// The scheduler's schedule as the orders routes take it: a cron with its IANA zone, an instant, or an interval.
enum OrderSchedule: Decodable, Hashable {
    case cron(expr: String, tz: String?)
    case at(String)
    case every(ms: Double, anchorMs: Double?)

    private enum CodingKeys: String, CodingKey { case kind, expr, tz, at, everyMs, anchorMs }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        switch try c.decode(String.self, forKey: .kind) {
        case "cron": self = .cron(expr: try c.decode(String.self, forKey: .expr), tz: try c.decodeIfPresent(String.self, forKey: .tz))
        case "at": self = .at(try c.decode(String.self, forKey: .at))
        case "every": self = .every(ms: try c.decode(Double.self, forKey: .everyMs), anchorMs: try c.decodeIfPresent(Double.self, forKey: .anchorMs))
        case let kind: throw DecodingError.dataCorruptedError(forKey: .kind, in: c, debugDescription: "unknown schedule kind \(kind)")
        }
    }

    /// The JSON the routes take.
    var json: [String: Any] {
        switch self {
        case .cron(let expr, let tz):
            var out: [String: Any] = ["kind": "cron", "expr": expr]
            if let tz { out["tz"] = tz }
            return out
        case .at(let at): return ["kind": "at", "at": at]
        case .every(let ms, let anchor):
            var out: [String: Any] = ["kind": "every", "everyMs": ms]
            if let anchor { out["anchorMs"] = anchor }
            return out
        }
    }
}
