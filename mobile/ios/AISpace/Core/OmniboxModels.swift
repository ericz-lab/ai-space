import Foundation

/// The shared command contract (docs/shortcuts.md). Calendar inputs remain strings, never instants.
struct ShortcutAction: Decodable, Identifiable {
    struct Input: Decodable, Identifiable {
        struct Option: Decodable { var value: String; var label: String }
        var name: String
        var type: String
        var label: String
        var required: Bool?
        var `default`: JSONValue?
        var options: [Option]?
        var min: Double?
        var max: Double?
        var id: String { name }
    }
    struct Translation: Decodable {
        var title: String?
        var description: String?
        var keywords: [String]?
        var inputs: [String: String]?
        var options: [String: String]?
    }
    var id: String
    var peer: String?
    var title: String
    var description: String?
    var keywords: [String]?
    /// `space` for a built-in, else the app that provides it.
    var app: String?
    var builtin: Bool?
    var effect: String
    var available: Bool
    var reason: String?
    var idempotent: Bool?
    var inputs: [Input]
    var i18n: [String: Translation]?
    var translation: Translation? {
        let language = Lang.current
        return i18n?[language] ?? i18n?.first(where: { $0.key.split(separator: "-").first.map(String.init) == language })?.value
    }
    var displayTitle: String { translation?.title ?? title }
    var displayDescription: String? { translation?.description ?? description }
    /// The catalogue's key of an action: `<peer>:<id>` on a peer (src/space/shortcuts/resolve.ts `actionKey`).
    var key: String { peer.map { "\($0):\(id)" } ?? id }
    func label(_ input: Input) -> String { translation?.inputs?[input.name] ?? input.label }

    func initial(_ args: [String: JSONValue]) -> [String: String] {
        Dictionary(uniqueKeysWithValues: inputs.map { ($0.name, (args[$0.name] ?? $0.default)?.compact ?? "") })
    }
    func valid(_ values: [String: String]) -> Bool {
        inputs.allSatisfy { input in
            let value = (values[input.name] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            if value.isEmpty { return input.required != true }
            if input.type == "number" {
                guard let n = Double(value), n.isFinite else { return false }
                return n >= (input.min ?? -Double.greatestFiniteMagnitude) && n <= (input.max ?? Double.greatestFiniteMagnitude)
            }
            if input.type == "choice" || input.type == "task" { return input.options?.contains { $0.value == value } == true }
            return true // The server validates calendar dates, times, and periods in the supplied zone.
        }
    }
    func payload(_ values: [String: String]) -> [String: Any] {
        var result: [String: Any] = [:]
        for input in inputs {
            guard let value = values[input.name], !value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { continue }
            result[input.name] = input.type == "number" ? Double(value).map { $0 as Any } : value
        }
        return result
    }
}

struct ShortcutIntent: Decodable, Identifiable {
    var kind: String
    var key: String
    var expression: String?
    var action: ShortcutAction?
    var args: [String: JSONValue]?
    var strong: Bool?
    var ambiguous: Bool?
    var id: String { key }
}
struct ShortcutAgentIntent: Decodable, Identifiable {
    var id: String
    var title: String
    var agent: String
    var available: Bool
    var reason: String?
}
struct ShortcutResolution: Decodable {
    var intents: [ShortcutIntent]
    var agentIntents: [ShortcutAgentIntent]
    var ambiguous: Bool
}
struct ShortcutResult: Decodable {
    struct Item: Decodable {
        var title: String
        var url: String?
        var detail: String?
        var source: String?
        var date: String?
        var time: String?
        var timezone: String?
        var at: String?
        /// A receipt's id of what was created; a list item's tag.
        var id: String?
        var tag: String?
    }
    var kind: String
    var text: String?
    var value: JSONValue?
    var unit: String?
    var detail: String?
    var source: String?
    var asOf: String?
    var stale: Bool?
    var items: [Item]?
    var task: String?
    var status: String?
    var output: String?
    var error: String?
    var startedAt: String?
    var runId: Int?
}
struct ShortcutRun: Decodable, Identifiable {
    var id: Int
    var title: String
    var status: String
    var effect: String
    var result: ShortcutResult?
    var error: String?
    var createdAt: String
    /// The action's id and its peer, to find it in the catalogue.
    var action: String?
    var peer: String?
    var args: [String: JSONValue]?
    var timezone: String?
}

/// Provisional text replaces its segment; final events commit even an empty correction.
struct VoiceTranscript {
    let prefix: String
    private var segments: [Int: (text: String, final: Bool)] = [:]
    init(prefix: String) { self.prefix = prefix }
    mutating func update(id: Int, text: String, final: Bool) -> String {
        if segments[id]?.final != true { segments[id] = (text, final) }
        return ([prefix] + segments.keys.sorted().compactMap { segments[$0]?.text })
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }.joined(separator: " ")
    }
}

/// The realtime service accepts at most 100 ms (3,200 bytes) of PCM per message.
struct VoicePCMFrames {
    private var pending = Data()
    mutating func append(_ data: Data) -> [Data] {
        pending.append(data)
        var frames: [Data] = []
        while pending.count >= 3200 {
            frames.append(Data(pending.prefix(3200)))
            pending.removeFirst(3200)
        }
        return frames
    }
    mutating func finish() -> Data? {
        guard !pending.isEmpty else { return nil }
        defer { pending = Data() }
        return pending
    }
}

/// The Space's voice routes beside the live socket (Android `VoiceRoutes`, the Mac's LiveVoice):
/// whether it can transcribe at all, and a whole recording sent as a WAV clip when the live route
/// will not answer.
enum VoiceRoutes {
    static let status = "/api/voice"
    static let live = "/api/voice/realtime"
    static let transcribe = "/api/voice/transcribe"
    /// The whole of the longest recording (90 s of 16 kHz PCM16), kept for the clip.
    static let maxClip = 90 * 32000

    /// `transcribe` of `GET /api/voice`; anything unreadable is no.
    static func canTranscribe(_ body: Data) -> Bool {
        ((try? JSONSerialization.jsonObject(with: body)) as? [String: Any])?["transcribe"] as? Bool ?? false
    }

    /// `text` of a `POST /api/voice/transcribe` answer, trimmed; nil when it carries none.
    static func transcribed(_ body: Data) -> String? {
        (((try? JSONSerialization.jsonObject(with: body)) as? [String: Any])?["text"] as? String)?
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }

    /// Mono PCM16 as a WAV file, byte for byte the header Android's `VoiceRoutes.wav` writes.
    static func wav(_ pcm: Data, sampleRate: Int = 16000) -> Data {
        var out = Data(capacity: 44 + pcm.count)
        func text(_ s: String) { out.append(contentsOf: Array(s.utf8)) }
        func int32(_ v: Int) { for i in 0..<4 { out.append(UInt8((v >> (8 * i)) & 0xFF)) } }
        func int16(_ v: Int) { for i in 0..<2 { out.append(UInt8((v >> (8 * i)) & 0xFF)) } }
        text("RIFF"); int32(36 + pcm.count); text("WAVE")
        text("fmt "); int32(16); int16(1); int16(1); int32(sampleRate); int32(sampleRate * 2); int16(2); int16(16)
        text("data"); int32(pcm.count)
        out.append(pcm)
        return out
    }

    /// What ends a live link that failed: a sign-in when the access layer refused it (a clip would
    /// be refused the same way), the clip when it failed before the transcriber was ready (a
    /// refused upgrade, a 503 without a live provider, a dropped link), else a failure.
    enum LinkEnd: Equatable { case signIn, clip, fail }

    static func linkEnd(status: Int?, ready: Bool) -> LinkEnd {
        if status == 401 || status == 403 { return .signIn }
        return ready ? .fail : .clip
    }
}
