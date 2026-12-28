import Combine
import UIKit
import WebKit

/// One web view and its state: a Space's shell, its old panel, or one app's page. Its cookies live in the
/// Space's own WebKit store, apart from Safari and from every other saved Space, and the native
/// catalogue calls read the same store, so one sign-in serves both. Nothing here is exposed to
/// page scripts: there is no message handler and no bridge.
@MainActor
final class WebSession: NSObject, ObservableObject {
    /// The Space this page belongs to.
    let space: URL
    /// The page this session opens.
    let home: URL
    /// The panel's session confirms the page is ai-space; an app's page is whatever the app serves.
    let verifiesSpace: Bool
    /// The Space's web shell, the app's main screen (Views/ShellView.swift).
    let isShell: Bool
    let webView: WKWebView
    /// The Space's hostnames as of now; read on every navigation, so a refreshed catalogue applies at once.
    var hosts: () -> SpaceHosts
    /// Where a link leaving the view goes; the default is the system browser.
    var openExternally: (URL) -> Void = { UIApplication.shared.open($0) }
    var onStateChange: ((SpaceState) -> Void)?
    /// Takes a navigation that belongs somewhere else in the app (ShellLinks); false leaves it to this view.
    var redirect: (NavigationRequest) -> Bool = { _ in false }
    /// The place in the shell this view was last at, where a view that lost its page starts again.
    private var lastPlace: URL?
    /// A place in the shell asked for while its page was not there to go to it.
    private(set) var pendingPlace: String?
    /// A shell under the light or dark its page is in; nil until one has said.
    @Published private(set) var pageIsDark: Bool?
    private var signInWatch: Task<Void, Never>?
    /// The page is on show and the Space did not answer lately whether it is its own; it is asked again.
    @Published private(set) var unanswered = false
    private var asks = Backoff.check
    private var askAgain: Task<Void, Never>?
    /// There is still no page after `slowAfter` seconds; the view says so instead of waiting on in silence.
    @Published private(set) var isSlow = false
    static let slowAfter: TimeInterval = 8
    private var slowTimer: Task<Void, Never>?
    private var retries = Backoff.page
    private var retry: Task<Void, Never>?
    /// Counts the checks, so the answer to one of an earlier page is dropped.
    private var checks = 0
    /// WebKit holds the shell's page. The address alone does not say it: it is already the next page's while
    /// that loads, and still the last one's when the page's process ended.
    private var holdsShell = false
    /// The shell that arrives has drawn, and is being checked, before the last of what it loads is there.
    private var drewEarly = false

    @Published private(set) var state: SpaceState = .connecting {
        didSet {
            guard state != oldValue else { return }
            #if DEBUG
            NSLog("ai-space: %@ %@ at %@", home.absoluteString, String(describing: state), webView.url?.absoluteString ?? "-")
            #endif
            onStateChange?(state)
        }
    }
    /// WebKit derives this from the page's HTML/body backgrounds and updates it when CSS
    /// changes. Observe it without overriding it, so the website remains in charge.
    @Published private(set) var pageBackground: UIColor = .systemBackground
    @Published private(set) var controlsHidden = false
    private var controlGesture = BrowserControlGesture()

    func showControls() {
        controlsHidden = false
        controlGesture = BrowserControlGesture()
    }

    @objc private func trackReadingGesture(_ gesture: UIPanGestureRecognizer) {
        let translation = gesture.translation(in: webView)
        switch gesture.state {
        case .began:
            controlGesture = BrowserControlGesture()
        case .changed:
            if let hidden = controlGesture.update(x: translation.x, y: translation.y) {
                controlsHidden = hidden
            }
        default: break
        }
    }

    @Published private(set) var isLoading = false
    /// Whether a page has been drawn since the session's own page was asked for: a Space page
    /// once it starts to arrive, any other (an access layer's sign-in) once it is whole. Until
    /// then the view is blank, through every redirect of a sign-in that needs no one.
    @Published private(set) var hasContent = false
    @Published private(set) var progress: Double = 0
    @Published private(set) var canGoBack = false
    @Published private(set) var canGoForward = false
    @Published private(set) var currentURL: URL?
    /// The host of the installed app this page is of: each has its own, reached with a ticket of the Space's.
    private var appHost: String?
    @Published private(set) var pageTitle = ""
    /// A finished download, waiting for the share sheet.
    @Published var downloaded: URL?
    /// Why a download did not finish, waiting to be said.
    @Published var downloadFailure: String?

    private var downloads: [ObjectIdentifier: URL] = [:]
    private var watchers: Set<AnyCancellable> = []
    private var started = false

    init(space: URL, home: URL? = nil, isShell: Bool = false, dataStore: WKWebsiteDataStore, hosts: @escaping () -> SpaceHosts) {
        self.space = space
        self.home = isShell ? ShellAddress.url(space) : home ?? space
        self.hosts = hosts
        self.isShell = isShell
        let isPanel = home == nil && !isShell
        verifiesSpace = isShell || isPanel
        let config = WKWebViewConfiguration()
        config.websiteDataStore = dataStore
        config.applicationNameForUserAgent = "AISpaceMobile/\(Bundle.main.shortVersion)"
        config.allowsInlineMediaPlayback = true
        if isShell {
            // The shell is laid out for the screen it has. Focusing a field with text under 16 pt would
            // zoom the page and leave it zoomed, so it keeps its scale; the text's size is in its Settings.
            let script = """
            if (location.pathname === "\(ShellAddress.path)") {
              const m = document.querySelector('meta[name="viewport"]');
              if (m && !/maximum-scale/.test(m.content)) m.content += ", maximum-scale=1";
            }
            """
            config.userContentController.addUserScript(WKUserScript(source: script, injectionTime: .atDocumentEnd, forMainFrameOnly: true))
        }
        if isPanel {
            // The panel page has its own ways between its screens (src/web/ScreenNav.tsx). The app
            // has its own screens and tab bar, so they are left out. A newer Space leaves them out
            // itself, by the user agent; this covers one that does not yet.
            let css = ".dock,.edge,.screens-hint{display:none!important}"
            let script = "const s=document.createElement('style');s.textContent='\(css)';document.documentElement.appendChild(s);"
            config.userContentController.addUserScript(WKUserScript(source: script, injectionTime: .atDocumentEnd, forMainFrameOnly: true))
        }
        webView = isShell ? ShellWebView(frame: .zero, configuration: config) : WKWebView(frame: .zero, configuration: config)
        super.init()
        webView.navigationDelegate = self
        webView.uiDelegate = self
        // Observe vertical drags in the page, including nested scrolling regions, without
        // cancelling WebKit's gestures, link taps, selection, or horizontal back swipes.
        let readingGesture = UIPanGestureRecognizer(target: self, action: #selector(trackReadingGesture(_:)))
        readingGesture.maximumNumberOfTouches = 1
        readingGesture.cancelsTouchesInView = false
        readingGesture.delegate = self
        webView.addGestureRecognizer(readingGesture)
        webView.allowsBackForwardNavigationGestures = true
        webView.allowsLinkPreview = false
        webView.scrollView.keyboardDismissMode = .interactive
        // Leave app views opaque with WebKit's automatic background. A custom UIView
        // background overrides the page-derived color, even when observing WebKit's value.
        webView.isOpaque = !isPanel
        if isPanel { webView.backgroundColor = .clear }
        if isShell {
            // The shell keeps clear of the status bar and the home indicator itself (env(safe-area-inset-*)),
            // and its page never scrolls, only the lists in it do.
            webView.scrollView.contentInsetAdjustmentBehavior = .never
            webView.scrollView.bounces = false
            webView.scrollView.publisher(for: \.contentOffset).sink { [weak self] offset in
                guard let self, offset != .zero, self.showsShell else { return }
                // WebKit scrolls to a focused field before the view has made room for the keyboard.
                self.webView.scrollView.contentOffset = .zero
            }.store(in: &watchers)
            webView.publisher(for: \.themeColor).sink { [weak self] color in
                guard let self, let color, self.showsShell else { return }
                self.pageIsDark = color.isDark
            }.store(in: &watchers)
        }
        webView.publisher(for: \.underPageBackgroundColor).sink { [weak self] color in
            self?.pageBackground = color ?? .systemBackground
        }.store(in: &watchers)
        #if DEBUG
        webView.isInspectable = true
        #endif
        webView.publisher(for: \.canGoBack).sink { [weak self] v in self?.canGoBack = v }.store(in: &watchers)
        webView.publisher(for: \.canGoForward).sink { [weak self] v in self?.canGoForward = v }.store(in: &watchers)
        webView.publisher(for: \.url).sink { [weak self] v in
            guard let self else { return }
            self.currentURL = v
            if let app = ShellAddress.appHost(opening: v) { self.appHost = app }
            if self.showsShell { self.lastPlace = v }
        }.store(in: &watchers)
        webView.publisher(for: \.title).sink { [weak self] v in self?.pageTitle = v ?? "" }.store(in: &watchers)
        webView.publisher(for: \.estimatedProgress).sink { [weak self] v in self?.progress = v }.store(in: &watchers)
    }

    /// Loads the page the first time it is shown.
    func start() {
        guard !started else { return }
        started = true
        load()
    }

    /// `quietly`: the failure on show stays until a page arrives in its place.
    func load(quietly: Bool = false) {
        started = true
        retry?.cancel()
        if !quietly {
            state = .connecting
            hasContent = false
            isSlow = false
            slowTimer?.cancel()
            slowTimer = Task { [weak self] in
                try? await Task.sleep(for: .seconds(Self.slowAfter))
                if !Task.isCancelled { self?.isSlow = true }
            }
        }
        // Asked for an address it is already at, WebKit would only move in the page it has.
        if showsShell { webView.reload(); return }
        webView.load(URLRequest(url: pendingPlace.map { ShellAddress.url(space, $0) } ?? lastPlace ?? home))
    }

    /// Goes to a place in the shell: at once when its page is up, else as soon as it is, a sign-in in between or not.
    func show(_ fragment: String) {
        pendingPlace = fragment
        if state == .ready { goToPending() } else if started, state.isFailure { load() }
    }

    private func goToPending() {
        guard isShell, let fragment = pendingPlace else { return }
        guard showsShell else { return load() }
        pendingPlace = nil
        // A change of the fragment is a step in the page's own history, so a back swipe undoes it.
        webView.callAsyncJavaScript("location.hash = place", arguments: ["place": fragment], in: nil, in: .defaultClient)
    }

    /// True while the view shows the shell itself, not a sign-in in front of it.
    var showsShell: Bool { isShell && ShellAddress.isShell(webView.url, space: space) }

    /// Reloads the current page; after a failure, starts again from the session's own page.
    func reload() {
        if webView.url == nil || state.isFailure { load() } else { webView.reload() }
    }

    func stop() {
        signInWatch?.cancel()
        retry?.cancel()
        slowTimer?.cancel()
        forgetCheck()
        webView.stopLoading()
        isLoading = false
    }

    func recoverIfFailed() {
        guard started && state.isFailure else { return }
        retries.reset()
        load()
    }

    /// The network is back or another one: what failed, or hangs on the old one, starts again, and the page is
    /// told. Its own sockets and streams may be dead without a word, and `online` is what it looks at them for;
    /// WebKit sends that when there was no network at all, not from one network to the next.
    func networkChanged() {
        guard started else { return }
        retries.reset()
        if state.isFailure { return load(quietly: true) }
        guard hasContent else { return load() }
        if askAgain != nil { check() }
        guard showsSpacePage || showsAppPage else { return }
        webView.callAsyncJavaScript("window.dispatchEvent(new Event('online'))", in: nil, in: .defaultClient)
    }

    /// Tries a failed page again, slower each time, for as long as somebody looks at it.
    private func retryLater() {
        let wait = retries.next()
        retry?.cancel()
        retry = Task { [weak self] in
            try? await Task.sleep(for: .seconds(wait))
            while !Task.isCancelled, let self, self.state.isFailure {
                if self.webView.window != nil, UIApplication.shared.applicationState == .active { return self.load(quietly: true) }
                try? await Task.sleep(for: .seconds(2))
            }
        }
    }

    /// The address to hand to Safari or the share sheet: the page on show while it is a Space
    /// page, else the session's own page (never a half-finished sign-in URL).
    var shareURL: URL {
        if let url = webView.url, hosts().contains(url) { return url }
        return home
    }

    /// True while the view shows a page of the Space; false on an access layer's sign-in pages.
    var showsSpacePage: Bool {
        webView.url.map { hosts().contains($0) } ?? false
    }

    /// True while the view shows an installed app at that app's own address, which is no sign-in either.
    var showsAppPage: Bool { appHost != nil && webView.url?.host == appHost }

    private func check() {
        forgetCheck()
        let asked = checks
        if showsAppPage {
            state = .ready
            return
        }
        guard showsSpacePage else {
            state = .authenticationRequired
            return
        }
        guard verifiesSpace, let url = webView.url, ConnectionRules.sameOrigin(url, space) else {
            state = .ready
            return
        }
        webView.callAsyncJavaScript(SpaceCheck.script, arguments: ["path": SpaceCheck.path], in: nil, in: .defaultClient) { [weak self] result in
            guard let self, asked == self.checks else { return }
            switch result {
            case .success(let value): self.settle(SpaceCheck.classify(scriptResult: value))
            case .failure(let error): self.settle(.unreachable(error.localizedDescription))
            }
        }
    }

    private func settle(_ verdict: SpaceState) {
        if case .unreachable = verdict {
            // Nobody answered, so nothing is known: the page stays as it is, and is asked about again.
            let wait = asks.next()
            unanswered = asks.tries > 2
            askAgain = Task { [weak self] in
                try? await Task.sleep(for: .seconds(wait))
                if !Task.isCancelled { self?.check() }
            }
            return
        }
        asks.reset()
        unanswered = false
        state = verdict
        if state.isFailure { return retryLater() }
        retries.reset()
        if state == .ready { goToPending() } else if state == .authenticationRequired { watchSignIn() }
    }

    /// The check on its way, and the one waited for, are of a page that is not there any more.
    private func forgetCheck() {
        checks += 1
        askAgain?.cancel()
        askAgain = nil
    }

    /// The Space's own sign-in card (docs/auth.md) finishes without loading a page, so nothing would say it did.
    private func watchSignIn() {
        guard isShell else { return }
        signInWatch?.cancel()
        signInWatch = Task { [weak self] in
            try? await Task.sleep(for: .seconds(2))
            guard !Task.isCancelled, let self, self.state == .authenticationRequired, self.showsSpacePage, !self.isLoading else { return }
            self.check()
        }
    }

    private func fail(_ error: Error) {
        isLoading = false
        hasContent = true
        if let s = SpaceCheck.classify(error: error) { lost(s) }
    }

    /// The page asked for did not come. The shell that is still there stays, whoever asked for it anew.
    private func lost(_ why: SpaceState) {
        isLoading = false
        hasContent = true
        if holdsShell { return check() }
        forgetCheck()
        unanswered = false
        state = why
        retryLater()
    }

    private func presenter() -> UIViewController? {
        var top = webView.window?.rootViewController
        while let next = top?.presentedViewController { top = next }
        return top
    }
}

extension WebSession: WKNavigationDelegate {
    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction, preferences: WKWebpagePreferences,
                 decisionHandler: @escaping (WKNavigationActionPolicy, WKWebpagePreferences) -> Void) {
        guard let url = action.request.url else { return decisionHandler(.cancel, preferences) }
        let list = hosts()
        let request = asked(for: url, by: action)
        if redirect(request) { return decisionHandler(.cancel, preferences) }
        switch MobileNavigation.decide(request, hosts: list, space: space) {
        case .allow: decisionHandler(.allow, preferences)
        case .download: decisionHandler(.download, preferences)
        case .cancel: decisionHandler(.cancel, preferences)
        case .openExternally:
            decisionHandler(.cancel, preferences)
            route(url, hosts: list)
        }
    }

    private func asked(for url: URL, by action: WKNavigationAction) -> NavigationRequest {
        NavigationRequest(
            url: url,
            isMainFrame: action.targetFrame?.isMainFrame ?? true,
            isLinkActivation: action.navigationType == .linkActivated,
            opensNewWindow: action.targetFrame == nil,
            shouldDownload: action.shouldPerformDownload,
            fromConnectionPage: showsSpacePage)
    }

    private func route(_ url: URL, hosts list: SpaceHosts) {
        switch MobileNavigation.external(url, hosts: list) {
        case .sameView: webView.load(URLRequest(url: url))
        case .browser: openExternally(url)
        }
    }

    func webView(_ webView: WKWebView, decidePolicyFor response: WKNavigationResponse,
                 decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
        let http = response.response as? HTTPURLResponse
        if verifiesSpace, response.isForMainFrame, let http, SpaceCheck.isAway(http.statusCode), let url = http.url, ConnectionRules.sameOrigin(url, space) {
            // The tunnel's or the hub's word for a Space that is away is not a page of the Space.
            decisionHandler(.cancel)
            return lost(.unreachable("HTTP \(http.statusCode)"))
        }
        let disposition = http?.value(forHTTPHeaderField: "Content-Disposition") ?? ""
        let attachment = disposition.lowercased().hasPrefix("attachment")
        decisionHandler(attachment || !response.canShowMIMEType ? .download : .allow)
    }

    func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
        isLoading = true
        showControls()
    }

    func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
        forgetCheck()
        asks.reset()
        unanswered = false
        holdsShell = showsShell
        drewEarly = false
        // A page came where the failure was.
        if state.isFailure {
            state = .connecting
            hasContent = false
        }
        // The shell draws once its script has run; every other page has its own words already.
        if showsShell { awaitShell() } else if showsSpacePage { hasContent = true }
        if showsShell, let place = pendingPlace, webView.url.flatMap({ ShellAddress.fragment(of: $0, space: space) }) == place { pendingPlace = nil }
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        isLoading = false
        if drewEarly { return }
        hasContent = true
        check()
    }

    /// The shell counts as there once it has drawn: one picture that hangs does not keep the page back.
    private func awaitShell() {
        let page = checks
        webView.callAsyncJavaScript(Self.shellDrawn, in: nil, in: .defaultClient) { [weak self] result in
            guard case .success = result, let self, page == self.checks else { return }
            self.drewEarly = true
            self.hasContent = true
            self.check()
        }
    }

    /// Resolves when the page's root (src/web/main.tsx) holds something, and that has been painted. A view that
    /// is not on the screen paints nothing, hence the time limit.
    private static let shellDrawn = """
    const drawn = () => document.getElementById("root")?.firstElementChild;
    if (!drawn()) await new Promise((done) => {
      const o = new MutationObserver(() => { if (drawn()) { o.disconnect(); done(); } });
      o.observe(document, { childList: true, subtree: true });
    });
    await new Promise((done) => { requestAnimationFrame(() => requestAnimationFrame(done)); setTimeout(done, 300); });
    """

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        fail(error)
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        // Cut off while it arrived: half a page is none.
        if !drewEarly { holdsShell = false }
        fail(error)
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        // iOS ends the page's process under memory pressure; the page restores itself from the server.
        holdsShell = false
        state = .connecting
        if webView.url == nil || isShell { load() } else { webView.reload() }
    }

    func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) {
        download.delegate = self
    }

    func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) {
        download.delegate = self
    }
}

extension WebSession: WKDownloadDelegate {
    func download(_ download: WKDownload, decideDestinationUsing response: URLResponse, suggestedFilename: String,
                  completionHandler: @escaping (URL?) -> Void) {
        // A fresh directory per download keeps the server's file name without replacing anything.
        let dir = AppPaths.downloads.appendingPathComponent(UUID().uuidString, isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let name = (suggestedFilename as NSString).lastPathComponent
        let url = dir.appendingPathComponent(name.isEmpty ? "download" : name)
        downloads[ObjectIdentifier(download)] = url
        completionHandler(url)
    }

    func downloadDidFinish(_ download: WKDownload) {
        isLoading = false
        hasContent = true
        downloaded = downloads.removeValue(forKey: ObjectIdentifier(download))
    }

    func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
        isLoading = false
        hasContent = true
        downloads.removeValue(forKey: ObjectIdentifier(download))
        downloadFailure = error.localizedDescription
        NSLog("ai-space: download failed: \(error.localizedDescription)")
    }
}

extension WebSession: WKUIDelegate {
    /// target=_blank and window.open never get a second web view: a Space page loads in this
    /// one, another site goes to Safari.
    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
                 for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        // A script's window.open comes here without the policy question a link is asked.
        if let url = action.request.url, ["http", "https"].contains(url.scheme?.lowercased() ?? ""), !redirect(asked(for: url, by: action)) {
            route(url, hosts: hosts())
        }
        return nil
    }

    /// Camera and microphone for the Space's own pages only; iOS still asks the operator.
    func webView(_ webView: WKWebView, requestMediaCapturePermissionFor origin: WKSecurityOrigin, initiatedByFrame frame: WKFrameInfo,
                 type: WKMediaCaptureType, decisionHandler: @escaping (WKPermissionDecision) -> Void) {
        // Both the page and the frame that asks: a foreign frame inside a Space page gets neither.
        let own = hosts()
        let page = Self.url(of: origin).map(own.contains) == true
        let asking = Self.url(of: frame.securityOrigin).map(own.contains) == true
        decisionHandler(page && asking ? .prompt : .deny)
    }

    func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo,
                 completionHandler: @escaping () -> Void) {
        let alert = dialog(message, frame)
        alert.addAction(UIAlertAction(title: String(localized: "OK"), style: .default) { _ in completionHandler() })
        present(alert) { completionHandler() }
    }

    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo,
                 completionHandler: @escaping (Bool) -> Void) {
        let alert = dialog(message, frame)
        alert.addAction(UIAlertAction(title: String(localized: "Cancel"), style: .cancel) { _ in completionHandler(false) })
        alert.addAction(UIAlertAction(title: String(localized: "OK"), style: .default) { _ in completionHandler(true) })
        present(alert) { completionHandler(false) }
    }

    func webView(_ webView: WKWebView, runJavaScriptTextInputPanelWithPrompt prompt: String, defaultText: String?,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (String?) -> Void) {
        let alert = dialog(prompt, frame)
        alert.addTextField { $0.text = defaultText }
        alert.addAction(UIAlertAction(title: String(localized: "Cancel"), style: .cancel) { _ in completionHandler(nil) })
        alert.addAction(UIAlertAction(title: String(localized: "OK"), style: .default) { [weak alert] _ in
            completionHandler(alert?.textFields?.first?.text ?? "")
        })
        present(alert) { completionHandler(nil) }
    }

    /// Titled with the frame's origin so a dialog from an embedded page is not mistaken for the app's.
    private func dialog(_ message: String, _ frame: WKFrameInfo) -> UIAlertController {
        UIAlertController(title: Self.url(of: frame.securityOrigin)?.absoluteString, message: message, preferredStyle: .alert)
    }

    /// WebKit must always get its answer, also when nothing can present the dialog.
    private func present(_ alert: UIAlertController, otherwise: () -> Void) {
        if let presenter = presenter() { presenter.present(alert, animated: true) } else { otherwise() }
    }

    private static func url(of origin: WKSecurityOrigin) -> URL? {
        URL(string: origin.port == 0 ? "\(origin.protocol)://\(origin.host)" : "\(origin.protocol)://\(origin.host):\(origin.port)")
    }
}

extension Bundle {
    var shortVersion: String { object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "0" }
}

/// Direction reversal must travel far enough to avoid flickering on small finger movements.
struct BrowserControlGesture {
    private var previousY: CGFloat = 0
    private var distance: CGFloat = 0

    mutating func update(x: CGFloat, y: CGFloat) -> Bool? {
        let delta = y - previousY
        previousY = y
        guard abs(y) > abs(x) else { distance = 0; return nil }
        if delta * distance < 0 { distance = 0 }
        distance += delta
        guard abs(distance) >= 24 else { return nil }
        let hidden = distance < 0
        distance = 0
        return hidden
    }
}

extension WebSession: UIGestureRecognizerDelegate {
    func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer,
                           shouldRecognizeSimultaneouslyWith otherGestureRecognizer: UIGestureRecognizer) -> Bool { true }
}

extension UIColor {
    /// Whether text on this colour is light (relative luminance under that of a middle grey).
    var isDark: Bool {
        var r: CGFloat = 0, g: CGFloat = 0, b: CGFloat = 0, a: CGFloat = 0
        guard getRed(&r, green: &g, blue: &b, alpha: &a) else { return false }
        func linear(_ v: CGFloat) -> CGFloat { v <= 0.04045 ? v / 12.92 : pow((v + 0.055) / 1.055, 2.4) }
        return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b) < 0.2
    }
}

/// The shell's web view, without the bar WebKit puts over the keyboard (previous, next, done). iOS counts
/// that bar as keyboard, and for a while keeps its place, 68 pt of nothing under the page, with no keyboard
/// up: as the keyboard goes, and when the app comes to the front. A drag down or a tap beside the box closes the keyboard.
final class ShellWebView: WKWebView {
    override var inputAccessoryView: UIView? { nil }
}
