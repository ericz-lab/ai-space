import Foundation

/// What a paired device holds: the cookie of the Space's remote entry (docs/remote.md#pairing). It lives in the
/// Space's WebKit store and nowhere else, where the shell, the app's own requests and the app pages all have it.
enum DeviceCredential {
    static let name = "__Host-space_device"

    /// The credential in an answer, when it is one: for this host alone, over https alone, and out of a script's reach.
    static func find(in response: HTTPURLResponse, of space: URL) -> HTTPCookie? {
        guard let url = response.url, ConnectionRules.sameOrigin(url, space), let header = response.value(forHTTPHeaderField: "Set-Cookie") else { return nil }
        return HTTPCookie.cookies(withResponseHeaderFields: ["Set-Cookie": header], for: url).first {
            $0.name == name && !$0.value.isEmpty && $0.isSecure && $0.isHTTPOnly && $0.path == "/" && $0.domain.lowercased() == space.host?.lowercased()
        }
    }
}
