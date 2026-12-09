import Foundation

/// Settings › Status beyond services and backups (src/web/SettingsStatus.tsx): this Space's running
/// time, the private network, every machine's runtimes, the speech providers, and how each peer is
/// reached. Each comes from its own route; an older Space without one leaves its group away.

/// `GET /api/space/uptime` (docs/usage.md#uptime).
struct SpaceUptime: Decodable, Hashable {
    var currentMs: Double
    var totalMs: Double
    var firstStartedAt: String

    static func decode(_ data: Data) -> SpaceUptime? {
        struct Body: Decodable { var uptime: SpaceUptime? }
        return (try? JSONDecoder().decode(Body.self, from: data))?.uptime
    }

    /// "Running for 2h 5m · 3d 4h in all since 1 Dec 2026".
    func line(since format: (Date) -> String = { $0.formatted(date: .abbreviated, time: .omitted) }) -> String {
        let since = ISO8601.parse(firstStartedAt).map(format) ?? firstStartedAt
        return String(localized: "Running for \(HubFormat.duration(ms: currentMs)) · \(HubFormat.duration(ms: totalMs)) in all since \(since)")
    }
}

/// The tint of a status dot, as the panel's `status` classes: ok, paused (amber), down (red), archived (grey).
enum StatusTone: Equatable { case ok, paused, down, archived }

// MARK: Mesh (docs/mesh.md)

enum MeshPath: String, Decodable, Hashable { case direct, relay, idle }

struct MeshNode: Decodable, Hashable {
    var name: String
    var dnsName: String = ""
    var addresses: [String] = []
    var online: Bool = false
    var os: String?
    var tags: [String] = []
    var path: MeshPath?
    var relay: String?

    private enum CodingKeys: String, CodingKey { case name, dnsName, addresses, online, os, tags, path, relay }

    init(name: String, online: Bool, path: MeshPath? = nil, addresses: [String] = []) {
        self.name = name
        self.online = online
        self.path = path
        self.addresses = addresses
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        name = try c.decode(String.self, forKey: .name)
        dnsName = (try? c.decode(String.self, forKey: .dnsName)) ?? ""
        addresses = (try? c.decode([String].self, forKey: .addresses)) ?? []
        online = (try? c.decode(Bool.self, forKey: .online)) ?? false
        os = try? c.decode(String.self, forKey: .os)
        tags = (try? c.decode([String].self, forKey: .tags)) ?? []
        path = try? c.decode(MeshPath.self, forKey: .path)
        relay = try? c.decode(String.self, forKey: .relay)
    }

    /// Its first IPv4 address, else its first.
    var address: String { addresses.first { !$0.contains(":") } ?? addresses.first ?? "" }

    /// Online is the word for this machine; for another node it is how traffic goes now. An offline
    /// node is grey, not red: a laptop that sleeps is not a fault. Relayed is amber, worth a look.
    func badge(isSelf: Bool) -> (tone: StatusTone, text: String) {
        let tone: StatusTone = !online || path == .idle ? .archived : path == .relay ? .paused : .ok
        if !online { return (tone, String(localized: "offline")) }
        guard !isSelf, let path else { return (tone, String(localized: "up")) }
        switch path {
        case .direct: return (tone, String(localized: "direct"))
        case .relay: return (tone, String(localized: "relayed"))
        case .idle: return (tone, String(localized: "idle"))
        }
    }

    /// What the row says under the name: the address, the system and the relay region.
    var detail: String {
        [address, os, relay.map { "relay: \($0)" }].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · ")
    }
}

/// An outgoing connection and whether its endpoint is a node of the mesh.
struct MeshConnection: Decodable, Hashable {
    var id: String
    var name: String
    var host: String?
    var onMesh: Bool?
    var node: String?
    var path: MeshPath?
}

struct MeshStatus: Decodable, Hashable {
    var available: Bool = false
    var reason: String?
    var me: MeshNode?
    var nodes: [MeshNode] = []
    var connections: [MeshConnection] = []

    private enum CodingKeys: String, CodingKey { case available, reason, me = "self", nodes, connections }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        available = (try? c.decode(Bool.self, forKey: .available)) ?? false
        reason = try? c.decode(String.self, forKey: .reason)
        me = try? c.decode(MeshNode.self, forKey: .me)
        nodes = (try? c.decode(Lossy<MeshNode>.self, forKey: .nodes).elements) ?? []
        connections = (try? c.decode(Lossy<MeshConnection>.self, forKey: .connections).elements) ?? []
    }

    /// The mesh when this machine's client runs; nil otherwise (the group then stays away).
    static func decode(_ data: Data) -> MeshStatus? {
        guard let m = try? JSONDecoder().decode(MeshStatus.self, from: data), m.available else { return nil }
        return m
    }

    /// This machine first, then every other node.
    var rows: [(node: MeshNode, isSelf: Bool)] { (me.map { [($0, true)] } ?? []) + nodes.map { ($0, false) } }
}

// MARK: Runtimes and speech (docs/model-machines.md#status, docs/speech.md#status)

/// Why a runtime or provider rests or failed, in the panel's words (`failureText`).
enum FailureKind {
    static func text(_ kind: String) -> String {
        switch kind {
        case "credit": return String(localized: "out of credit")
        case "quota": return String(localized: "quota used up")
        case "rate": return String(localized: "rate limited")
        case "auth": return String(localized: "sign-in refused")
        case "transport": return String(localized: "connection failing")
        default: return String(localized: "other error")
        }
    }
}

/// One runtime on one machine (`GET /api/model/status`).
struct MachineCell: Decodable, Hashable, Identifiable {
    var machine: String
    var runtime: String
    var kind: String?
    var reachable: Bool?
    var installed: Bool?
    var signedIn: Bool?
    var detail: String?
    var probeTimedOut: Bool?
    var checkedAt: String?
    var limitedUntil: String?
    var restKind: String?
    var lastError: String?
    var lastErrorKind: String?
    var lastOkAt: String?
    var used: Bool?
    var problem: String?

    var id: String { "\(machine)|\(runtime)" }

    /// Red only for a used cell that cannot answer; an unused one is grey. A resting cell says why.
    var state: (tone: StatusTone, text: String) {
        let text: String
        if reachable == false { text = String(localized: "unreachable") }
        else if installed == false { text = String(localized: "not installed") }
        else if signedIn == false { text = String(localized: "not signed in") }
        else if limitedUntil != nil { text = restKind.map(FailureKind.text) ?? String(localized: "limited") }
        else if probeTimedOut == true { text = String(localized: "status check timed out") }
        else if checkedAt != nil || lastOkAt != nil { text = String(localized: "ready") }
        else { text = String(localized: "not checked") }
        if let problem { return (problem == "limited" ? .paused : .down, text) }
        let ready = reachable != false && installed != false && signedIn != false && limitedUntil == nil && probeTimedOut != true && (checkedAt != nil || lastOkAt != nil)
        return (ready ? .ok : .archived, text)
    }
}

struct RuntimeStatus: Decodable, Hashable {
    var machines: [MachineCell] = []
    var servesPeers: [String] = []
    var fallback: [String: [String]] = [:]

    private enum CodingKeys: String, CodingKey { case machines, servesPeers, fallback }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        machines = (try? c.decode(Lossy<MachineCell>.self, forKey: .machines).elements) ?? []
        servesPeers = (try? c.decode([String].self, forKey: .servesPeers)) ?? []
        fallback = (try? c.decode([String: [String]].self, forKey: .fallback)) ?? [:]
    }

    /// "Fallback: codex/basic → claude/basic; …", sorted by key.
    var fallbackLine: String? {
        guard !fallback.isEmpty else { return nil }
        let list = fallback.keys.sorted().map { "\($0) → \(fallback[$0]!.joined(separator: ", "))" }.joined(separator: "; ")
        return String(localized: "Fallback: \(list)")
    }
}

/// One speech provider (`GET /api/speech`).
struct SpeechCell: Decodable, Hashable, Identifiable {
    var provider: String
    var kind: String?
    var capabilities: [String] = []
    var selfHosted: Bool?
    var `where`: String?
    var off: String?
    var located: Bool?
    var reachable: Bool?
    var signedIn: Bool?
    var limitedUntil: String?
    var restKind: String?
    var lastOkAt: String?
    var roles: [String] = []
    var used: Bool?
    var problem: String?

    var id: String { provider }

    var state: (tone: StatusTone, text: String) {
        let text: String
        var ready = false
        if off != nil { text = String(localized: "off") }
        else if located == false { text = String(localized: "not found") }
        else if reachable == false { text = String(localized: "unreachable") }
        else if signedIn == false { text = String(localized: "not signed in") }
        else if limitedUntil != nil { text = restKind.map(FailureKind.text) ?? String(localized: "limited") }
        else {
            text = String(localized: "ready")
            ready = true
        }
        if let problem { return (problem == "limited" ? .paused : .down, text) }
        return (ready ? .ok : .archived, text)
    }

    /// "API · can: asr, tts · used for: asr".
    var detail: String {
        var parts = [selfHosted == true ? String(localized: "self-hosted") : String(localized: "API")]
        if !capabilities.isEmpty { parts.append(String(localized: "can: \(capabilities.joined(separator: ", "))")) }
        parts.append(roles.isEmpty ? String(localized: "not in use") : String(localized: "used for: \(roles.joined(separator: ", "))"))
        if let off { parts.append(off) }
        return parts.joined(separator: " · ")
    }
}

struct SpeechStatus: Decodable, Hashable {
    struct Usage: Decodable, Hashable {
        var calls: Double = 0
        var audioSeconds: Double = 0
        var chars: Double = 0
        var costUsd: Double?
    }

    var configError: String?
    var warnings: [String] = []
    var defaults: [String: String] = [:]
    var fallback: [String: [String]] = [:]
    var providers: [SpeechCell] = []
    var usage24h: Usage?

    private enum CodingKeys: String, CodingKey { case configError, warnings, defaults = "default", fallback, providers, usage24h }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        configError = try? c.decode(String.self, forKey: .configError)
        warnings = (try? c.decode([String].self, forKey: .warnings)) ?? []
        defaults = ((try? c.decode([String: String?].self, forKey: .defaults)) ?? [:]).compactMapValues { $0 }
        fallback = ((try? c.decode([String: [String]?].self, forKey: .fallback)) ?? [:]).compactMapValues { $0 }.filter { !$0.value.isEmpty }
        providers = (try? c.decode(Lossy<SpeechCell>.self, forKey: .providers).elements) ?? []
        usage24h = try? c.decode(Usage.self, forKey: .usage24h)
    }

    /// The group shows when there is a provider or the configuration does not load.
    var shown: Bool { !providers.isEmpty || configError != nil }

    var defaultsLine: String? {
        let list = ["asr", "tts", "live"].compactMap { r in defaults[r].map { "\(r) → \($0)" } }
        return providers.isEmpty || list.isEmpty ? nil : String(localized: "Default: \(list.joined(separator: "; "))")
    }

    var fallbackLine: String? {
        let list = ["asr", "tts", "live"].compactMap { r in fallback[r].map { "\(r) → \($0.joined(separator: ", "))" } }
        return list.isEmpty ? nil : String(localized: "Fallback: \(list.joined(separator: "; "))")
    }

    var usageLine: String? {
        guard let u = usage24h, u.calls > 0 else { return nil }
        let minutes = String(format: "%.1f", u.audioSeconds / 60)
        return String(localized: "Last 24 h: \(Int(host: u.calls, .towardZero)) calls · \(minutes) min of audio · \(Int(host: u.chars, .towardZero)) characters · \(HubFormat.cost(u.costUsd))")
    }
}

// MARK: Services and peers

/// A service's control, as the panel offers it for a unit the Space supervises (docs/supervision.md).
enum ServiceAction: String, CaseIterable, Identifiable {
    case start, stop, restart

    var id: String { rawValue }
    var title: String {
        switch self {
        case .start: return String(localized: "Start")
        case .stop: return String(localized: "Stop until the next sync")
        case .restart: return String(localized: "Restart")
        }
    }
    var symbol: String {
        switch self {
        case .start: return "play.fill"
        case .stop: return "stop.fill"
        case .restart: return "arrow.clockwise"
        }
    }

    /// Only what can do something now: no Start on a service that answers, no Stop on one that is
    /// down; none on a peer's service or one the operator's unit runs.
    static func offered(_ s: SpaceService) -> [ServiceAction] {
        guard s.peer == nil, s.supervisor == "space", s.status == "active" else { return [] }
        return allCases.filter { a in
            switch a {
            case .start: return s.health != "ok"
            case .stop: return s.health != "down"
            case .restart: return true
            }
        }
    }
}

/// How a peer is reached, from its connection (`/api/panel/connections`) and the mesh's view of it.
enum PeerReach {
    static func text(peer: String, legacy: Bool, links: [SpaceLink], mesh: MeshStatus?) -> String? {
        if legacy { return String(localized: "legacy") }
        guard let link = links.first(where: { $0.peer?.name == peer }) ?? links.first(where: { $0.name == peer }) else { return nil }
        if link.via == "fallback", let fb = link.fallback, let host = URL(string: fb)?.host {
            return String(localized: "on the fallback, \(host)")
        }
        let path = link.mesh?.path ?? mesh?.connections.first { $0.id == link.id && $0.onMesh == true }?.path
        let onMesh = link.mesh != nil || mesh?.connections.contains { $0.id == link.id && $0.onMesh == true } == true
        if onMesh {
            switch path {
            case .direct?: return String(localized: "over the mesh, direct")
            case .relay?: return String(localized: "over the mesh, relayed")
            default: return String(localized: "over the mesh")
            }
        }
        return link.url.flatMap { URL(string: $0)?.host }
    }
}

/// What the summary line tallies as a problem (SettingsStatus.tsx): an active service down, a peer
/// down, a runtime or speech provider something uses that cannot answer, a speech configuration that
/// does not load, a backup gone stale.
enum StatusProblems {
    static func count(services: [SpaceService], peersDown: Int, backups: [SpaceBackup], runtimes: RuntimeStatus?, speech: SpeechStatus?) -> Int {
        services.filter { ($0.status ?? "active") == "active" && ($0.health == "down" || $0.unitProblem) }.count
            + peersDown
            + (runtimes?.machines.filter { $0.problem != nil }.count ?? 0)
            + (speech?.providers.filter { $0.problem != nil }.count ?? 0)
            + (speech?.configError != nil ? 1 : 0)
            + backups.filter { $0.stale == true && $0.retired != true }.count
    }
}
