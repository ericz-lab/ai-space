import Foundation

/// Where a connection stands. A reachable port alone is not `ready`: the page must answer
/// a known Space API the way ai-space does.
enum SpaceState: Equatable {
    case connecting
    case ready
    case authenticationRequired
    /// The Space's remote entry does not know this device (any more): only a new code lets it in (docs/remote.md#pairing).
    case unpaired
    case unreachable(String)
    case incompatible(String)

    var isFailure: Bool {
        switch self {
        case .unreachable, .incompatible: return true
        default: return false
        }
    }
}

/// Classifies the answer to `GET /api/panel/layout`, fetched from inside the loaded page so it
/// carries the page's own session (an access layer's cookie included).
enum SpaceCheck {
    static let path = "/api/panel/layout"

    /// How long the question waits, in milliseconds; short where a network swallows answers (WeakNetwork).
    static let patience = 15_000, shortPatience = 5_000

    /// Runs in an isolated content world of the page; page scripts cannot see or change it.
    static let script = """
    const r = await fetch(path, { credentials: "same-origin", headers: { Accept: "application/json" }, redirect: "manual", signal: AbortSignal.timeout(ms) });
    return [r.status, r.headers.get("content-type") || "", r.type === "opaqueredirect" ? "" : await r.text()];
    """

    /// No answer to what was asked, whoever wrote it: the Space, or the tunnel or hub before it, is away,
    /// starts, or is too busy (Cloudflare's 52x and 530 among them). It says nothing about the address.
    static func isAway(_ status: Int) -> Bool {
        status >= 500 || status == 408 || status == 425 || status == 429
    }

    /// The Space's own words in a refusal (`{ "ok": false, "error": "…" }`): it knows who asks and says no. An
    /// access layer's 403 is a page or nothing, and means that nobody is signed in.
    static func refusal(_ status: Int, _ body: Data) -> String? {
        guard status == 403 else { return nil }
        return (try? JSONSerialization.jsonObject(with: body) as? [String: Any])?["error"] as? String
    }

    /// The remote entry's word for a device that is not let in (src/space/remote/entry.ts `stranger`).
    static func isUnpaired(_ status: Int, _ body: Data) -> Bool {
        guard status == 401 else { return false }
        return (try? JSONSerialization.jsonObject(with: body) as? [String: Any])?["auth"] as? String == "unpaired"
    }

    /// The page the remote entry sends such a device's visits to.
    static func isPairingPage(_ url: URL, of space: URL) -> Bool {
        ConnectionRules.sameOrigin(url, space) && url.path == "/pair"
    }

    /// `unreachable` when nobody answered the question, which is no verdict on the page that asked it.
    static func classify(status: Int, contentType: String, body: String) -> SpaceState {
        // The page is the Space's own, whatever this route says to this person.
        if refusal(status, Data(body.utf8)) != nil { return .ready }
        if isUnpaired(status, Data(body.utf8)) { return .unpaired }
        // A redirect away from the API, typically to an access layer's login page.
        if status == 0 || (300..<400).contains(status) || status == 401 || status == 403 {
            return .authenticationRequired
        }
        if isAway(status) { return .unreachable("HTTP \(status)") }
        guard status == 200 else { return .incompatible("HTTP \(status)") }
        guard contentType.lowercased().contains("json"),
              let data = body.data(using: .utf8),
              let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              object["ok"] as? Bool == true,
              object["layout"] is [String: Any]
        else { return .incompatible("not an ai-space response") }
        return .ready
    }

    /// The result of the in-page script: `[status, contentType, body]`.
    static func classify(scriptResult: Any?) -> SpaceState {
        guard let parts = scriptResult as? [Any], parts.count == 3,
              let status = (parts[0] as? NSNumber)?.intValue,
              let type = parts[1] as? String, let body = parts[2] as? String
        else { return .incompatible("unexpected check result") }
        return classify(status: status, contentType: type, body: body)
    }

    /// A failed navigation, or nil when the failure is not the connection's fault
    /// (a cancelled load, or a response handed to a download).
    static func classify(error: Error) -> SpaceState? {
        let e = error as NSError
        if e.domain == NSURLErrorDomain && e.code == NSURLErrorCancelled { return nil }
        // WebKitErrorFrameLoadInterruptedByPolicyChange: the response became a download or left the app.
        if e.domain == "WebKitErrorDomain" && e.code == 102 { return nil }
        return .unreachable(e.localizedDescription)
    }

    // MARK: Identity

    /// `GET /api/space` (src/space/identity.ts): what answers on a port says it is ai-space,
    /// without a session. The first launch looks for a Space on this Mac with it (LocalSpace.swift).
    static let identityPath = "/api/space"
    static let product = "ai-space"

    /// Whether an answer to `identityPath` is ai-space's: a 200 whose JSON names the product.
    static func isSpace(status: Int, body: Data) -> Bool {
        guard status == 200,
              let object = try? JSONSerialization.jsonObject(with: body) as? [String: Any]
        else { return false }
        return object["product"] as? String == product
    }
}
