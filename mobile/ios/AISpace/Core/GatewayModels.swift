import Foundation

/// Settings → Gateway (src/web/GatewaySettings.tsx, GatewayMedia.tsx, docs/model-gateway.md#settings):
/// the shapes of `GET /api/model/gateway`, `/api/model/gateway/speech` and magpie's part of
/// `/api/model/inventory`, and the rules the panel's section applies to them, Foundation only.
/// Keys never travel back: the Space sends whether one is set, where from, and its last four characters.

/// What a gateway model is for (docs/model-gateway.md#kinds).
/// How long the phone waits for a gateway route. A test (a provider's bases, a picture, speech)
/// calls the vendor and may take the Space up to 120 s (src/space/gateway/settings-media.ts), past
/// the session's 30 s of silence; the rest answer at once.
enum GatewayTimeouts {
    static let test: TimeInterval = 150

    static func of(_ path: String) -> TimeInterval? {
        let bare = path.split(separator: "?").first.map(String.init) ?? path
        return bare.hasSuffix("/test") ? test : nil
    }
}

enum GatewayKind: String, CaseIterable, Codable, Hashable {
    case text, asr, tts, image

    /// One tap moves a model to the next kind: text → speech to text → text to speech → pictures.
    var next: GatewayKind {
        let all = GatewayKind.allCases
        return all[(all.firstIndex(of: self)! + 1) % all.count]
    }

    var label: String {
        switch self {
        case .text: return String(localized: "text")
        case .asr: return String(localized: "speech to text")
        case .tts: return String(localized: "text to speech")
        case .image: return String(localized: "pictures")
        }
    }
}

/// `true`, or why not: what a provider can serve per kind.
enum GatewayServe: Decodable, Hashable {
    case yes
    case no(String)

    var ok: Bool { self == .yes }
    var reason: String? { if case .no(let why) = self { return why } else { return nil } }

    init(from decoder: Decoder) throws {
        let c = try decoder.singleValueContainer()
        if let b = try? c.decode(Bool.self) {
            self = b ? .yes : .no("")
        } else {
            self = .no((try? c.decode(String.self)) ?? "")
        }
    }
}

/// A provider's key as the page sees it: where it is set and its last four characters, never the key.
struct GatewayKey: Decodable, Hashable {
    var state: String
    var last4: String?
    /// The key was typed in a page (`SPACE_GATEWAY_<NAME>_KEY`), so removing the provider may delete it.
    var page: Bool?
    var variable: String?
}

struct GatewayPrice: Decodable, Hashable {
    var input: Double?
    var output: Double?
    var perImage: Double?
    var perMinute: Double?
    var perMillionChars: Double?
    var source: String?
    var currency: String?
    var needsRate: Bool?
}

/// One provider of gateway.yaml.
struct GatewayProvider: Decodable, Hashable, Identifiable {
    struct Resting: Decodable, Hashable { var until: String; var kind: String }
    struct UsedBy: Decodable, Hashable {
        var groups: [String] = []
        var tiers: [String] = []
        var emptied: [String]?
    }

    var name: String
    var imageOffer: [String]?
    var preset: String?
    var label: String?
    var messages: String?
    var openai: String?
    var auth: String?
    var key: GatewayKey
    var disabled: Bool?
    var off: String?
    var resting: Resting?
    var models: [String] = []
    /// null for a model without a price.
    var prices: [String: GatewayPrice?]?
    var kinds: [String: String]?
    var serves: [String: GatewayServe]?
    var usedBy: UsedBy?

    var id: String { name }

    func kind(of model: String) -> GatewayKind { kinds?[model].flatMap(GatewayKind.init(rawValue:)) ?? .text }
    func serves(_ kind: GatewayKind) -> GatewayServe? { serves?[kind.rawValue] }
}

struct GatewayPreset: Decodable, Hashable, Identifiable {
    struct Site: Decodable, Hashable { var messages: String?; var openai: String? }
    struct Offer: Decodable, Hashable { var intl: String?; var cn: String?; var note: String; var source: String }

    var name: String
    var label: String
    var messages: String?
    var openai: String?
    var auth: String?
    var hasList: Bool?
    var defaults: [String] = []
    /// A vendor with a China and an international site, the bases of each.
    var sites: [String: Site]?
    var openaiOffer: Offer?

    var id: String { name }
}

/// A runtime through a gateway (magpie or the built-in one) and its tier pins as runtimes.yaml has them.
struct GatewayPins: Decodable, Hashable, Identifiable {
    var runtime: String
    var kind: String?
    var models: [String: String] = [:]
    /// False until ai-space restarts.
    var loaded: Bool?

    var id: String { runtime }
}

/// The built-in model gateway's section (`GET /api/model/gateway`).
struct GatewayInfo: Decodable, Hashable {
    struct Offer: Decodable, Hashable { var claude: Bool? }
    struct Watch: Decodable, Hashable {
        struct Rate: Decodable, Hashable { var usdPerCny: Double; var from: String }
        var syncedAt: String?
        var rate: Rate?
        var rateError: String?
        var needsRate: Bool?
    }
    struct Pricing: Decodable, Hashable { var file: String?; var modelWatch: Watch? }

    var file: String = ""
    var exists: Bool = false
    var unavailable: String?
    var readOnly: String?
    var text: String?
    var problem: String?
    var answers: Bool = false
    var providers: [GatewayProvider] = []
    var groups: [String: [String]] = [:]
    var tiers: [String: String] = [:]
    var models: [String] = []
    var imageModels: [String] = []
    var textModels: [String] = []
    var presets: [GatewayPreset] = []
    var pricing: Pricing?
    var runtimes: [GatewayPins] = []
    var offer: Offer?

    private enum CodingKeys: String, CodingKey {
        case file, exists, unavailable, readOnly, text, problem, answers, providers, groups, tiers, models, imageModels, textModels, presets, pricing, runtimes, offer
    }

    init() {}

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        file = (try? c.decode(String.self, forKey: .file)) ?? ""
        exists = (try? c.decode(Bool.self, forKey: .exists)) ?? false
        unavailable = try? c.decode(String.self, forKey: .unavailable)
        readOnly = try? c.decode(String.self, forKey: .readOnly)
        text = try? c.decode(String.self, forKey: .text)
        problem = try? c.decode(String.self, forKey: .problem)
        answers = (try? c.decode(Bool.self, forKey: .answers)) ?? false
        providers = (try? c.decode(Lossy<GatewayProvider>.self, forKey: .providers).elements) ?? []
        groups = (try? c.decode([String: [String]].self, forKey: .groups)) ?? [:]
        // A tier the file leaves empty may come as null.
        tiers = ((try? c.decode([String: String?].self, forKey: .tiers)) ?? [:]).compactMapValues { $0 }
        models = (try? c.decode([String].self, forKey: .models)) ?? []
        imageModels = (try? c.decode([String].self, forKey: .imageModels)) ?? []
        textModels = (try? c.decode([String].self, forKey: .textModels)) ?? []
        presets = (try? c.decode(Lossy<GatewayPreset>.self, forKey: .presets).elements) ?? []
        pricing = try? c.decode(Pricing.self, forKey: .pricing)
        runtimes = (try? c.decode(Lossy<GatewayPins>.self, forKey: .runtimes).elements) ?? []
        offer = try? c.decode(Offer.self, forKey: .offer)
    }

    /// Nothing can be changed here: the file cannot be written, or the gateway cannot exist.
    var editable: Bool { readOnly == nil && unavailable == nil }
    func preset(_ name: String?) -> GatewayPreset? { name.flatMap { n in presets.first { $0.name == n } } }
    /// Group names, sorted (JSON objects carry no order a phone can keep).
    var groupNames: [String] { groups.keys.sorted() }
}

/// One base's answer to a provider's test.
struct GatewayTest: Decodable, Hashable, Identifiable {
    var base: String
    var ok: Bool
    var ms: Double = 0
    var status: Int?
    var error: String?
    var detail: String?

    var id: String { base }

    private enum CodingKeys: String, CodingKey { case base, ok, ms, status, error, detail }

    init(base: String, ok: Bool, ms: Double = 0, error: String? = nil, detail: String? = nil) {
        self.base = base
        self.ok = ok
        self.ms = ms
        self.error = error
        self.detail = detail
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        base = try c.decode(String.self, forKey: .base)
        ok = (try? c.decode(Bool.self, forKey: .ok)) ?? false
        ms = (try? c.decode(Double.self, forKey: .ms)) ?? 0
        status = try? c.decode(Int.self, forKey: .status)
        error = try? c.decode(String.self, forKey: .error)
        detail = try? c.decode(String.self, forKey: .detail)
    }
}

/// A vendor's model list (`POST /api/model/gateway/models`): its own list, or its documented ids.
struct GatewayModelList: Decodable, Hashable {
    var source: String
    var models: [String] = []
    var defaults: [String]?
    var kinds: [String: String]?
    var error: String?
}

// MARK: Rules

enum GatewayRules {
    static let namePattern = try! NSRegularExpression(pattern: "^[a-z][a-z0-9-]{0,31}$")
    static let modelPattern = try! NSRegularExpression(pattern: "^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,199}$")
    static let tiers = ["basic", "junior", "intermediate", "advanced"]

    static func matches(_ re: NSRegularExpression, _ s: String) -> Bool {
        re.firstMatch(in: s, range: NSRange(s.startIndex..., in: s)) != nil
    }

    static func tierLabel(_ tier: String) -> String {
        switch tier {
        case "basic": return String(localized: "Basic")
        case "junior": return String(localized: "Junior")
        case "intermediate": return String(localized: "Intermediate")
        case "advanced": return String(localized: "Advanced")
        default: return tier
        }
    }

    /// The provider's state line: turned off, off for a reason, resting until a time, or on.
    static func state(_ p: GatewayProvider, until: (String) -> String) -> String {
        if p.disabled == true { return String(localized: "Turned off") }
        if let off = p.off { return String(localized: "Off: \(off)") }
        if let r = p.resting { return String(localized: "Resting (\(restKind(r.kind))), back \(until(r.until))") }
        return String(localized: "On")
    }

    enum Tone { case ok, paused, neutral }
    static func tone(_ p: GatewayProvider) -> Tone { p.off != nil || p.disabled == true ? .paused : p.resting != nil ? .neutral : .ok }

    static func restKind(_ kind: String) -> String {
        switch kind {
        case "credit": return String(localized: "out of credit")
        case "quota": return String(localized: "quota used up")
        case "rate": return String(localized: "rate limited")
        case "transport": return String(localized: "did not answer")
        default: return kind
        }
    }

    static func bases(_ p: GatewayProvider) -> String {
        [p.messages.map { "messages \($0)" }, p.openai.map { "openai \($0)" }].compactMap { $0 }.joined(separator: " · ")
    }

    static func keyText(_ p: GatewayProvider) -> String {
        let last4 = p.key.last4.map { "…\($0)" } ?? ""
        switch p.key.state {
        case "environment": return String(localized: "Key set by the environment (\(p.key.variable ?? "")) \(last4); change it there")
        case "workspace": return String(localized: "Key set \(last4)")
        default:
            if let v = p.key.variable { return String(localized: "No key: \(v) is empty") }
            return String(localized: "No key (sent without one)")
        }
    }

    /// The first six models, with their kind where it is not text.
    static func modelsLine(_ p: GatewayProvider) -> String {
        guard !p.models.isEmpty else { return String(localized: "No model listed yet: edit it to pick some (any id still goes through).") }
        let shown = p.models.prefix(6).map { m -> String in
            let k = p.kind(of: m)
            return k == .text ? m : "\(m) (\(k.label))"
        }
        let list = shown.joined(separator: ", ") + (p.models.count > 6 ? ", …" : "")
        return String(localized: "\(p.models.count) models: \(list)")
    }

    static func money(_ n: Double, cny: Bool) -> String {
        let sign = cny ? "¥" : "$"
        if n > 0 && n < 0.01 { return sign + String(format: "%.2g", n) }
        var s = String(format: "%.4f", n)
        while s.contains(".") && (s.hasSuffix("0") || s.hasSuffix(".")) { s.removeLast() }
        return sign + s
    }

    static func figures(_ v: GatewayPrice, cny: Bool) -> String {
        var parts: [String] = []
        if let i = v.input, let o = v.output { parts.append("\(money(i, cny: cny)) / \(money(o, cny: cny))") }
        if let x = v.perImage { parts.append(String(localized: "\(money(x, cny: cny)) per picture")) }
        if let x = v.perMinute { parts.append(String(localized: "\(money(x, cny: cny)) per minute")) }
        if let x = v.perMillionChars { parts.append(String(localized: "\(money(x, cny: cny)) per million characters")) }
        return parts.joined(separator: ", ")
    }

    /// Each priced model's figures, then the models without a price, then the unit.
    static func priceLines(_ p: GatewayProvider) -> [String] {
        guard let prices = p.prices, !p.models.isEmpty else { return [] }
        var lines: [String] = []
        var unpriced: [String] = []
        for m in p.models {
            if let entry = prices[m], let v = entry {
                lines.append(v.needsRate == true ? "\(m) " + String(localized: "\(figures(v, cny: true)) (CNY, uncosted until a rate is set)") : "\(m) \(figures(v, cny: false))")
            } else {
                unpriced.append(m)
            }
        }
        if !unpriced.isEmpty { lines.append(String(localized: "No price: \(unpriced.joined(separator: ", ")) (their calls go uncosted; set one in gateway-prices.yaml)")) }
        lines.append(String(localized: "input / output, USD per million tokens"))
        return lines
    }

    /// The site a base belongs to, when it is one of the vendor's two.
    static func siteOf(_ sites: [String: GatewayPreset.Site]?, _ messages: String?) -> String? {
        guard let sites, let messages, !messages.isEmpty else { return nil }
        var m = messages
        while m.hasSuffix("/") { m.removeLast() }
        return ["intl", "cn"].first { sites[$0]?.messages == m }
    }

    /// A free provider name: the preset's, else with -2, -3, … after it.
    static func freeName(_ base: String, taken: [String]) -> String {
        var n = base
        var i = 2
        while taken.contains(n) {
            n = "\(base)-\(i)"
            i += 1
        }
        return n
    }

    static func validName(_ name: String, taken: [String]) -> Bool { matches(namePattern, name) && !taken.contains(name) }

    /// Model ids typed by hand, separated by spaces or commas; anything that is not an id is dropped.
    static func typedModels(_ text: String) -> [String] {
        text.components(separatedBy: CharacterSet(charactersIn: ", \n\t")).map { $0.trimmingCharacters(in: .whitespaces) }
            .filter { !$0.isEmpty && matches(modelPattern, $0) }
    }

    /// Kinds to send: those of the chosen models only.
    static func kindsOf(_ models: [String], _ kinds: [String: GatewayKind]) -> [String: String] {
        var out: [String: String] = [:]
        for m in models { if let k = kinds[m] { out[m] = k.rawValue } }
        return out
    }

    /// A vendor's OpenAI-style base the preset leaves out: the one for its site, and whether it is on the other site.
    static func offerBase(_ offer: GatewayPreset.Offer, site: String?, current: String) -> (base: String, elsewhere: Bool)? {
        let forSite = site == "intl" ? offer.intl : site == "cn" ? offer.cn : nil
        guard let base = forSite ?? offer.cn ?? offer.intl, current.trimmingCharacters(in: .whitespaces) != base else { return nil }
        return (base, site != nil && forSite == nil)
    }

    /// The offer's note in this app's words for the presets the panel translates, else as sent.
    static func offerNote(_ preset: String, _ note: String) -> String {
        switch preset {
        case "zhipu": return String(localized: "speech, transcription and pictures (a GLM Coding Plan key works only on the coding endpoints)")
        case "zai": return String(localized: "transcription and pictures (a GLM Coding Plan key works only on the coding endpoints)")
        case "minimax": return String(localized: "pictures (its speech has its own shape and is not forwarded)")
        case "ark": return String(localized: "pictures (Seedream)")
        case "ark-plan": return String(localized: "pictures (Seedream), with the Agent Plan key")
        default: return note
        }
    }
}

/// What Add provider sends: a preset (just the key) or a custom base, and the models with their kinds.
struct GatewayProviderDraft: Equatable {
    /// "" for a custom base.
    var preset: String
    var name: String
    var key = ""
    var messages = ""
    var openai = ""
    var auth = "bearer"
    var models: [String]
    var kinds: [String: GatewayKind] = [:]

    init(presets: [GatewayPreset], taken: [String], pick: String? = nil) {
        let p = pick.map { n in presets.first { $0.name == n } } ?? presets.first
        preset = p?.name ?? ""
        name = GatewayRules.freeName(p?.name ?? "", taken: taken)
        models = p?.defaults ?? []
    }

    /// Another vendor: its name and documented models, the bases cleared.
    mutating func pick(_ next: String, presets: [GatewayPreset], taken: [String]) {
        let q = presets.first { $0.name == next }
        preset = q?.name ?? ""
        name = GatewayRules.freeName(q?.name ?? "", taken: taken)
        models = q?.defaults ?? []
        kinds = [:]
        messages = ""
        openai = ""
    }

    var isCustom: Bool { preset.isEmpty }

    func ready(taken: [String]) -> Bool {
        guard GatewayRules.validName(name, taken: taken) else { return false }
        let has = { (s: String) in !s.trimmingCharacters(in: .whitespaces).isEmpty }
        return isCustom ? has(messages) || has(openai) : has(key)
    }

    /// The preset or the auth header, the bases and key as typed; what the vendor's list is asked with too.
    var connection: [String: Any] {
        var body: [String: Any] = isCustom ? ["auth": auth] : ["preset": preset]
        let t = { (s: String) in s.trimmingCharacters(in: .whitespacesAndNewlines) }
        if !t(messages).isEmpty { body["messages"] = t(messages) }
        if !t(openai).isEmpty { body["openai"] = t(openai) }
        if !t(key).isEmpty { body["key"] = t(key) }
        return body
    }

    var body: [String: Any] {
        var b = connection
        b["name"] = name
        b["models"] = models
        b["kinds"] = GatewayRules.kindsOf(models, kinds)
        return b
    }

    /// The Site switch: the preset's own site needs no override; the other one is written as the base.
    mutating func pickSite(_ site: String, preset p: GatewayPreset) {
        let b = p.sites?[site]?.messages ?? ""
        messages = b == p.messages ? "" : b
    }
}

/// Editing a provider: its models and kinds, and its bases (only the changed ones are sent).
struct GatewayEditDraft: Equatable {
    var models: [String]
    var kinds: [String: GatewayKind]
    var messages: String
    var openai: String

    init(_ p: GatewayProvider) {
        models = p.models
        var k: [String: GatewayKind] = [:]
        for (m, v) in p.kinds ?? [:] { if let kind = GatewayKind(rawValue: v) { k[m] = kind } }
        kinds = k
        messages = p.messages ?? ""
        openai = p.openai ?? ""
    }

    func body(for p: GatewayProvider) -> [String: Any] {
        var body: [String: Any] = ["models": models, "kinds": GatewayRules.kindsOf(models, kinds)]
        let m = messages.trimmingCharacters(in: .whitespacesAndNewlines), o = openai.trimmingCharacters(in: .whitespacesAndNewlines)
        if m != (p.messages ?? "") { body["messages"] = m }
        if o != (p.openai ?? "") { body["openai"] = o }
        return body
    }
}

/// The models a provider offers: the vendor's list or documented ids, each ticked or not, and ids typed.
struct GatewayModelChoice: Equatable {
    var selected: [String]
    var kinds: [String: GatewayKind]
    var list: GatewayModelList?

    /// Every id to show: the list's, then the ticked ones it does not have.
    var all: [String] {
        var seen = Set<String>()
        return ((list?.models ?? []) + selected).filter { seen.insert($0).inserted }
    }

    mutating func toggle(_ m: String) {
        if let i = selected.firstIndex(of: m) { selected.remove(at: i) } else { selected.append(m) }
    }

    mutating func addTyped(_ text: String) {
        for id in GatewayRules.typedModels(text) where !selected.contains(id) { selected.append(id) }
    }

    /// A fresh list: what it says each model is for, unless the owner already set it.
    mutating func take(_ l: GatewayModelList) {
        list = l
        for (m, v) in l.kinds ?? [:] where kinds[m] == nil {
            if let k = GatewayKind(rawValue: v) { kinds[m] = k }
        }
    }

    func kind(_ m: String) -> GatewayKind { kinds[m] ?? .text }
    mutating func cycleKind(_ m: String) { kinds[m] = kind(m).next }

    /// The line under the list: from the vendor, or its documented ids and why.
    var note: String? {
        guard let list else { return nil }
        if list.source == "vendor" { return String(localized: "\(list.models.count) models from the vendor. Tick the ones to offer.") }
        if let e = list.error { return String(localized: "Could not read the vendor's list (\(e)); its documented models are shown. Type others below.") }
        return String(localized: "This vendor has no model list to read: its documented models are shown. Type others below.")
    }
}

/// Groups: a name and its members in order (tried in that order).
struct GatewayGroupsDraft: Equatable {
    var groups: [String: [String]]
    /// Names in the order they show: the saved ones sorted, then new ones as added.
    var order: [String]

    init(_ groups: [String: [String]]) {
        self.groups = groups
        order = groups.keys.sorted()
    }

    func changed(from saved: [String: [String]]) -> Bool { groups != saved }
    var hasEmpty: Bool { groups.values.contains { $0.isEmpty } }
    static func inUse(_ name: String, tiers: [String: String]) -> Bool { tiers.values.contains(name) }
    func canAdd(_ name: String) -> Bool { GatewayRules.matches(GatewayRules.namePattern, name) && groups[name] == nil }

    mutating func add(_ name: String) {
        guard canAdd(name) else { return }
        groups[name] = []
        order.append(name)
    }

    mutating func drop(_ name: String) {
        groups[name] = nil
        order.removeAll { $0 == name }
    }

    mutating func move(_ name: String, _ i: Int, by: Int) {
        guard var m = groups[name], m.indices.contains(i), m.indices.contains(i + by) else { return }
        let x = m.remove(at: i)
        m.insert(x, at: i + by)
        groups[name] = m
    }

    mutating func removeMember(_ name: String, _ member: String) { groups[name]?.removeAll { $0 == member } }

    mutating func addMember(_ name: String, _ member: String) {
        guard groups[name]?.contains(member) == false else { return }
        groups[name]?.append(member)
    }
}

/// One picker per tier over a gateway's list: groups first, then models; a value it no longer lists is kept and warned.
struct GatewayTierDraft: Equatable {
    var picked: [String: String]
    /// Tiers whose value is typed by hand.
    var typing: Set<String> = []

    init(_ start: [String: String]) { picked = start.filter { GatewayRules.tiers.contains($0.key) } }

    func value(_ tier: String) -> String { picked[tier] ?? "" }
    mutating func set(_ tier: String, _ v: String) {
        let t = v.trimmingCharacters(in: .whitespaces)
        picked[tier] = t.isEmpty ? nil : t
    }

    func changed(from start: [String: String]) -> Bool { GatewayRules.tiers.contains { value($0) != (start[$0] ?? "") } }
    var none: Bool { GatewayRules.tiers.allSatisfy { value($0).isEmpty } }
    /// A saved value the gateway no longer lists, while it answers.
    static func stale(_ value: String, offered: [String], running: Bool) -> Bool { !value.isEmpty && running && !offered.contains(value) }

    /// The four text tiers only: there is no picture tier (an old one stays in the file, ignored).
    var body: [String: Any] {
        var t: [String: Any] = [:]
        for tier in GatewayRules.tiers { t[tier] = picked[tier] ?? NSNull() }
        return t
    }
}

// MARK: Speech and pictures

/// One place in an ASR or TTS order: a provider of the speech configuration, or a gateway provider with its model.
enum SpeechChainItem: Hashable, Decodable {
    case provider(String)
    case gateway(name: String, model: String, voice: String?)

    private enum CodingKeys: String, CodingKey { case provider, gateway, model, voice }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        if let g = try? c.decode(String.self, forKey: .gateway) {
            self = .gateway(name: g, model: (try? c.decode(String.self, forKey: .model)) ?? "", voice: try? c.decode(String.self, forKey: .voice))
        } else {
            self = .provider(try c.decode(String.self, forKey: .provider))
        }
    }

    var key: String {
        switch self {
        case .provider(let n): return "p:\(n)"
        case .gateway(let n, _, _): return "g:\(n)"
        }
    }

    var name: String {
        switch self {
        case .provider(let n): return n
        case .gateway(let n, _, _): return n
        }
    }

    var json: [String: Any] {
        switch self {
        case .provider(let n): return ["provider": n]
        case .gateway(let n, let m, let v):
            var o: [String: Any] = ["gateway": n, "model": m]
            if let v, !v.isEmpty { o["voice"] = v }
            return o
        }
    }
}

enum SpeechRole: String, CaseIterable, Hashable { case asr, tts }

struct SpeechOrder: Hashable, Decodable {
    var asr: [SpeechChainItem] = []
    var tts: [SpeechChainItem] = []

    subscript(role: SpeechRole) -> [SpeechChainItem] {
        get { role == .asr ? asr : tts }
        set { if role == .asr { asr = newValue } else { tts = newValue } }
    }

    /// Every gateway item names its model.
    var complete: Bool {
        (asr + tts).allSatisfy { if case .gateway(_, let m, _) = $0 { return !m.isEmpty } else { return true } }
    }

    func json(dryRun: Bool = false) -> [String: Any] {
        var o: [String: Any] = ["asr": asr.map(\.json), "tts": tts.map(\.json)]
        if dryRun { o["dryRun"] = true }
        return o
    }

    mutating func move(_ role: SpeechRole, _ i: Int, by: Int) {
        var list = self[role]
        guard list.indices.contains(i), list.indices.contains(i + by) else { return }
        let x = list.remove(at: i)
        list.insert(x, at: i + by)
        self[role] = list
    }

    mutating func remove(_ role: SpeechRole, at i: Int) {
        guard self[role].indices.contains(i) else { return }
        self[role].remove(at: i)
    }

    /// A gateway item's model (its voice reset to the model's first for TTS) or voice.
    mutating func patch(_ role: SpeechRole, _ i: Int, model: String? = nil, voice: String? = nil, voices: [String: [String]] = [:]) {
        guard self[role].indices.contains(i), case .gateway(let n, let m, let v) = self[role][i] else { return }
        if let model {
            self[role][i] = .gateway(name: n, model: model, voice: role == .tts ? (voices[model]?.first ?? "") : v)
        } else if let voice {
            self[role][i] = .gateway(name: n, model: m, voice: voice)
        }
    }
}

/// A gateway provider as the Speech and Image groups offer it.
struct GatewayMediaProvider: Decodable, Hashable, Identifiable {
    var name: String
    var label: String?
    var off: String?
    var serves: [String: GatewayServe] = [:]
    var asrModels: [String] = []
    var ttsModels: [String] = []
    var imageModels: [String]?
    var voices: [String: [String]] = [:]
    var voicesOpen: Bool?

    var id: String { name }
    func can(_ role: SpeechRole) -> Bool { serves[role.rawValue] == .yes && off == nil }
    func models(_ role: SpeechRole) -> [String] { role == .asr ? asrModels : ttsModels }

    /// As an order item: its first model of the kind, and for TTS its first documented voice.
    func item(_ role: SpeechRole) -> SpeechChainItem {
        let model = models(role).first ?? ""
        return .gateway(name: name, model: model, voice: role == .tts ? voices[model]?.first : nil)
    }
}

/// A speech provider that is not the gateway's: written in providers.yaml, or the built-in one when it is here.
struct SpeechCustomProvider: Decodable, Hashable, Identifiable {
    struct Serves: Decodable, Hashable { var asr: Bool = false; var tts: Bool = false; var live: Bool? }
    var name: String
    var kind: String?
    var serves: Serves
    var machine: String?
    var located: Bool?
    var off: String?
    var testable: Bool?

    var id: String { name }
    func can(_ role: SpeechRole) -> Bool { role == .asr ? serves.asr : serves.tts }

    /// Where it is, in the page's words.
    var whereText: String? {
        if located == false { return String(localized: "Not found on this machine or its peers") }
        guard let machine else { return nil }
        return machine.isEmpty ? String(localized: "On this machine") : String(localized: "On \(machine)")
    }
}

struct GatewaySpeechInfo: Decodable, Hashable {
    var file: String = ""
    var exists: Bool?
    var readOnly: String?
    var problem: String?
    var custom: [SpeechCustomProvider] = []
    var order = SpeechOrder()
    var live: [String]?
    var providers: [GatewayMediaProvider] = []

    private enum CodingKeys: String, CodingKey { case file, exists, readOnly, problem, custom, order, live, providers }

    init() {}

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        file = (try? c.decode(String.self, forKey: .file)) ?? ""
        exists = try? c.decode(Bool.self, forKey: .exists)
        readOnly = try? c.decode(String.self, forKey: .readOnly)
        problem = try? c.decode(String.self, forKey: .problem)
        custom = (try? c.decode(Lossy<SpeechCustomProvider>.self, forKey: .custom).elements) ?? []
        order = (try? c.decode(SpeechOrder.self, forKey: .order)) ?? SpeechOrder()
        live = try? c.decode([String].self, forKey: .live)
        providers = (try? c.decode(Lossy<GatewayMediaProvider>.self, forKey: .providers).elements) ?? []
    }

    /// The gateway's providers that can take part in speech at all.
    var speechProviders: [GatewayMediaProvider] { providers.filter { $0.can(.asr) || $0.can(.tts) } }
    var nothing: Bool { custom.isEmpty && speechProviders.isEmpty }
    func gateway(_ name: String) -> GatewayMediaProvider? { providers.first { $0.name == name } }

    /// What can join an order: custom providers that can take the role, then gateway providers that can.
    func addable(_ role: SpeechRole, to order: SpeechOrder) -> [(key: String, label: String, item: SpeechChainItem)] {
        let taken = Set(order[role].map(\.key))
        let custom = self.custom.filter { $0.can(role) && !taken.contains("p:\($0.name)") }
            .map { (key: "p:\($0.name)", label: "\($0.name) · " + String(localized: "custom"), item: SpeechChainItem.provider($0.name)) }
        let gw = providers.filter { $0.can(role) && !taken.contains("g:\($0.name)") }
            .map { (key: "g:\($0.name)", label: "\($0.name) · \($0.label ?? $0.name) · " + String(localized: "via the gateway"), item: $0.item(role)) }
        return custom + gw
    }

    /// A test's body: a custom provider by name, or a gateway provider with the model and voice its order item has.
    func testBody(_ role: SpeechRole, custom name: String?, gateway gname: String?, order: SpeechOrder, clip: String?) -> [String: Any]? {
        var body: [String: Any] = ["role": role.rawValue]
        if let name {
            body["speech"] = name
        } else if let gname, let p = gateway(gname) {
            var model = p.models(role).first
            var voice: String?
            for item in order[role] {
                if case .gateway(let n, let m, let v) = item, n == gname {
                    model = m
                    voice = v
                }
            }
            if role == .tts, voice == nil || voice?.isEmpty == true { voice = p.voices[model ?? ""]?.first }
            body["provider"] = p.name
            if let model { body["model"] = model }
            if role == .tts, let voice, !voice.isEmpty { body["voice"] = voice }
        } else {
            return nil
        }
        if role == .asr {
            guard let clip else { return nil }
            body["audio"] = clip
        }
        return body
    }
}

/// What saving the speech orders would give (`dryRun`), as chains of provider names.
struct SpeechChains: Decodable, Hashable {
    var asr: [String] = []
    var tts: [String] = []
}

// MARK: magpie (docs/model-gateway.md#magpie)

/// magpie on this machine, from `GET /api/model/inventory`.
struct MagpieInfo: Decodable, Hashable {
    var bin: String?
    var url: String = ""
    var running: Bool = false
    var version: String?
    var models: [String] = []
    var groups: [String] = []
    var error: String?
    var runtimes: [String] = []
    var pins: [GatewayPins] = []
    var suggested: [String: String] = [:]
    var adds: String?

    private enum CodingKeys: String, CodingKey { case bin, url, running, version, models, groups, error, runtimes, pins, suggested, adds }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        bin = try? c.decode(String.self, forKey: .bin)
        url = (try? c.decode(String.self, forKey: .url)) ?? ""
        running = (try? c.decode(Bool.self, forKey: .running)) ?? false
        version = try? c.decode(String.self, forKey: .version)
        models = (try? c.decode([String].self, forKey: .models)) ?? []
        groups = (try? c.decode([String].self, forKey: .groups)) ?? []
        error = try? c.decode(String.self, forKey: .error)
        runtimes = (try? c.decode([String].self, forKey: .runtimes)) ?? []
        pins = (try? c.decode(Lossy<GatewayPins>.self, forKey: .pins).elements) ?? []
        suggested = ((try? c.decode([String: String?].self, forKey: .suggested)) ?? [:]).compactMapValues { $0 }
        adds = try? c.decode(String.self, forKey: .adds)
    }

    enum State: Equatable { case used, absent, down, noModels, up }

    var state: State {
        if !pins.isEmpty { return .used }
        if !running && bin == nil { return .absent }
        if !running { return .down }
        return models.isEmpty ? .noModels : .up
    }

    /// The line the row starts with.
    var line: String {
        switch state {
        case .used: return running ? String(localized: "Answers at \(url); used by runtime \(runtimes.joined(separator: ", ")).") : String(localized: "Its gateway does not answer at \(url). The saved models are shown; start magpie to change them.")
        case .absent: return String(localized: "Not on this machine. magpie is one gateway for GLM, Kimi, MiniMax and other providers; install it, add a provider there, then check again.")
        case .down: return String(localized: "Installed, but its gateway does not answer at \(url). Start magpie, then check again.")
        case .noModels: return String(localized: "Answers at \(url), with no model yet: add a provider in magpie.")
        case .up: return String(localized: "Answers at \(url) with \(models.count) models. Pick a model or routing group for each tier:")
        }
    }
}

/// `GET /api/model/inventory` beyond the machines: magpie and the runtimes through the built-in gateway.
struct InventoryGateways: Decodable, Hashable {
    var magpie: MagpieInfo?
    var gatewayRuntimes: [String]?

    /// The runtimes that take their tiers from a model gateway (MachineClis.tsx `GatewayLink`).
    var through: [String] { (gatewayRuntimes ?? []) + (magpie?.runtimes ?? []) }

    static func decode(_ data: Data) -> InventoryGateways {
        (try? JSONDecoder().decode(InventoryGateways.self, from: data)) ?? InventoryGateways()
    }
}
