import Foundation
import Security

/// What an extension may have of a Space's sign-in: the cookies its own routes are sent, kept apart for each
/// extension, saved Space and origin. They stay in a device-only shared Keychain group; App Group files hold none.
enum ShareAccess {
    enum Purpose: String, CaseIterable {
        /// The share extension.
        case capture = "ai-space.capture-session"
        /// The Home Screen widget.
        case widgets = "ai-space.widget-session"

        fileprivate var route: String { self == .capture ? "/api/capture/image" : "/api/widgets" }
    }

    static let appGroup = "group.dev.ai-space.ios"

    /// A folder in the App Group.
    static func folder(_ name: String) throws -> URL {
        guard let url = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: appGroup) else {
            throw ShareAccessError.unavailable
        }
        return url.appendingPathComponent(name, isDirectory: true)
    }

    static func store() throws -> SharedCaptureStore { SharedCaptureStore(directory: try folder("Capture")) }

    private static func query(_ connection: Connection, _ purpose: Purpose) throws -> [String: Any] {
        guard let group = Bundle.main.object(forInfoDictionaryKey: "ShareKeychainGroup") as? String,
              !group.contains("$("), !group.isEmpty else { throw ShareAccessError.unavailable }
        return [kSecClass as String: kSecClassGenericPassword,
                kSecAttrService as String: purpose.rawValue,
                kSecAttrAccount as String: "\(connection.id.uuidString)|\(connection.url.absoluteString)",
                kSecAttrAccessGroup as String: group]
    }

    static func publish(_ cookies: [HTTPCookie], for connection: Connection) throws {
        for purpose in Purpose.allCases { try publish(cookies, for: connection, purpose) }
    }

    private static func publish(_ cookies: [HTTPCookie], for connection: Connection, _ purpose: Purpose) throws {
        let endpoint = URL(string: purpose.route, relativeTo: connection.url)!.absoluteURL
        let selected = Cookies.matching(cookies, for: endpoint)
        let properties = selected.map { cookie -> [String: Any] in
            // Use an explicit property-list shape; WebKit may include URL-valued properties.
            var values: [String: Any] = [
                HTTPCookiePropertyKey.name.rawValue: cookie.name,
                HTTPCookiePropertyKey.value.rawValue: cookie.value,
                HTTPCookiePropertyKey.domain.rawValue: cookie.domain,
                HTTPCookiePropertyKey.path.rawValue: cookie.path,
                HTTPCookiePropertyKey.version.rawValue: String(cookie.version)
            ]
            if let expires = cookie.expiresDate { values[HTTPCookiePropertyKey.expires.rawValue] = expires }
            if cookie.isHTTPOnly { values["HttpOnly"] = "TRUE" }
            // Any value at all, "FALSE" too, keeps a cookie from a Space at home that is reached without TLS.
            if cookie.isSecure { values[HTTPCookiePropertyKey.secure.rawValue] = "TRUE" }
            return values
        }
        let data = try PropertyListSerialization.data(fromPropertyList: properties, format: .binary, options: 0)
        let q = try query(connection, purpose)
        let attributes: [String: Any] = [kSecValueData as String: data,
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly]
        var status = SecItemUpdate(q as CFDictionary, attributes as CFDictionary)
        if status == errSecItemNotFound { status = SecItemAdd(q.merging(attributes) { _, new in new } as CFDictionary, nil) }
        guard status == errSecSuccess else { throw ShareAccessError.keychain(status) }
    }

    static func cookies(for connection: Connection) throws -> [HTTPCookie] { try session(for: connection, .capture) ?? [] }

    /// The cookies, none for a Space that asks for no sign-in; nil once the person signed out, or before the app
    /// has shared a session at all.
    static func session(for connection: Connection, _ purpose: Purpose) throws -> [HTTPCookie]? {
        var q = try query(connection, purpose)
        q[kSecReturnData as String] = true
        q[kSecMatchLimit as String] = kSecMatchLimitOne
        var result: CFTypeRef?
        let status = SecItemCopyMatching(q as CFDictionary, &result)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess, let data = result as? Data else { throw ShareAccessError.keychain(status) }
        guard let raw = try PropertyListSerialization.propertyList(from: data, format: nil) as? [[String: Any]] else {
            throw SpaceAPIError.invalidResponse
        }
        return raw.compactMap { HTTPCookie(properties: Dictionary(uniqueKeysWithValues: $0.map { (HTTPCookiePropertyKey($0.key), $0.value) })) }
    }

    static func clear(_ connection: Connection) throws {
        // Each goes, whatever became of the other.
        let statuses = try Purpose.allCases.map { SecItemDelete(try query(connection, $0) as CFDictionary) }
        if let failed = statuses.first(where: { $0 != errSecSuccess && $0 != errSecItemNotFound }) { throw ShareAccessError.keychain(failed) }
    }
}

enum ShareAccessError: LocalizedError {
    case unavailable, keychain(OSStatus)
    var errorDescription: String? {
        switch self {
        case .unavailable: return String(localized: "Sharing is not configured in this build.")
        case .keychain: return String(localized: "The shared sign-in could not be read or updated. Open ai-space and sign in again.")
        }
    }
}
