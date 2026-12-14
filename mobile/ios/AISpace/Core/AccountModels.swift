import Foundation

/// Settings › Account for a Space with its own sign-in (src/web/Auth.tsx `AccountSettings`,
/// src/space/auth/api.ts): shown only when `GET /api/auth/session` says built-in and signed in.

struct AuthState: Decodable, Equatable {
    var mode: String
    var signedIn: Bool?
    var initialized: Bool?

    /// The account rows apply: the Space signs people in itself, and this session is signed in.
    var offersAccount: Bool { mode == "builtin" && signedIn == true }
}

/// One live sign-in session; `current` is this phone's.
struct AuthSession: Decodable, Hashable, Identifiable {
    var id: Int
    var createdAt: String?
    var lastSeenAt: String?
    var userAgent: String?
    var current: Bool?

    var client: String {
        let ua = (userAgent ?? "").trimmingCharacters(in: .whitespaces)
        return ua.isEmpty ? String(localized: "Unknown client") : ua
    }

    /// "this session", or when it was last seen.
    func note(format: (Date) -> String = { $0.formatted(date: .abbreviated, time: .shortened) }) -> String {
        if current == true { return String(localized: "this session") }
        let at = lastSeenAt.flatMap(ISO8601.parse).map(format) ?? (lastSeenAt ?? "")
        return String(localized: "last seen \(at)")
    }
}

enum PasswordRules {
    static let minimum = 8
    /// Save is offered once the current password is typed and the new one is long enough.
    static func ready(current: String, next: String) -> Bool { !current.isEmpty && next.count >= minimum }
}
