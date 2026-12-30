import Foundation
import Security

/// The link in the QR code of Settings › Connect a device (docs/remote.md#pairing):
/// `https://<name>.<relay>/pair#<code>`. The code lets one phone ask to be let in, so neither it nor the
/// link is ever written to a log: what this prints as is the Space's host alone.
struct PairingLink: Equatable, CustomStringConvertible, CustomDebugStringConvertible {
    /// The Space's address, `https://<name>.<relay>/`.
    let space: URL
    let code: String

    enum Refusal: Error, Equatable {
        /// Not a link to connect a phone: another QR code, or any other text.
        case other
        /// Such a link, but not over https.
        case insecure
        /// Its code is missing or cut off.
        case incomplete
    }

    var description: String { "pairing with \(space.host ?? "")" }
    var debugDescription: String { description }

    static func parse(_ text: String) throws -> PairingLink {
        let text = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard text.utf8.count <= 500, text.utf8.allSatisfy({ $0 < 128 }), var parts = URLComponents(string: text), let scheme = parts.scheme?.lowercased(),
              scheme == "https" || scheme == "http", parts.percentEncodedPath == "/pair",
              parts.user == nil, parts.password == nil, parts.percentEncodedQuery == nil,
              let host = parts.encodedHost?.lowercased(), isHostName(host), parts.port.map({ (1...65_535).contains($0) }) ?? true
        else { throw Refusal.other }
        guard scheme == "https" else { throw Refusal.insecure }
        guard let code = parts.percentEncodedFragment, isSecret(code) else { throw Refusal.incomplete }
        parts.scheme = scheme
        parts.encodedHost = host
        parts.fragment = nil
        parts.path = "/"
        if parts.port == 443 { parts.port = nil }
        guard let space = parts.url else { throw Refusal.other }
        return PairingLink(space: space, code: code)
    }

    /// 32 to 64 characters of base64url: what a code is, and what a claim has to be (src/space/remote/pairing.ts).
    static func isSecret(_ text: String) -> Bool {
        (32...64).contains(text.utf8.count) && text.utf8.allSatisfy { c in
            (UInt8(ascii: "a")...UInt8(ascii: "z")).contains(c) || (UInt8(ascii: "A")...UInt8(ascii: "Z")).contains(c)
                || (UInt8(ascii: "0")...UInt8(ascii: "9")).contains(c) || c == UInt8(ascii: "-") || c == UInt8(ascii: "_")
        }
    }

    /// Plain letters, digits, `-` and dots, so a name cannot look like another one's.
    private static func isHostName(_ host: String) -> Bool {
        let labels = host.split(separator: ".", omittingEmptySubsequences: false)
        return host.utf8.count <= 253 && labels.count > 1 && labels.allSatisfy { label in
            (1...63).contains(label.utf8.count) && !label.hasPrefix("-") && !label.hasSuffix("-")
                && label.utf8.allSatisfy { c in
                    (UInt8(ascii: "a")...UInt8(ascii: "z")).contains(c) || (UInt8(ascii: "0")...UInt8(ascii: "9")).contains(c) || c == UInt8(ascii: "-")
                }
        }
    }
}

/// The secret a phone makes up for one pairing. From the moment it hands the code in, only this is answered.
enum PairingClaim {
    static func make() throws -> String {
        var bytes = [UInt8](repeating: 0, count: 33)
        guard SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes) == errSecSuccess else { throw CocoaError(.featureUnsupported) }
        return Data(bytes).base64EncodedString().replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_")
    }
}

/// Where a pairing stands, as the phone shows it.
enum PairingState: Equatable {
    case connecting
    /// The code was handed in; the person looks for this number on the computer and clicks Allow.
    case allow(number: String)
    case done
    /// Allow was clicked, but the credential did not come or could not be kept.
    case notKept
    case refused
    case expired
    /// Nobody answered for a while. It goes on from where it was when asked to.
    case unreachable
    /// Something answered that is not the Space the link names: its certificate does not say so.
    case untrusted
    /// What answered does not pair phones.
    case notASpace

    /// Nothing more happens by itself.
    var isOver: Bool {
        switch self {
        case .connecting, .allow: return false
        default: return true
        }
    }
}

/// What the Space answered to `/pair/claim` or `/pair/wait` (src/space/remote/entry.ts `pair`).
enum PairingAnswer: Equatable {
    case number(String)
    case waiting
    case approved
    case refused
    case over
    /// No word on the pairing: the way to the Space, or the Space itself, is away for the moment.
    case away
    case other

    static func claim(status: Int, body: Data) -> PairingAnswer {
        if status == 410 { return .over }
        if SpaceCheck.isAway(status) { return .away }
        guard status == 200, let said = object(body), said["ok"] as? Bool == true, let number = said["number"] as? String,
              number.utf8.count == 4, number.utf8.allSatisfy({ (UInt8(ascii: "0")...UInt8(ascii: "9")).contains($0) })
        else { return .other }
        return .number(number)
    }

    static func wait(status: Int, body: Data) -> PairingAnswer {
        if SpaceCheck.isAway(status) { return .away }
        guard status == 200, let said = object(body), said["ok"] as? Bool == true else { return .other }
        switch said["state"] as? String {
        case "claimed": return .waiting
        case "approved": return .approved
        case "refused": return .refused
        case "expired": return .over
        default: return .other
        }
    }

    private static func object(_ body: Data) -> [String: Any]? {
        (try? JSONSerialization.jsonObject(with: body)) as? [String: Any]
    }
}
