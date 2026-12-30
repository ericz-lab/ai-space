import Foundation

/// `aispace://` links, for Shortcuts and other apps. A link may fill in a message but never
/// sends it: any web page can open such a link, so sending always waits for the operator.
enum DeepLink: Equatable {
    case chat(agent: String?, text: String?)
    case open(app: String)
    case inbox
    case show
    /// The app's own parts: the saved Spaces with what else the phone keeps, its terminal, its remote desktop.
    case spaces
    case terminal
    case desktop

    static let scheme = "aispace"

    /// A link's text added to what the field already holds, after a blank line, as the desktop
    /// clients' Quick Chat and the panel do (src/web/panel-link.ts `withDraft`): a draft is never lost.
    static func draft(_ current: String, adding text: String) -> String {
        current.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? text : "\(current)\n\n\(text)"
    }

    init?(_ url: URL) {
        guard url.scheme?.lowercased() == Self.scheme else { return nil }
        let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
        let q = { (name: String) in items.first { $0.name == name }?.value.flatMap { $0.isEmpty ? nil : $0 } }
        switch url.host?.lowercased() ?? "" {
        case "chat": self = .chat(agent: q("agent"), text: q("text").map { String($0.prefix(20_000)) })
        case "open":
            guard let app = q("app") else { return nil }
            self = .open(app: app)
        case "inbox": self = .inbox
        case "spaces": self = .spaces
        case "terminal": self = .terminal
        case "desktop": self = .desktop
        case "", "show": self = .show
        default: return nil
        }
    }
}
