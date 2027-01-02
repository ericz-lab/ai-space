import Foundation

/// `aispace://` links, for Shortcuts and other apps. A link may fill in a message but never
/// sends it: any web page can open such a link, so sending always waits for the operator.
enum DeepLink: Equatable {
    case chat(agent: String?, text: String?)
    case open(app: String)
    /// A place in the shell, as its fragment: a conversation, a dashboard, the Progress page or one task on it.
    case place(String)
    case inbox
    case settings
    case show
    /// The app's own parts: the saved Spaces with what else the phone keeps, its terminal, its remote desktop.
    case spaces
    case terminal
    case desktop
    /// How to put one of the Space's widgets on the Home Screen, by its id.
    case widget(id: String)
    /// What a row of a widget on the Home Screen leads to, by the mark of its address (PhoneWidgetLink): the address
    /// itself is looked up in the widget, so a link from anywhere else opens nothing it could name.
    case widgetRow(id: String, mark: String)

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
            if let app = q("app") { self = .open(app: app); return }
            guard let place = q("place").flatMap(Self.place) else { return nil }
            self = .place(place)
        case "talk":
            guard let id = q("id"), Self.matches(id, "[A-Za-z0-9_-]{1,128}") else { return nil }
            self = .place("#/talk/\(id)")
        case "inbox": self = .inbox
        case "settings": self = .settings
        case "spaces": self = .spaces
        case "terminal": self = .terminal
        case "desktop": self = .desktop
        case "widget":
            // `<app>/<name>`, behind `<peer>/` for a peer's.
            guard let id = q("id"), id.count <= 400, Self.matches(id, #"[^/\s\p{C}]+(?:/[^/\s\p{C}]+){1,2}"#) else { return nil }
            self = q("row").map { .widgetRow(id: id, mark: $0) } ?? .widget(id: id)
        case "", "show": self = .show
        default: return nil
        }
    }

    /// The saved Space a link is for, which only the app's own links name; one without it is for the Space on show.
    static func space(of url: URL) -> UUID? {
        URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?.first { $0.name == "space" }?.value.flatMap(UUID.init(uuidString:))
    }

    /// The fragment of `/#/talk/7`, for the places a link may open (desktop/electron/src/core/desktop.ts `PLACE`).
    private static func place(_ text: String) -> String? {
        matches(text, #"/#/(?:talk/[^/?#\s]+|dashboard/[^/?#\s]+|work(?:/[^/?#\s]+)?)"#) ? String(text.dropFirst()) : nil
    }

    private static func matches(_ text: String, _ pattern: String) -> Bool {
        text.range(of: "\\A(?:\(pattern))\\z", options: .regularExpression) != nil
    }
}
