import WebKit

/// Gets the dead connections of a Space out of WebKit's way. WebKit keeps up to six to a host for the next
/// request, and one that died without a word takes a whole try to be found out. There is no way to close them
/// but to use them: so as many small requests go out at once, and those that bring nothing in time are given
/// up, each with its connection. A page of its own asks, since the shell's may not be there; it has the same
/// store and so the same connections.
@MainActor
final class OldConnections {
    static let limit = 6
    static let patience = 2_500
    static let path = "api/auth/session"
    static let script = """
    const ask = () => fetch(url, { mode: "no-cors", cache: "no-store", signal: AbortSignal.timeout(ms) }).then((r) => r.arrayBuffer());
    const all = await Promise.allSettled(Array.from({ length: limit }, ask));
    return all.filter((a) => a.status === "rejected").length;
    """

    private let space: URL
    private let dataStore: WKWebsiteDataStore
    private var page: WKWebView?
    private var work: Task<Void, Never>?

    init(space: URL, dataStore: WKWebsiteDataStore) {
        self.space = space
        self.dataStore = dataStore
    }

    /// Returns when they are gone: at once when there are none, else after `patience`. One round at a time.
    func clear() async {
        let round = work ?? Task { [weak self] in
            // iOS may have ended the page's process since the last round: once more, in a new one.
            if await self?.round() == false { self?.page = nil; _ = await self?.round() }
            self?.work = nil
        }
        work = round
        await round.value
    }

    private func round() async -> Bool {
        let page = page ?? empty()
        self.page = page
        // An empty page needs no network, only a moment. What is asked before it is there goes with what was.
        for _ in 0..<40 {
            guard let origin = try? await page.callAsyncJavaScript("return location.origin", contentWorld: .defaultClient) else { return false }
            if origin as? String == ConnectionRules.originHeader(space) { break }
            try? await Task.sleep(for: .milliseconds(50))
        }
        let args: [String: Any] = ["url": space.appendingPathComponent(Self.path).absoluteString, "ms": Self.patience, "limit": Self.limit]
        guard let gone = try? await page.callAsyncJavaScript(Self.script, arguments: args, in: nil, contentWorld: .defaultClient) else { return false }
        #if DEBUG
        NSLog("ai-space: %@ old connections gone: %@", space.host ?? "-", "\(gone ?? 0)")
        #endif
        return true
    }

    private func empty() -> WKWebView {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = dataStore
        config.applicationNameForUserAgent = "AISpaceMobile/\(Bundle.main.shortVersion)"
        let view = WKWebView(frame: .zero, configuration: config)
        view.loadHTMLString("<!doctype html>", baseURL: space)
        return view
    }
}
