import Foundation

/// The answer of a write, or why it was refused: the route's `error` (a 401 that says why is not a sign-in).
@MainActor
enum SpaceWrite {
    @discardableResult
    static func checked(_ status: Int, _ data: Data) throws -> Data {
        switch status {
        case 200..<300: return data
        default:
            let message = (try? JSONSerialization.jsonObject(with: data) as? [String: Any])?["error"] as? String
            if status == 401 || status == 403 || (300..<400).contains(status), message == nil { throw SpaceAPIError.authenticationRequired }
            throw SpaceAPIError.http(status, message ?? HTTPURLResponse.localizedString(forStatusCode: status))
        }
    }
}

/// Settings → Gateway (src/web/GatewaySettings.tsx): the built-in model gateway configured from the
/// phone. Every change goes to the Space, which writes gateway.yaml (and a typed key to the workspace
/// .env) and has the gateway read it again; the section is read again after each one. A key is held
/// only in the field it was typed into and in the one request that carries it.
final class GatewayStore: HubStore {
    enum Card: Equatable { case providers, groups, tiers, image, runtimes }

    @Published private(set) var info: GatewayInfo?
    /// What the last change said, shown on the card whose action made it.
    @Published private(set) var status: String?
    @Published private(set) var failure: String?
    @Published private(set) var card: Card = .providers
    @Published private(set) var busy = false
    /// Add provider is open (also from the Speech and Image groups' "add one that can").
    @Published var adding = false
    /// Each provider's last test, and the one being tested.
    @Published private(set) var tests: [String: [GatewayTest]] = [:]
    @Published private(set) var testing: String?
    /// The test picture, its time and the model that drew it.
    @Published private(set) var picture: (data: Data, ms: Double, served: String?)?
    @Published private(set) var pictureError: String?
    @Published private(set) var drawing = false

    private let fetch: (String) async throws -> Data
    private let send: (String, String, [String: Any]) async throws -> (status: Int, data: Data)

    init(api: SpaceAPI, fetch: ((String) async throws -> Data)? = nil,
         send: ((String, String, [String: Any]) async throws -> (status: Int, data: Data))? = nil) {
        self.fetch = fetch ?? { try await api.data($0) }
        self.send = send ?? { try await api.answer($0, $1, json: $2, timeout: GatewayTimeouts.of($1)) }
        super.init(api: api)
    }

    override func load() async throws {
        info = try Hub.decode(GatewayInfo.self, from: try await fetch("/api/model/gateway"))
    }

    @discardableResult
    func call(_ method: String, _ path: String, _ body: [String: Any] = [:]) async throws -> Data {
        let (status, data) = try await send(method, path, body)
        return try SpaceWrite.checked(status, data)
    }

    /// One change from a card: its message there, then the section read again. True when it was taken.
    @discardableResult
    func run(_ card: Card, done: String? = nil, _ work: () async throws -> String?) async -> Bool {
        guard !busy else { return false }
        busy = true
        self.card = card
        status = nil
        failure = nil
        defer { busy = false }
        do {
            let said = try await work()
            status = said ?? done
            await refresh()
            return true
        } catch {
            failure = Self.message(error)
            return false
        }
    }

    private func path(_ provider: String, _ rest: String = "") -> String { "/api/model/gateway/providers/\(SpacePath.escape(provider))\(rest)" }

    func add(_ draft: GatewayProviderDraft) async -> Bool {
        await run(.providers, done: String(localized: "Added \(draft.name); the gateway uses it now.")) {
            try await call("POST", "/api/model/gateway/providers", draft.body)
            return nil
        }
    }

    func edit(_ p: GatewayProvider, _ draft: GatewayEditDraft) async -> Bool {
        await run(.providers, done: String(localized: "Saved \(p.name).")) {
            try await call("PUT", path(p.name), draft.body(for: p))
            return nil
        }
    }

    /// The key goes in this one request and nowhere else.
    func replaceKey(_ p: GatewayProvider, key: String) async -> Bool {
        let k = key.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !k.isEmpty else { return false }
        return await run(.providers, done: String(localized: "Replaced the key of \(p.name); the next calls use it.")) {
            try await call("PUT", path(p.name, "/key"), ["key": k])
            return nil
        }
    }

    func setDisabled(_ p: GatewayProvider, _ off: Bool) async {
        await run(.providers, done: off ? String(localized: "Turned \(p.name) off; it stays in the file.") : String(localized: "Turned \(p.name) on.")) {
            try await call("PUT", path(p.name), ["disabled": off])
            return nil
        }
    }

    /// Removes a provider; `deleteKey` also deletes the key a page stored for it from .env.
    func remove(_ p: GatewayProvider, deleteKey: Bool) async -> Bool {
        await run(.providers, done: String(localized: "Removed \(p.name).")) {
            try await call("DELETE", path(p.name, "?key=\(deleteKey ? "delete" : "keep")"))
            tests[p.name] = nil
            return nil
        }
    }

    /// A vendor's OpenAI-style base, set on the provider in one tap.
    func useOffer(_ p: GatewayProvider, base: String) async {
        await run(.providers, done: String(localized: "\(p.name) now also uses \(base). Run its Test to see whether the key works there.")) {
            try await call("PUT", path(p.name), ["openai": base])
            return nil
        }
    }

    /// One minimal request per base; a failure of the request itself reads as a failed messages test.
    func test(_ p: GatewayProvider) async {
        testing = p.name
        defer { testing = nil }
        do {
            struct Body: Decodable { var results: [GatewayTest] }
            tests[p.name] = try Hub.decode(Body.self, from: try await call("POST", path(p.name, "/test"))).results
        } catch {
            tests[p.name] = [GatewayTest(base: "messages", ok: false, error: Self.message(error))]
        }
    }

    /// The vendor's model list, asked with a provider's name or with what Add provider has typed.
    func models(_ body: [String: Any]) async throws -> GatewayModelList {
        try Hub.decode(GatewayModelList.self, from: try await call("POST", "/api/model/gateway/models", body))
    }

    func saveGroups(_ groups: [String: [String]]) async {
        await run(.groups, done: String(localized: "Saved the groups; the next calls use them.")) {
            try await call("PUT", "/api/model/gateway/groups", ["groups": groups])
            return nil
        }
    }

    func saveTiers(_ draft: GatewayTierDraft) async {
        await run(.tiers, done: String(localized: "Saved the tiers; the next calls use them.")) {
            try await call("PUT", "/api/model/gateway/tiers", ["tiers": draft.body])
            return nil
        }
    }

    /// Claude Code through the gateway, written to runtimes.yaml.
    func addRuntime() async {
        await run(.runtimes) {
            struct Added: Decodable { var runtime: String; var applied: Bool? }
            let a = try Hub.decode(Added.self, from: try await call("POST", "/api/model/gateway/runtimes", ["kind": "claude-code"]))
            return a.applied == true ? String(localized: "Added runtime \(a.runtime); it answers now (\(a.runtime)/basic … \(a.runtime)/advanced).")
                : String(localized: "Added runtime \(a.runtime) to runtimes.yaml; restart ai-space to use it.")
        }
    }

    /// A picture model added to a provider that can draw.
    @discardableResult
    func addImageModel(_ p: GatewayProvider, _ model: String) async -> Bool {
        let m = model.trimmingCharacters(in: .whitespaces)
        guard !m.isEmpty, !p.models.contains(m) else { return false }
        let id = "\(p.name)/\(m)"
        return await run(.image, done: String(localized: "\(id) added as a picture model; apps can name it now.")) {
            try await call("PUT", path(p.name), ["models": p.models + [m], "kinds": [m: "image"]])
            return nil
        }
    }

    /// One small picture through the gateway, from the model picked.
    func testImage(_ model: String) async {
        drawing = true
        picture = nil
        pictureError = nil
        defer { drawing = false }
        do {
            struct Body: Decodable { var failed: Bool?; var error: String?; var image: String?; var ms: Double?; var served: String? }
            let b = try Hub.decode(Body.self, from: try await call("POST", "/api/model/gateway/image/test", ["model": model]))
            if b.failed == true || b.image == nil {
                pictureError = b.error ?? String(localized: "failed")
            } else if let data = b.image.flatMap({ Data(base64Encoded: $0) }) {
                picture = (data, b.ms ?? 0, b.served)
            }
        } catch {
            pictureError = Self.message(error)
        }
    }
}

/// The Speech group (GatewayMedia.tsx `SpeechCard`): every speech provider in one list and, for ASR and
/// TTS, an order. A changed order is previewed by the Space (`dryRun`) before it is saved; a test speaks
/// or transcribes once, which costs a little at the vendor.
final class GatewaySpeechStore: HubStore {
    @Published private(set) var info: GatewaySpeechInfo?
    @Published var draft = SpeechOrder() {
        didSet { if draft != oldValue { status = nil; failure = nil; preview() } }
    }
    /// What saving would give, asked of the Space.
    @Published private(set) var after: SpeechChains?
    @Published private(set) var status: String?
    @Published private(set) var failure: String?
    @Published private(set) var busy = false
    /// The last TTS clip (base64 as the Space sent it), what it was, and what ASR heard in it.
    @Published private(set) var clip: (audio: String, type: String, ms: Double, by: String)?
    @Published private(set) var heard: String?
    @Published private(set) var testError: String?
    @Published private(set) var testing: String?

    private let fetch: (String) async throws -> Data
    private let send: (String, String, [String: Any]) async throws -> (status: Int, data: Data)
    private let sleep: (Double) async throws -> Void
    private var previewTask: Task<Void, Never>?

    init(api: SpaceAPI, fetch: ((String) async throws -> Data)? = nil,
         send: ((String, String, [String: Any]) async throws -> (status: Int, data: Data))? = nil,
         sleep: ((Double) async throws -> Void)? = nil) {
        self.fetch = fetch ?? { try await api.data($0) }
        self.send = send ?? { try await api.answer($0, $1, json: $2, timeout: GatewayTimeouts.of($1)) }
        self.sleep = sleep ?? { try await Task.sleep(nanoseconds: UInt64($0 * 1_000_000_000)) }
        super.init(api: api)
    }

    override func load() async throws {
        let fresh = try Hub.decode(GatewaySpeechInfo.self, from: try await fetch("/api/model/gateway/speech"))
        info = fresh
        draft = fresh.order
        after = nil
    }

    var changed: Bool { info.map { draft != $0.order } ?? false }

    private func call(_ method: String, _ path: String, _ body: [String: Any]) async throws -> Data {
        let (status, data) = try await send(method, path, body)
        return try SpaceWrite.checked(status, data)
    }

    /// A quarter second after the last change, the Space says what the orders would become.
    private func preview() {
        previewTask?.cancel()
        guard changed, draft.complete else {
            after = nil
            return
        }
        let order = draft
        previewTask = Task { [weak self] in
            guard let self else { return }
            do { try await self.sleep(0.25) } catch { return }
            guard !Task.isCancelled else { return }
            do {
                struct Body: Decodable { var after: SpeechChains }
                let b = try Hub.decode(Body.self, from: try await self.call("PUT", "/api/model/gateway/speech", order.json(dryRun: true)))
                if !Task.isCancelled, self.draft == order { self.after = b.after }
            } catch {
                if !Task.isCancelled { self.failure = Self.message(error) }
            }
        }
    }

    /// Waits for the preview in flight (tests).
    func settled() async { await previewTask?.value }

    func cancel() {
        guard let info else { return }
        draft = info.order
    }

    func save() async {
        guard changed, draft.complete, !busy else { return }
        busy = true
        defer { busy = false }
        do {
            struct Body: Decodable { var applied: Bool? }
            let b = try Hub.decode(Body.self, from: try await call("PUT", "/api/model/gateway/speech", draft.json()))
            let said = b.applied == true ? String(localized: "Saved providers.yaml; speech uses it now.") : String(localized: "Saved providers.yaml; restart ai-space to use it.")
            await refresh()
            status = said
        } catch {
            failure = Self.message(error)
        }
    }

    /// TTS speaks the test line; ASR transcribes the last TTS clip.
    func test(_ role: SpeechRole, custom: String? = nil, gateway: String? = nil) async {
        guard let info, let body = info.testBody(role, custom: custom, gateway: gateway, order: draft, clip: clip?.audio) else { return }
        let by = custom ?? gateway ?? ""
        testing = "\(role.rawValue):\(by)"
        testError = nil
        defer { testing = nil }
        do {
            struct Body: Decodable { var failed: Bool?; var error: String?; var audio: String?; var contentType: String?; var text: String?; var ms: Double? }
            let b = try Hub.decode(Body.self, from: try await call("POST", "/api/model/gateway/speech/test", body))
            if role == .tts {
                heard = nil
                if b.failed == true || b.audio == nil { testError = b.error ?? String(localized: "failed") } else { clip = (b.audio!, b.contentType ?? "audio/wav", b.ms ?? 0, by) }
            } else if b.failed == true {
                testError = b.error ?? String(localized: "failed")
            } else {
                heard = String(localized: "Heard: “\(b.text ?? "")” (\(Int(b.ms ?? 0)) ms)")
            }
        } catch {
            testError = Self.message(error)
        }
    }
}

/// magpie's row (GatewaySettings.tsx `MagpieCard`): add it as a runtime with its tiers, or change a runtime's.
final class MagpieStore: HubStore {
    @Published private(set) var magpie: MagpieInfo?
    @Published private(set) var status: String?
    @Published private(set) var busy = false

    private let fetch: (String) async throws -> Data
    private let send: (String, String, [String: Any]) async throws -> (status: Int, data: Data)

    init(api: SpaceAPI, fetch: ((String) async throws -> Data)? = nil,
         send: ((String, String, [String: Any]) async throws -> (status: Int, data: Data))? = nil) {
        self.fetch = fetch ?? { try await api.data($0) }
        self.send = send ?? { try await api.answer($0, $1, json: $2, timeout: GatewayTimeouts.of($1)) }
        super.init(api: api)
    }

    override func load() async throws {
        magpie = InventoryGateways.decode(try await fetch("/api/model/inventory")).magpie
    }

    private func act(_ work: () async throws -> String) async {
        guard !busy else { return }
        busy = true
        status = nil
        saveError = nil
        defer { busy = false }
        do {
            status = try await work()
            await refresh()
        } catch {
            saveError = Self.message(error)
        }
    }

    private func tiers(_ d: GatewayTierDraft) -> [String: Any] {
        var t: [String: Any] = [:]
        for tier in GatewayRules.tiers { if let v = d.picked[tier] { t[tier] = v } }
        return t
    }

    func add(_ draft: GatewayTierDraft) async {
        await act {
            struct Added: Decodable { var runtime: String }
            let (s, d) = try await send("POST", "/api/model/runtimes", ["kind": "magpie", "models": tiers(draft)])
            let name = try Hub.decode(Added.self, from: try SpaceWrite.checked(s, d)).runtime
            return String(localized: "Added as runtime \(name). Restart ai-space to offer it.")
        }
    }

    func save(_ runtime: String, _ draft: GatewayTierDraft) async {
        await act {
            struct Saved: Decodable { var applied: Bool? }
            let (s, d) = try await send("PUT", "/api/model/runtimes/models", ["runtime": runtime, "models": tiers(draft)])
            let data = try SpaceWrite.checked(s, d)
            let applied = (try? Hub.decode(Saved.self, from: data))?.applied == true
            return applied ? String(localized: "Saved the models of \(runtime); its next calls use them.") : String(localized: "Saved the models of \(runtime) to runtimes.yaml; restart ai-space to use them.")
        }
    }
}
