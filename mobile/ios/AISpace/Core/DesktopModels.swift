import Foundation

/// The Remote Desktop page's data and rules, the phone's side of src/web/remote-desktop/desktop-rules.ts
/// (docs/desktop.md#the-viewer): the machines and their states, the status of each, the routes,
/// the answer to opening a session, why one ended, the recent sessions of every machine, the
/// remembered choices per machine. Foundation only; DesktopModelsTests pins it.

/// The viewer's choice of picture size and bitrate, capped by the host (docs/desktop.md#bitrate).
enum DesktopQuality: String, CaseIterable, Codable, Identifiable {
    case auto, full, sharp, balanced, smooth
    var id: String { rawValue }

    var title: String {
        switch self {
        case .auto: return String(localized: "Auto")
        case .full: return String(localized: "Full resolution")
        case .sharp: return String(localized: "Sharp")
        case .balanced: return String(localized: "Balanced")
        case .smooth: return String(localized: "Smooth")
        }
    }

    var hint: String {
        switch self {
        case .auto: return String(localized: "Chosen for the path")
        case .full: return String(localized: "The screen's own pixels, for a fast path")
        case .sharp: return String(localized: "More detail, for reading text")
        case .balanced: return String(localized: "Detail and motion in between")
        case .smooth: return String(localized: "Less data, for a slow path")
        }
    }
}

/// How the picture sits on the stage before any pinch: fitted (never above 1:1), filling, or 1:1.
enum DesktopScale: String, CaseIterable, Codable, Identifiable {
    case fit, fill, native
    var id: String { rawValue }

    var title: String {
        switch self {
        case .fit: return String(localized: "Fit screen")
        case .fill: return String(localized: "Fill screen")
        case .native: return String(localized: "Original size")
        }
    }
}

/// How a finger acts on the picture, as RustDesk's phone viewer offers it: where the finger is
/// (touch), or a cursor moved like a laptop's trackpad.
enum DesktopPointerMode: String, CaseIterable, Codable, Identifiable {
    case touch, trackpad
    var id: String { rawValue }

    var title: String {
        switch self {
        case .touch: return String(localized: "Touch")
        case .trackpad: return String(localized: "Trackpad")
        }
    }
}

struct DeskMachine: Decodable, Identifiable, Equatable {
    var name: String
    /// Set for a peer; its routes are under `/api/peers/<peer>/desktop`.
    var peer: String?
    var enabled: Bool
    var health: String
    /// How a peer is reached: `mesh-direct`, `mesh-relay` or `hub`; unknown when absent.
    var link: String?

    var id: String { name }

    init(name: String, peer: String? = nil, enabled: Bool = true, health: String = "ok", link: String? = nil) {
        self.name = name
        self.peer = peer
        self.enabled = enabled
        self.health = health
        self.link = link
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        name = try c.decode(String.self, forKey: .name)
        peer = try c.decodeIfPresent(String.self, forKey: .peer)
        enabled = (try? c.decode(Bool.self, forKey: .enabled)) ?? false
        health = (try? c.decode(String.self, forKey: .health)) ?? "ok"
        link = try? c.decode(String.self, forKey: .link)
    }

    private enum CodingKeys: String, CodingKey { case name, peer, enabled, health, link }
}

/// One audit row: a session that ran or still runs. Times are epoch milliseconds.
struct DeskRecord: Decodable, Identifiable, Equatable {
    var id: String
    var startedAt: Double
    var endedAt: Double?
    var reason: String?
    var path: String
    var mode: String

    var started: Date { Date(timeIntervalSince1970: startedAt / 1000) }
    var duration: TimeInterval? { endedAt.map { max($0 - startedAt, 0) / 1000 } }

    init(id: String, startedAt: Double, endedAt: Double? = nil, reason: String? = nil, path: String = "local", mode: String = "video") {
        self.id = id
        self.startedAt = startedAt
        self.endedAt = endedAt
        self.reason = reason
        self.path = path
        self.mode = mode
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        startedAt = (try? c.decode(Double.self, forKey: .startedAt)) ?? 0
        endedAt = try? c.decode(Double.self, forKey: .endedAt)
        reason = try? c.decode(String.self, forKey: .reason)
        path = (try? c.decode(String.self, forKey: .path)) ?? ""
        mode = (try? c.decode(String.self, forKey: .mode)) ?? ""
    }

    private enum CodingKeys: String, CodingKey { case id, startedAt, endedAt, reason, path, mode }
}

/// `GET /api/desktop`, or a peer's: fields a host that predates them leaves out are optional.
struct DeskStatus: Decodable, Equatable {
    var enabled: Bool
    var probing: Bool
    var encoder: String?
    var modes: [String]
    var missing: [String]
    var viewOnly: Bool
    var passphrase: Bool
    var platform: String?
    /// The system has a desktop host, whether or not it is enabled; absent from an older host.
    var supported: Bool?
    /// True, false, or unknown.
    var locked: Bool?
    var unlock: Bool
    /// A session shows the lock screen, and the password is typed there (Linux on X11); absent from an older host.
    var lockShown: Bool?
    var lockable: Bool?
    /// The presets the host offers; unknown names are left out.
    var qualities: [DesktopQuality]?
    /// The panel asking is on this very machine.
    var here: Bool
    var sources: [String]?
    /// macOS: the program the grants go to.
    var program: String?
    var machines: [DeskMachine]
    var recent: [DeskRecord]

    init(enabled: Bool = true, passphrase: Bool = false, platform: String? = nil, machines: [DeskMachine] = [], recent: [DeskRecord] = []) {
        self.enabled = enabled
        probing = false
        modes = ["video", "pictures"]
        missing = []
        viewOnly = false
        self.passphrase = passphrase
        self.platform = platform
        unlock = false
        here = false
        self.machines = machines
        self.recent = recent
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        enabled = (try? c.decode(Bool.self, forKey: .enabled)) ?? false
        probing = (try? c.decode(Bool.self, forKey: .probing)) ?? false
        encoder = try? c.decode(String.self, forKey: .encoder)
        modes = (try? c.decode([String].self, forKey: .modes)) ?? []
        missing = (try? c.decode([String].self, forKey: .missing)) ?? []
        viewOnly = (try? c.decode(Bool.self, forKey: .viewOnly)) ?? false
        passphrase = (try? c.decode(Bool.self, forKey: .passphrase)) ?? false
        platform = try? c.decode(String.self, forKey: .platform)
        supported = try? c.decode(Bool.self, forKey: .supported)
        locked = try? c.decode(Bool.self, forKey: .locked)
        unlock = (try? c.decode(Bool.self, forKey: .unlock)) ?? false
        lockShown = try? c.decode(Bool.self, forKey: .lockShown)
        lockable = try? c.decode(Bool.self, forKey: .lockable)
        qualities = (try? c.decode([String].self, forKey: .qualities))?.compactMap(DesktopQuality.init(rawValue:))
        here = (try? c.decode(Bool.self, forKey: .here)) ?? false
        sources = try? c.decode([String].self, forKey: .sources)
        program = try? c.decode(String.self, forKey: .program)
        machines = (try? c.decode([DeskMachine].self, forKey: .machines)) ?? []
        recent = (try? c.decode([DeskRecord].self, forKey: .recent)) ?? []
    }

    private enum CodingKeys: String, CodingKey {
        case enabled, probing, encoder, modes, missing, viewOnly, passphrase, platform, supported, locked, unlock, lockShown, lockable, qualities, here, sources, program, machines, recent
    }
}

// MARK: - A machine's card

enum DeskMachineState: Equatable {
    case ready, lockedAuto, lockedManual, checking, off, unsupported, down

    var connectable: Bool { self == .ready || self == .lockedAuto || self == .lockedManual }

    var title: String {
        switch self {
        case .ready: return String(localized: "Ready")
        case .lockedAuto: return String(localized: "Locked · unlocks when you connect")
        case .lockedManual: return String(localized: "Locked · unlock it at the machine first")
        case .checking: return String(localized: "Checking…")
        case .off: return String(localized: "Not turned on")
        case .unsupported: return String(localized: "Its system cannot be controlled yet")
        case .down: return String(localized: "Offline")
        }
    }

    enum Tone { case ok, warn, idle, bad }
    var tone: Tone {
        switch self {
        case .ready: return .ok
        case .lockedAuto, .lockedManual: return .warn
        case .down: return .bad
        default: return .idle
        }
    }
}

enum DeskOS: Equatable {
    case linux, mac, windows, unknown

    init(platform: String?) {
        switch platform {
        case "linux": self = .linux
        case "darwin": self = .mac
        case "win32": self = .windows
        default: self = .unknown
        }
    }

    var symbol: String {
        switch self {
        case .mac: return "laptopcomputer"
        case .windows: return "pc"
        case .linux: return "server.rack"
        case .unknown: return "desktopcomputer"
        }
    }
}

enum DesktopRules {
    static let enableLine = "SPACE_DESKTOP_ENABLED=1"
    static let unlockLine = "SPACE_DESKTOP_UNLOCK=1"

    /// The host's system has no desktop host: its `supported`, else (an older host) the probe's line.
    static func unsupported(_ st: DeskStatus?) -> Bool {
        if let s = st?.supported { return !s }
        return st?.missing.contains { $0.hasPrefix("no desktop host for ") } ?? false
    }

    /// What a machine's card says; `st` is that machine's own status, unknown when not fetched.
    static func state(_ m: DeskMachine, _ st: DeskStatus?) -> DeskMachineState {
        if m.health != "ok" { return .down }
        if unsupported(st) { return .unsupported }
        if !m.enabled { return st?.probing == true ? .checking : .off }
        if st?.locked == true {
            if st?.unlock == true { return .lockedAuto }
            // A lock screen the session shows stands in nobody's way.
            return st?.lockShown == true ? .ready : .lockedManual
        }
        return .ready
    }

    /// Where the machine is, from its peer name and the link the hub reports.
    static func whereText(_ m: DeskMachine) -> String? {
        guard m.peer != nil else { return String(localized: "This machine") }
        switch m.link {
        case "mesh-direct": return String(localized: "Mesh, direct")
        case "mesh-relay": return String(localized: "Mesh, relayed")
        case "hub": return String(localized: "Through the hub")
        default: return nil
        }
    }

    /// "Lock and disconnect" is offered where the host says it can lock, or an older host runs Linux.
    static func offersLock(_ st: DeskStatus?) -> Bool { st?.lockable ?? (st?.platform == "linux") }

    /// "⌘ as Ctrl" is offered on a host that is not a Mac: a phone's hardware keyboard has ⌘ keys.
    static func offersMetaAsCtrl(_ hostPlatform: String?) -> Bool { hostPlatform != "darwin" }

    /// A Mac's grants go to its status's program, else `bun`, which an older helper ran under.
    static func macProgram(_ st: DeskStatus?) -> String { st?.program.flatMap { $0.isEmpty ? nil : $0 } ?? "bun" }

    /// The kinds of source a host offers (only these two, in this order).
    static func sourceKinds(_ st: DeskStatus?) -> [String] { ["displays", "windows"].filter { st?.sources?.contains($0) == true } }

    /// The presets on offer: the host's list (with the session's own when the host did not list it), else all but `full`.
    static func qualities(_ st: DeskStatus?, current: DesktopQuality?) -> [DesktopQuality] {
        var list = st?.qualities ?? DesktopQuality.allCases.filter { $0 != .full }
        if let current, !list.contains(current) { list.append(current) }
        return DesktopQuality.allCases.filter { list.contains($0) }
    }

    /// The body of a session's request: a new session asks for the display remembered for the
    /// machine; a reconnection or a quality change keeps what the session showed. Only kinds the
    /// host offers; nothing for a host without sources.
    static func sessionBody(_ quality: DesktopQuality, status: DeskStatus?, display: Int?, keep: DesktopSourceRef?) -> [String: Any] {
        let kinds = sourceKinds(status)
        if let w = keep?.window, kinds.contains("windows") { return ["quality": quality.rawValue, "window": w] }
        if let d = keep?.display, !kinds.isEmpty { return ["quality": quality.rawValue, "display": d] }
        if let d = display, kinds.contains("displays") { return ["quality": quality.rawValue, "display": d] }
        return ["quality": quality.rawValue]
    }

    /// The windows: those on screen first, then by app; the host's own order within.
    static func sortWindows(_ ws: [DesktopSourceWindow]) -> [DesktopSourceWindow] {
        ws.enumerated().sorted { a, b in
            if a.element.onScreen != b.element.onScreen { return a.element.onScreen }
            let c = a.element.app.localizedCompare(b.element.app)
            if c != .orderedSame { return c == .orderedAscending }
            return a.offset < b.offset
        }.map(\.element)
    }

    /// A display's size as a hint: its pixels, else its points.
    static func displayHint(_ d: DesktopSourceDisplay) -> String {
        if d.pixelWidth > 0, d.pixelHeight > 0 { return "\(d.pixelWidth)×\(d.pixelHeight)" }
        if d.width > 0, d.height > 0 { return "\(d.width)×\(d.height)" }
        return ""
    }

    static func rate(_ kbps: Double) -> String {
        kbps >= 1000 ? String(format: "%.1f Mbit/s", kbps / 1000) : "\(Int(host: kbps)) kbit/s"
    }

    /// An encoder element's name as people know it: `x264enc` is x264.
    static func encoderName(_ e: String?) -> String {
        guard let e, !e.isEmpty else { return "" }
        return e.hasSuffix("enc") ? String(e.dropLast(3)) : e
    }

    /// The picture's size on the stage: `fit` inside it and never above 1:1, `fill` inside it at
    /// any size, `native` at 1:1 (points; the stage scrolls).
    static func pictureSize(stage: (w: Double, h: Double), picture: (w: Double, h: Double), scale: DesktopScale) -> (w: Double, h: Double) {
        guard picture.w > 0, picture.h > 0 else { return (0, 0) }
        if scale == .native || stage.w <= 0 || stage.h <= 0 { return picture }
        var k = min(stage.w / picture.w, stage.h / picture.h)
        if scale == .fit { k = min(k, 1) }
        return (max(1, (picture.w * k).rounded(.down)), max(1, (picture.h * k).rounded(.down)))
    }
}

// MARK: - Why a session ended

enum DeskWhy: Equatable {
    case idle, killed, shutdown, closed, lost, dropped, locked, unlockFailed, lockedByViewer, passWrong, tooLarge
    case declined, noAnswer, portal, helper, off, unknown

    var text: String {
        switch self {
        case .idle: return String(localized: "Disconnected after a long time without input.")
        case .killed: return String(localized: "The session was ended from the panel or by the operator.")
        case .shutdown: return String(localized: "ai-space on that machine stopped.")
        case .closed: return String(localized: "You disconnected.")
        case .lost: return String(localized: "ai-space restarted during the session.")
        case .dropped: return String(localized: "The connection dropped.")
        case .locked: return String(localized: "That machine's screen is locked. Unlock it there, or set SPACE_DESKTOP_UNLOCK=1 in its workspace .env to unlock it when you connect.")
        case .unlockFailed: return String(localized: "That machine's screen is locked and unlocking it failed. Unlock it there and connect again.")
        case .lockedByViewer: return String(localized: "You locked the screen and disconnected.")
        case .passWrong: return String(localized: "The passphrase was wrong.")
        case .tooLarge: return String(localized: "Even at the lowest quality the picture was too large for this path.")
        case .declined: return String(localized: "Screen sharing was declined at that machine.")
        case .noAnswer: return String(localized: "Nobody at that machine answered the screen sharing request in time.")
        case .portal: return String(localized: "The system refused screen sharing.")
        case .helper: return String(localized: "The screen program on that machine stopped.")
        case .off: return String(localized: "The remote desktop is not turned on there.")
        case .unknown: return String(localized: "The connection ended.")
        }
    }
}

enum DesktopReasons {
    /// An end reason (the host's `closed`, the socket's close reason, an audit row's `reason`) as a
    /// sentence; `detail` is the host's own words, shown after a sentence that cannot say it all.
    static func why(_ reason: String?) -> (why: DeskWhy, detail: String?) {
        let r = (reason ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if r.isEmpty { return (.unknown, nil) }
        let exact: [String: DeskWhy] = [
            "idle": .idle, "killed": .killed, "shutdown": .shutdown, "closed": .closed, "lost": .lost, "dropped": .dropped,
            "screen locked": .locked, "screen locked: unlock failed": .unlockFailed, "locked by the viewer": .lockedByViewer,
            "passphrase wrong": .passWrong, "frames too large for the path": .tooLarge,
        ]
        if let w = exact[r] { return (w, nil) }
        if r.contains("declined") { return (.declined, nil) }
        if r.contains("nobody answered") { return (.noAnswer, nil) }
        if r.contains("the portal refused") { return (.portal, r) }
        if r.hasPrefix("helper exited") || r.hasPrefix("helper:") { return (.helper, r) }
        if r.hasPrefix("desktop is not enabled") { return (.off, nil) }
        return (.unknown, r)
    }

    private static let answers: Set<String> = ["screen locked", "screen locked: unlock failed", "locked by the viewer", "idle", "killed", "shutdown", "closed", "frames too large for the path"]

    /// Whether a session that closed by itself is tried again: not when the host said why, nor for
    /// a reason that is an answer; a socket that just dropped, or a bridge that failed, is.
    static func reconnects(_ reason: String?, hostSaid: Bool) -> Bool {
        if hostSaid { return false }
        let r = (reason ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if answers.contains(r) || r.hasPrefix("passphrase") || r.hasPrefix("helper") || r.hasPrefix("desktop is not enabled") { return false }
        let w = why(r).why
        return w == .unknown || w == .dropped
    }

    /// A switch the host made by itself, in words; nil when there is nothing to say.
    static func sourceNotice(_ reason: String?) -> String? {
        let r = (reason ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if r.isEmpty || r == "resized" { return nil }
        if r == "window closed" { return String(localized: "The window closed: back to the main display") }
        if r.hasPrefix("no window ") { return String(localized: "That window is gone: showing the main display") }
        if r.hasPrefix("no display ") { return String(localized: "That display is gone: showing the main display") }
        return String(localized: "Back to the main display: \(r)")
    }
}

struct DeskRecentRow: Identifiable, Equatable {
    var machine: String
    var record: DeskRecord
    var id: String { "\(machine)\u{0}\(record.id)" }

    /// Every status's recent rows as one list, newest first, at most `limit`; a row seen twice once.
    static func merge(_ lists: [(machine: String, recent: [DeskRecord])], limit: Int = 6) -> [DeskRecentRow] {
        var seen = Set<String>()
        var rows: [DeskRecentRow] = []
        for l in lists {
            for r in l.recent {
                let row = DeskRecentRow(machine: l.machine, record: r)
                if seen.insert(row.id).inserted { rows.append(row) }
            }
        }
        return Array(rows.sorted { $0.record.startedAt > $1.record.startedAt }.prefix(limit))
    }
}

// MARK: - Routes

enum DesktopRoute {
    static let status = "/api/desktop"
    static let passphraseHeader = "x-desktop-passphrase"

    static func base(_ machine: DeskMachine) -> String {
        guard let peer = machine.peer else { return "/api/desktop" }
        return "/api/peers/\(peer.addingPercentEncoding(withAllowedCharacters: segment) ?? peer)/desktop"
    }

    static func sessions(_ machine: DeskMachine) -> String { base(machine) + "/sessions" }

    static func session(_ machine: DeskMachine, id: String) -> String {
        sessions(machine) + "/" + (id.addingPercentEncoding(withAllowedCharacters: segment) ?? id)
    }

    static func socket(_ machine: DeskMachine, ticket: String, space: URL) -> URL? {
        guard var c = URLComponents(url: space, resolvingAgainstBaseURL: true) else { return nil }
        c.scheme = c.scheme?.lowercased() == "http" ? "ws" : "wss"
        c.percentEncodedPath = base(machine) + "/ws"
        c.queryItems = [URLQueryItem(name: "ticket", value: ticket)]
        c.fragment = nil
        return c.url
    }

    private static let segment = CharacterSet(charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_.!~*'()")
}

/// What the Space answered to the request that opens a session.
enum DesktopTicket: Equatable {
    case ticket(id: String, ticket: String)
    /// The machine wants its passphrase, or the one given was wrong; the Space's own words.
    case passphrase(String)
    case signIn
    case refused(String)
    /// Nobody could say (the way to the machine is down), or there is no room now: worth another try.
    case away(String)

    static func read(status: Int, data: Data) -> DesktopTicket {
        let body = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
        let message = body?["error"] as? String
        switch status {
        case 200..<300:
            if let ticket = body?["ticket"] as? String, !ticket.isEmpty { return .ticket(id: body?["id"] as? String ?? "", ticket: ticket) }
            return .refused(message ?? "no ticket")
        case 401 where message?.hasPrefix("passphrase") == true: return .passphrase(message ?? "")
        case 300..<400, 401: return .signIn
        case 403 where message == nil: return .signIn
        case _ where SpaceCheck.isAway(status): return .away(message ?? "HTTP \(status)")
        default: return .refused(message ?? "HTTP \(status)")
        }
    }
}

// MARK: - Remembered choices

/// One machine's choices, remembered on the phone per Space and machine (the panel's `desktop-prefs`).
struct DesktopPrefs: Codable, Equatable {
    var quality: DesktopQuality = .auto
    var viewOnly = false
    var scale: DesktopScale = .fit
    var metaAsCtrl = true
    var stats = false
    var pointer: DesktopPointerMode = .touch
    /// The display last picked on that machine (its host's id).
    var display: Int?

    init() {}

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        quality = (try? c.decode(String.self, forKey: .quality)).flatMap(DesktopQuality.init(rawValue:)) ?? .auto
        viewOnly = (try? c.decode(Bool.self, forKey: .viewOnly)) ?? false
        scale = (try? c.decode(String.self, forKey: .scale)).flatMap(DesktopScale.init(rawValue:)) ?? .fit
        metaAsCtrl = (try? c.decode(Bool.self, forKey: .metaAsCtrl)) ?? true
        stats = (try? c.decode(Bool.self, forKey: .stats)) ?? false
        pointer = (try? c.decode(String.self, forKey: .pointer)).flatMap(DesktopPointerMode.init(rawValue:)) ?? .touch
        display = (try? c.decode(Int.self, forKey: .display)).flatMap { $0 >= 0 ? $0 : nil }
    }
}

/// The choices of every machine of one Space, in the app's defaults.
struct DesktopPrefsStore {
    let defaults: UserDefaults
    let key: String

    init(defaults: UserDefaults = .standard, space: String) {
        self.defaults = defaults
        key = "desktop-prefs.\(space)"
    }

    private var all: [String: DesktopPrefs] {
        guard let data = defaults.data(forKey: key) else { return [:] }
        return (try? JSONDecoder().decode([String: DesktopPrefs].self, from: data)) ?? [:]
    }

    func load(_ machine: String) -> DesktopPrefs { all[machine] ?? DesktopPrefs() }

    func save(_ machine: String, _ prefs: DesktopPrefs) {
        var all = self.all
        all[machine] = prefs
        if let data = try? JSONEncoder().encode(all) { defaults.set(data, forKey: key) }
    }

    func forget() { defaults.removeObject(forKey: key) }
}

// MARK: - What the session gets

/// What a session shows and gets, as the player's `PlayerInfo`.
struct DesktopInfo: Equatable {
    enum State: Equatable { case connecting, open, closed }

    var state = State.connecting
    var mode: DesktopMode?
    var modes: [DesktopMode] = []
    var width = 0
    var height = 0
    var encoder: String?
    var input = false
    var fps: Double?
    var kbps: Double?
    var delayMs: Double?
    var targetKbps: Double?
    /// The part of the last second the host held its encoder back, 0 to 1.
    var held: Double?
    /// The frames come straight from the machine, not through the hub.
    var direct = false
    /// Pictures drawn per second here, between the host's stats.
    var drawnFps: Double?
    var sourceWidth: Int?
    var sourceHeight: Int?
    var quality: DesktopQuality?
    /// `local` or `channel`, as the host sees the session.
    var path: String?
    var unlocked = false
    /// The first picture is on the stage.
    var drawn = false
    /// Nothing has come for a few seconds: the picture on the stage is an old one, and input goes nowhere.
    var stale = false
    var frameWidth = 0
    var frameHeight = 0
    var codec: String?
    /// Why it closed, or an error the host sent.
    var note: String?
    var source: DesktopSourceRef?
    var sources: DesktopSourcesList?
    /// The host's last switch or mode change made by itself; `n` tells one from the next.
    var notice: (kind: String, reason: String, n: Int)?
    /// The host said why it ended (a `closed` or `error`): an answer, not a dropped path.
    var answered = false
    /// The viewer closed it: not a drop.
    var left = false

    static func == (a: DesktopInfo, b: DesktopInfo) -> Bool {
        a.state == b.state && a.mode == b.mode && a.modes == b.modes && a.width == b.width && a.height == b.height
            && a.encoder == b.encoder && a.input == b.input && a.fps == b.fps && a.kbps == b.kbps && a.delayMs == b.delayMs
            && a.drawnFps == b.drawnFps && a.quality == b.quality && a.path == b.path && a.unlocked == b.unlocked
            && a.drawn == b.drawn && a.stale == b.stale && a.frameWidth == b.frameWidth && a.frameHeight == b.frameHeight && a.note == b.note
            && a.source == b.source && a.sources == b.sources && a.notice?.n == b.notice?.n && a.answered == b.answered
            && a.left == b.left && a.sourceWidth == b.sourceWidth && a.targetKbps == b.targetKbps && a.codec == b.codec
            && a.held == b.held && a.direct == b.direct
    }

    /// The stats line: the path, the mode, the frame rate, the bitrate and the delay actually got.
    var statsLine: String {
        var parts: [String] = []
        if direct { parts.append(String(localized: "direct")) } else if let path { parts.append(path == "channel" ? String(localized: "through the hub") : String(localized: "local")) }
        if let mode { parts.append(mode == .video ? "H.264" : "JPEG") }
        if let f = drawnFps ?? fps { parts.append("\(Int(host: f)) fps") }
        if let kbps { parts.append(DesktopRules.rate(kbps)) }
        if let delayMs { parts.append("\(Int(host: delayMs)) ms") }
        return parts.joined(separator: " · ")
    }

    /// The size the screen has and the size that arrives (`2880×1800 → 1920×1200`).
    var sizeLine: String? {
        let w = frameWidth > 0 ? frameWidth : width, h = frameHeight > 0 ? frameHeight : height
        guard w > 0, h > 0 else { return nil }
        if let sw = sourceWidth, let sh = sourceHeight, sw != w || sh != h { return "\(sw)×\(sh) → \(w)×\(h)" }
        return "\(w)×\(h)"
    }
}

/// A path that cannot carry even the lowest video (the host at its lowest bitrate and still held for more
/// than half the time), five stats in a row, switches to pictures once (docs/desktop.md#two-modes). A long
/// delay alone does not: video over a far path arrives late but moves, pictures arrive as late and move less.
struct DesktopSlowPath {
    static let lowestKbps = 300.0
    static let heldTooMuch = 0.5
    private var count = 0
    private(set) var switched = false

    /// Whether to switch now. Only a peer or a channel path counts: the phone is never the host.
    mutating func feed(mode: DesktopMode?, remote: Bool, held: Double?, targetKbps: Double?, picturesOffered: Bool) -> Bool {
        guard !switched, mode == .video, remote, let targetKbps else { return false }
        count = targetKbps <= Self.lowestKbps && (held ?? 0) > Self.heldTooMuch ? count + 1 : 0
        guard count >= 5, picturesOffered else { return false }
        switched = true
        return true
    }
}
