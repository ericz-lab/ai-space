import Foundation

/// Which front end of a Space the app shows as its main screen (docs/unified-shell.md): the web shell
/// at `/next`, or, for a Space older than it, the app's own launcher.
enum SpaceFront: String {
    case shell, classic

    /// The route a Space has since it has the shell.
    static let route = "/api/conversations"

    /// What asking that route says: the list is the shell's, 404 an older Space's. Anything else (a
    /// sign-in, a Space that does not answer, a fault of its own) says nothing.
    static func judge(_ answer: Result<Data, Error>) -> SpaceFront? {
        switch answer {
        case .success(let body):
            let object = try? JSONSerialization.jsonObject(with: body) as? [String: Any]
            return object?["conversations"] is [Any] ? .shell : nil
        case .failure(let error):
            if case SpaceAPIError.http(404, _) = error { return .classic }
            return nil
        }
    }
}

/// The addresses of a Space's web shell (src/web/front.ts, src/web/shell/route.ts), as the app opens them.
/// `/` gives this app's user agent the old panel, so the shell is always asked for at `/next`; where in it
/// is a fragment, the shell's own (`#/inbox`) or one of the old panel's links, which it understands too.
enum ShellAddress {
    static let path = "/next"
    static let start = "#/"
    /// Where the Space opens an installed app at the app's own address (src/space/packages/gateway.ts).
    static let ticket = "/_space/package-session"

    /// The host of the installed app that this address opens, when it is a ticket for one.
    static func appHost(opening url: URL?) -> String? {
        url?.path == ticket ? url?.host : nil
    }

    static func url(_ space: URL, _ fragment: String? = nil) -> URL {
        URL(string: path + (fragment ?? ""), relativeTo: space)?.absoluteURL ?? space
    }

    /// Whether a page is the shell itself, wherever in it.
    static func isShell(_ url: URL?, space: URL) -> Bool {
        guard let url else { return false }
        return ConnectionRules.sameOrigin(url, space) && url.path == path
    }

    /// Where in the shell an address of the Space's own page leads: the shell's, or the old panel's (`/`,
    /// `/#order=12`, `/?page=orders&order=12`). Nil for every other page, and for `/?next=…`, the Space's sign-in.
    static func fragment(of url: URL, space: URL) -> String? {
        guard ConnectionRules.sameOrigin(url, space), ["", "/", path].contains(url.path) else { return nil }
        let parts = URLComponents(url: url, resolvingAgainstBaseURL: true)
        if let fragment = parts?.percentEncodedFragment, !fragment.isEmpty { return "#" + fragment }
        guard let query = parts?.queryItems, !query.isEmpty else { return start }
        if query.contains(where: { $0.name == "next" }) { return nil }
        // A fragment is all that can change without loading the shell again; it reads `#page=…` as `?page=…`.
        return query.first?.name == "page" ? "#" + (parts?.percentEncodedQuery ?? "") : start
    }

    /// The app a place in the shell shows (`#/app/<id>`), by its catalogue ref.
    static func app(of url: URL?) -> String? {
        guard let fragment = url.flatMap({ URLComponents(url: $0, resolvingAgainstBaseURL: true)?.percentEncodedFragment }),
              fragment.hasPrefix("/app/") else { return nil }
        let id = fragment.dropFirst("/app/".count).prefix { $0 != "/" && $0 != "?" }
        return id.isEmpty ? nil : String(id).removingPercentEncoding
    }

    static func app(_ ref: String) -> String { "#/app/" + encode(ref) }

    /// A built-in page by its name in a link (`orders`, `builtin:orders`); nil for a name that is none of them.
    static func builtin(_ name: String) -> String? {
        let id = name.hasPrefix("builtin:") ? String(name.dropFirst("builtin:".count)) : name
        if id == "inbox" || id == "settings" { return "#/\(id)" }
        return ["store", "orders", "develop", "pages", "shortcuts", "terminal", "desktop", "tasks"].contains(id) ? "#/tool/\(id)" : nil
    }

    /// A new conversation with an agent, words in its box; they are not sent.
    static func chat(agent: String?, text: String?) -> String {
        guard agent != nil || text != nil else { return start }
        return "#chat=" + encode(agent ?? "") + (text.map { "&text=" + encode($0) } ?? "")
    }

    /// As `encodeURIComponent`: the shell reads these with URLSearchParams, where a bare `+` is a space.
    private static func encode(_ text: String) -> String {
        text.addingPercentEncoding(withAllowedCharacters: CharacterSet(charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_.!~*'()")) ?? ""
    }
}

/// Where a page's navigation goes once the Space's main screen is the shell. It is read before
/// `MobileNavigation`, which decides for the pages it leaves alone.
enum ShellLinks {
    enum Route: Equatable {
        /// As for any page of the Space.
        case page
        /// The app's own part (`aispace://spaces`).
        case native(DeepLink)
        /// The microphone's switch, in this app's page of Settings.
        case microphone
        /// A place in the shell, which comes to the front.
        case shell(String)
        /// An app tab over the shell.
        case tab
    }

    /// The old panel, which some of the shell's links lead to (a screen of one's own, an archived chat).
    static let classic = "/classic"

    static func route(_ r: NavigationRequest, inShell: Bool, hosts: SpaceHosts, space: URL) -> Route {
        // A page of the Space may lead to the app's own parts; only a tap does.
        if r.url.scheme?.lowercased() == DeepLink.scheme {
            // The shell's own button for it is a script's navigation (src/web/MicNotice.tsx).
            if inShell, r.isMainFrame, r.fromConnectionPage, r.url.host?.lowercased() == ShellPage.microphoneLink { return .microphone }
            // So is its button on a widget's card; all it brings up is a sheet.
            if inShell, r.isMainFrame, r.fromConnectionPage, let link = DeepLink(r.url), case .widget = link { return .native(link) }
            return r.isLinkActivation ? DeepLink(r.url).map(Route.native) ?? .page : .page
        }
        guard !r.shouldDownload, r.isMainFrame || r.opensNewWindow, hosts.contains(r.url) else { return .page }
        if let fragment = ShellAddress.fragment(of: r.url, space: space) {
            // The shell's own document: loading it, and moving in it.
            if inShell && !r.opensNewWindow && r.url.path == ShellAddress.path { return .page }
            return .shell(fragment)
        }
        guard inShell else { return .page }
        if ConnectionRules.sameOrigin(r.url, space) && r.url.path == classic { return .tab }
        // Anything else of the Space's stays only while it is a sign-in on its way, which nobody tapped.
        return r.opensNewWindow || (r.isLinkActivation && r.fromConnectionPage) ? .tab : .page
    }
}
