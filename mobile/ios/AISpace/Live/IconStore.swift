import Combine
import CryptoKit
import UIKit
import WebKit

/// Icons and avatars of one Space, fetched through its API with its session and cached in memory and on disk;
/// an icon a manifest places on another site is fetched plainly, without the session.
/// An emoji needs no loading (see `Icon.emoji`); SVG files, which UIKit cannot decode, are drawn
/// once by an offscreen web view with scripts off.
@MainActor
final class IconStore {
    /// Only views displaying the completed icon need to redraw; nil invalidates all on sign-out.
    let updates = PassthroughSubject<String?, Never>()
    private let api: SpaceAPI
    private let directory: URL
    private let now: () -> Date
    private let loadImage: ((String) async -> UIImage?)?
    private var images: [String: UIImage] = [:]
    private var diskChecked: Set<String> = []
    private var fetchedAt: [String: Date] = [:]
    private var generation = 0
    private static let maxAge: TimeInterval = 24 * 60 * 60
    private var pending: Set<String> = []
    private var failed: Set<String> = []

    /// For icons on other sites: no cookie goes out and none is kept.
    private static let external: URLSession = {
        let config = URLSessionConfiguration.ephemeral
        config.httpShouldSetCookies = false
        config.httpCookieAcceptPolicy = .never
        config.timeoutIntervalForRequest = 30
        return URLSession(configuration: config)
    }()
    /// Twice what the Space accepts for an icon of its own (MAX_ICON_BYTES); a larger answer is not an icon.
    private static let externalLimit = 1 << 20

    init(api: SpaceAPI, directory: URL, now: @escaping () -> Date = Date.init,
         loadImage: ((String) async -> UIImage?)? = nil) {
        self.api = api
        self.directory = directory
        self.now = now
        self.loadImage = loadImage
    }

    private func file(_ icon: String) -> URL {
        // Include the origin even when a saved Space's address changes. Neither URLs with
        // credentials nor arbitrary path components become filenames.
        let digest = SHA256.hash(data: Data((api.base.absoluteString + "\n" + icon).utf8))
        return directory.appendingPathComponent(digest.map { String(format: "%02x", $0) }.joined() + ".png")
    }

    func image(_ icon: String?) -> UIImage? {
        guard let icon, Icon.isPath(icon) else { return nil }
        if images[icon] == nil, diskChecked.insert(icon).inserted {
            let url = file(icon)
            if let image = UIImage(contentsOfFile: url.path) {
                images[icon] = image
                fetchedAt[icon] = (try? FileManager.default.attributesOfItem(atPath: url.path)[.modificationDate]) as? Date
            }
        }
        let cached = images[icon]
        if cached != nil, let at = fetchedAt[icon], now().timeIntervalSince(at) < Self.maxAge { return cached }
        guard !pending.contains(icon), !failed.contains(icon) else { return cached }
        pending.insert(icon)
        let generation = self.generation
        Task {
            let image: UIImage?
            if let loadImage { image = await loadImage(icon) } else { image = await load(icon) }
            // A request begun before sign-out must not repopulate its cache afterward.
            guard generation == self.generation else { return }
            pending.remove(icon)
            if let image {
                images[icon] = image
                let at = now()
                fetchedAt[icon] = at
                if let png = image.pngData() {
                    try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
                    let url = file(icon)
                    do {
                        try png.write(to: url, options: .atomic)
                        try FileManager.default.setAttributes([.modificationDate: at], ofItemAtPath: url.path)
                    } catch { /* Memory caching still works if the disk cache is unavailable. */ }
                }
            } else { failed.insert(icon) }
            if image != nil { updates.send(icon) }
        }
        return cached
    }

    func clear() {
        generation += 1
        images.removeAll()
        diskChecked.removeAll()
        fetchedAt.removeAll()
        pending.removeAll()
        failed.removeAll()
        try? FileManager.default.removeItem(at: directory)
        updates.send(nil)
    }

    /// A failed icon is tried again after a refresh (the session may have been the reason).
    func retryFailed() {
        let retry = failed
        failed.removeAll()
        // A retained icon view no longer redraws with the catalogue. Wake failed icons explicitly.
        for icon in retry { updates.send(icon) }
    }

    private func load(_ icon: String) async -> UIImage? {
        // A cut-short picture still decodes, its lower part blank: keep it out of the cache.
        guard let data = await data(icon), !data.isEmpty, PictureBytes.isComplete(data) else { return nil }
        if Icon.isSVG(data) { return await SVGRasterizer.shared.image(svg: data) }
        return UIImage(data: data)
    }
}

extension IconStore {
    private func data(_ icon: String) async -> Data? {
        switch IconSource(icon, space: api.base) {
        case .space(let path):
            return try? await api.data(path)
        case .external(let url):
            guard let (data, response) = try? await Self.external.data(from: url),
                  let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode),
                  data.count <= Self.externalLimit
            else { return nil }
            return data
        case nil:
            return nil
        }
    }
}

enum Icon {
    /// A path on the Space or an http(s) URL; anything else is an emoji to draw as text.
    static func isPath(_ s: String) -> Bool {
        s.hasPrefix("/") || s.lowercased().hasPrefix("http://") || s.lowercased().hasPrefix("https://")
    }

    static func emoji(_ s: String?) -> String? {
        guard let s, !s.isEmpty, !isPath(s), s.count <= 4 else { return nil }
        return s
    }

    static func isSVG(_ data: Data) -> Bool {
        guard let head = String(data: data.prefix(512), encoding: .utf8)?.lowercased() else { return false }
        return head.contains("<svg") || head.contains("<?xml")
    }
}

/// Draws an SVG to a bitmap with a web view that runs no script and loads nothing but the image
/// itself, one at a time.
@MainActor
final class SVGRasterizer: NSObject, WKNavigationDelegate {
    static let shared = SVGRasterizer()
    private static let side: CGFloat = 96

    private(set) lazy var webView: WKWebView = makeView()

    private func makeView() -> WKWebView {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.defaultWebpagePreferences.allowsContentJavaScript = false
        let view = WKWebView(frame: CGRect(x: 0, y: 0, width: Self.side, height: Self.side), configuration: config)
        view.isOpaque = false
        view.backgroundColor = .clear
        view.scrollView.backgroundColor = .clear
        view.scrollView.isScrollEnabled = false
        // The view sits in the app's window, whose safe area would push the image down and out of the snapshot.
        view.scrollView.contentInsetAdjustmentBehavior = .never
        view.isUserInteractionEnabled = false
        view.navigationDelegate = self
        return view
    }
    private var queue: [(Data, CheckedContinuation<UIImage?, Never>)] = []
    private var current: CheckedContinuation<UIImage?, Never>?

    func image(svg: Data) async -> UIImage? {
        await withCheckedContinuation { continuation in
            queue.append((svg, continuation))
            next()
        }
    }

    private func next() {
        guard current == nil, !queue.isEmpty else { return }
        let (svg, continuation) = queue.removeFirst()
        current = continuation
        attach()
        let html = """
        <!doctype html><meta name="viewport" content="width=\(Int(Self.side)),initial-scale=1">
        <style>html,body{margin:0;background:transparent;overflow:hidden}img{display:block;width:\(Int(Self.side))px;height:\(Int(Self.side))px;object-fit:contain}</style>
        <img src="data:image/svg+xml;base64,\(svg.base64EncodedString())">
        """
        webView.loadHTMLString(html, baseURL: nil)
    }

    /// A web view outside a window may never paint; it sits behind the app's content, unseen.
    private func attach() {
        guard webView.window == nil,
              let window = UIApplication.shared.connectedScenes.compactMap({ $0 as? UIWindowScene }).flatMap(\.windows).first
        else { return }
        // WKWebView snapshots include the view's alpha. Hide it behind the content,
        // not by fading it, or the cached bitmap becomes almost transparent too.
        webView.alpha = 1
        window.insertSubview(webView, at: 0)
    }

    private func finish(_ image: UIImage?) {
        current?.resume(returning: image)
        current = nil
        next()
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        // One turn of the run loop lets the image decode before the snapshot.
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.05) { [weak self] in
            // The view may have been made again meanwhile, for another icon.
            guard let self, webView === self.webView else { return }
            let config = WKSnapshotConfiguration()
            config.rect = CGRect(x: 0, y: 0, width: Self.side, height: Self.side)
            webView.takeSnapshot(with: config) { image, _ in
                MainActor.assumeIsolated {
                    if webView === self.webView { self.finish(image) }
                }
            }
        }
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        finish(nil)
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        finish(nil)
    }

    /// iOS ends a page's process under memory pressure: the icon under way has no picture, and the next ones
    /// get a new view.
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        guard webView === self.webView else { return }
        webView.navigationDelegate = nil
        webView.removeFromSuperview()
        self.webView = makeView()
        finish(nil)
    }

    /// The page is the image and nothing else: no link, redirect or subresource leaves it.
    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        let scheme = action.request.url?.scheme?.lowercased() ?? ""
        decisionHandler(scheme == "about" || scheme == "data" ? .allow : .cancel)
    }
}
