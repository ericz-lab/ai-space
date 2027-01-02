import AVFoundation
import Combine
import UIKit
import WebKit

/// One web view and its state: a Space's shell, its old panel, or one app's page. Its cookies live in the
/// Space's own WebKit store, apart from Safari and from every other saved Space, and the native
/// catalogue calls read the same store, so one sign-in serves both. Page scripts get no bridge to the
/// app: the one message handler only hears, from the app's own script, what the page's policy refused.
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
    /// The Space is reached over a phone's own network, which can swallow answers: a load has short tries (PageTries).
    let isRemote: Bool
    let webView: WKWebView
    /// The Space's hostnames as of now; read on every navigation, so a refreshed catalogue applies at once.
    var hosts: () -> SpaceHosts
    /// Where a link leaving the view goes; the default is the system browser.
    var openExternally: (URL) -> Void = { UIApplication.shared.open($0) }
    var onStateChange: ((SpaceState) -> Void)?
    /// Takes a navigation that belongs somewhere else in the app (ShellLinks); false leaves it to this view.
    var redirect: (NavigationRequest) -> Bool = { _ in false }
    /// The shell's page has another ground than before.
    var onGround: (ShellGround) -> Void = { _ in }
    /// Whether the phone has a network at all; without one there is nothing to try again right away.
    var network: () -> Bool = { true }
    /// Asks the Space over a connection of the app's own, made for it: whether the way there is open at all.
    var probe: (() async -> Bool)?
    private var freeing: Task<Void, Never>?
    /// What WebKit still holds of connections from before; there from the second time on that a page is had.
    private var old: OldConnections?
    private let refusals = Refusals()
    private var asking: Task<Void, Never>?
    /// The place in the shell this view was last at, where a view that lost its page starts again.
    private var lastPlace: URL?
    /// A place in the shell asked for while its page was not there to go to it.
    private(set) var pendingPlace: String?
    /// The ground the shell's page is in, as it was last time until it says; nil before the first one has.
    @Published private(set) var ground: ShellGround?
    /// The apps the shell's page on show has opened in a frame.
    private var lent = LentOrigins()
    private let awake = AwakeRule.Holder.shellMicrophone(UUID())
    private var signInWatch: Task<Void, Never>?
    /// The page is on show and the Space did not answer lately whether it is its own; it is asked again.
    @Published private(set) var unanswered = false
    private var asks = Backoff.check
    private var askAgain: Task<Void, Never>?
    /// There is still no page after `slowAfter` seconds; the view says so instead of waiting on in silence.
    @Published private(set) var isSlow = false
    static let slowAfter: TimeInterval = 8
    private var slowTimer: Task<Void, Never>?
    /// The tries of a load on its way, over a network that can swallow answers.
    private var tries: PageTries?
    private var trying: Task<Void, Never>?
    private var nextTry: Task<Void, Never>?
    /// The Spaces a page was had from since the app started.
    private static var asked: Set<URL> = []
    /// The first try brought nothing; the view says what is happening.
    @Published private(set) var isRetrying = false
    /// The shell as it was last seen, on show while its page is had anew. Only in memory.
    @Published private(set) var lastLook: UIImage?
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

    init(space: URL, home: URL? = nil, isShell: Bool = false, isRemote: Bool = false, ground: ShellGround? = nil, dataStore: WKWebsiteDataStore, hosts: @escaping () -> SpaceHosts) {
        self.space = space
        self.home = isShell ? ShellAddress.url(space) : home ?? space
        self.hosts = hosts
        self.isShell = isShell
        self.isRemote = isRemote
        self.ground = ground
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
        if isRemote {
            config.userContentController.addUserScript(WKUserScript(source: WeakNetwork.script, injectionTime: .atDocumentStart, forMainFrameOnly: false))
            config.userContentController.add(refusals, name: WeakNetwork.refused)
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
        refusals.told = { [weak self] in self?.wasRefused() }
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
                // The document's first word on it is a default, which its script puts right before anything is drawn.
                guard let self, self.hasContent || self.ground == nil else { return }
                self.takeGround(color)
            }.store(in: &watchers)
            // A page's own wake lock (src/web/voice.ts) is refused when a question came between it and the tap.
            webView.publisher(for: \.microphoneCaptureState).removeDuplicates().sink { [weak self] capture in
                guard let self else { return }
                ScreenAwake.set(capture == .active, for: self.awake)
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
        webView.publisher(for: \.estimatedProgress).sink { [weak self] v in
            self?.progress = v
            // It moves with each piece that comes.
            self?.tries?.hear(at: Self.now)
        }.store(in: &watchers)
    }

    private func takeGround(_ color: UIColor?) {
        guard showsShell, let now = color?.ground, now != ground else { return }
        ground = now
        onGround(now)
    }

    /// Tells the shell's page what it cannot know of this app: whether iOS keeps the microphone from it, asked again
    /// whenever that may have changed, and that it has widgets for the Home Screen.
    func sayClient() {
        guard holdsShell, showsShell else { return }
        let status = AVCaptureDevice.authorizationStatus(for: .audio)
        webView.evaluateJavaScript(ShellPage.microphoneScript(denied: status == .denied || status == .restricted), in: nil, in: .defaultClient)
        if PhoneWidgets.exist { webView.evaluateJavaScript(ShellPage.widgetsScript, in: nil, in: .defaultClient) }
    }

    private static var now: TimeInterval { ProcessInfo.processInfo.systemUptime }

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
        answered()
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
        guard isRemote else { return request() }
        watchTries()
        // A page of the Space before this one has left connections, dead or not.
        if isShell, !Self.asked.insert(space).inserted { requestAnew(after: 0) } else { request() }
    }

    /// Asks for the page once the dead connections are out of its way.
    private func requestAnew(after wait: TimeInterval) {
        nextTry?.cancel()
        nextTry = Task { [weak self] in
            async let cleared: Void? = self?.clearOld()
            try? await Task.sleep(for: .seconds(wait))
            _ = await cleared
            guard !Task.isCancelled, let self, self.tries != nil else { return }
            self.tries?.hear(at: Self.now)
            self.request()
        }
    }

    private func request() {
        // Asked for an address it is already at, WebKit would only move in the page it has.
        if showsShell { webView.reload(); return }
        webView.load(URLRequest(url: pendingPlace.map { ShellAddress.url(space, $0) } ?? lastPlace ?? home))
    }

    /// Follows a load over a network that can swallow answers: a try without a byte for some seconds is given
    /// up with its connection, and the next one goes out on another.
    private func watchTries() {
        tries = PageTries(now: Self.now)
        isRetrying = false
        trying?.cancel()
        trying = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .milliseconds(500))
                guard !Task.isCancelled, let self, var tries = self.tries else { return }
                let verdict = tries.look(at: Self.now)
                self.tries = tries
                switch verdict {
                case .wait: continue
                case .again(let wait): self.tryAgain(after: wait)
                case .giveUp:
                    self.landed()
                    self.webView.stopLoading()
                    return self.lost(.unreachable(URLError(.timedOut).localizedDescription))
                }
            }
        }
    }

    private func tryAgain(after wait: TimeInterval) {
        #if DEBUG
        NSLog("ai-space: %@ try %d", home.host ?? "-", tries?.number ?? 0)
        #endif
        isRetrying = true
        // A half of the page is none, and what is still to come of it hangs too.
        forgetCheck()
        webView.stopLoading()
        requestAnew(after: wait)
    }

    /// The load came to an end, one way or the other.
    private func landed() {
        tries = nil
        trying?.cancel()
        nextTry?.cancel()
        isRetrying = false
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
        landed()
        answered()
        signInWatch?.cancel()
        retry?.cancel()
        slowTimer?.cancel()
        forgetCheck()
        webView.stopLoading()
        isLoading = false
        ScreenAwake.set(false, for: awake)
    }

    func recoverIfFailed() {
        guard started && state.isFailure else { return }
        retries.reset()
        load()
    }

    /// The app is back in front. Over a phone's network every connection from before may be dead without a word:
    /// a load that was on its way begins again, and the page that is there stays and is asked whether the Space
    /// still answers it.
    func cameBack() {
        guard isRemote, started, !state.isFailure else { return recoverIfFailed() }
        if tries != nil || !hasContent { return load() }
        guard holdsShell else { return }
        asks.reset()
        check()
        freeWhenStuck()
    }

    /// WebKit keeps six connections to a host. When they died without a word, all that the page asks waits on
    /// them, the check included, while a new connection would do. So the Space is asked over one of the app's
    /// own; when that is answered and the page still is not, what the page has on its way is given up, and its
    /// dead connections with it. The page itself stays as it is.
    private func freeWhenStuck() {
        guard isRemote, holdsShell, let probe, freeing == nil else { return }
        freeing = Task { [weak self] in
            defer { if !Task.isCancelled { self?.freeing = nil } }
            let asked = Self.now
            async let cleared: Void? = self?.clearOld()
            guard await probe(), !Task.isCancelled else { return }
            // A page that is only slow has twice the time that the app's own request took.
            let due = asked + max(2, 2 * (Self.now - asked))
            _ = await cleared
            try? await Task.sleep(for: .seconds(max(0, due - Self.now)))
            guard !Task.isCancelled, let self, self.holdsShell else { return }
            #if DEBUG
            NSLog("ai-space: %@ lets go of the page's connections", self.home.host ?? "-")
            #endif
            self.forgetCheck()
            self.webView.stopLoading()
            self.tellOnline()
            self.check()
        }
    }

    /// The page was told 401. Whether that is because this device was removed, the app finds out with a request of
    /// its own, whose answer AppModel hears of (`SpaceAPI.onUnpaired`).
    private func wasRefused() {
        guard let probe, asking == nil, state != .unpaired else { return }
        asking = Task { [weak self] in
            _ = await probe()
            // Its other requests are told the same.
            try? await Task.sleep(for: .seconds(3))
            self?.asking = nil
        }
    }

    private func clearOld() async {
        let old = old ?? OldConnections(space: space, dataStore: webView.configuration.websiteDataStore)
        self.old = old
        await old.clear()
    }

    private func answered() {
        freeing?.cancel()
        freeing = nil
    }

    private func tellOnline() {
        webView.callAsyncJavaScript("window.dispatchEvent(new Event('online'))", in: nil, in: .defaultClient)
    }

    /// Keeps a picture of the shell for when iOS has ended its page by the time the app is back.
    func keepLook() {
        guard isRemote, holdsShell, state == .ready, webView.window != nil else { return }
        webView.takeSnapshot(with: nil) { [weak self] picture, _ in
            if let picture { self?.lastLook = picture }
        }
    }

    /// The Space said that it does not know this device: nothing here works until it is let in again.
    func becameUnpaired() {
        guard state != .unpaired else { return }
        landed()
        answered()
        retry?.cancel()
        slowTimer?.cancel()
        forgetCheck()
        unanswered = false
        isLoading = false
        hasContent = true
        lastLook = nil
        state = .unpaired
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
        if showsSpacePage || showsAppPage { tellOnline() }
        guard isRemote, holdsShell else { return }
        if askAgain == nil { check() }
        freeWhenStuck()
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
        webView.callAsyncJavaScript(SpaceCheck.script, arguments: ["path": SpaceCheck.path, "ms": isRemote ? SpaceCheck.shortPatience : SpaceCheck.patience], in: nil, in: .defaultClient) { [weak self] result in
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
            unanswered = asks.tries > (isRemote ? 0 : 2)
            askAgain = Task { [weak self] in
                try? await Task.sleep(for: .seconds(wait))
                if !Task.isCancelled { self?.check() }
            }
            freeWhenStuck()
            return
        }
        answered()
        asks.reset()
        if verdict == .unpaired { return becameUnpaired() }
        unanswered = false
        if verdict == .ready { lastLook = nil }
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
        // Given up for the next try, or by it.
        if tries != nil, (error as NSError).code == NSURLErrorCancelled { return }
        if WeakNetwork.isLost(error), var tries, network() {
            let verdict = tries.over(at: Self.now)
            self.tries = tries
            if case .again(let wait) = verdict { return tryAgain(after: wait) }
        }
        landed()
        isLoading = false
        hasContent = true
        if let s = SpaceCheck.classify(error: error) { lost(s) }
    }

    /// The page asked for did not come. The shell that is still there stays, whoever asked for it anew.
    private func lost(_ why: SpaceState) {
        landed()
        isLoading = false
        hasContent = true
        if holdsShell { return check() }
        forgetCheck()
        unanswered = false
        state = why
        retryLater()
    }

    private func presenter(in window: UIWindow?) -> UIViewController? {
        var top = window?.rootViewController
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
        // In a frame: what the shell's page opens there itself, and what the app in it then asks for.
        let asker = Self.source(of: action)
        let fromShell = showsShell && asker?.isMainFrame == true && asker.flatMap { Self.url(of: $0.securityOrigin) }.map { ConnectionRules.sameOrigin($0, space) } == true
        if let frame = action.targetFrame, !frame.isMainFrame { lent.hear(url, byShell: fromShell, space: space, at: Self.now) }
        // Its remote entry sends a device it does not know to the pairing page, which is the app's to draw.
        if request.isMainFrame, !request.opensNewWindow, SpaceCheck.isPairingPage(url, of: space) {
            decisionHandler(.cancel, preferences)
            return becameUnpaired()
        }
        if redirect(request) { return decisionHandler(.cancel, preferences) }
        // Safari has no session with the app, so its file is had here.
        if request.shouldDownload, showsShell, lent.contains(url), asker.flatMap({ Self.url(of: $0.securityOrigin) }).map({ ConnectionRules.sameOrigin($0, url) }) == true {
            return decisionHandler(.download, preferences)
        }
        switch MobileNavigation.decide(request, hosts: list, space: space) {
        case .allow: decisionHandler(.allow, preferences)
        case .download: decisionHandler(.download, preferences)
        case .cancel: decisionHandler(.cancel, preferences)
        case .openExternally:
            decisionHandler(.cancel, preferences)
            route(url, hosts: list)
        }
    }

    /// The frame a navigation was begun in. WebKit can leave it out, which Swift's `sourceFrame` does not say.
    private static func source(of action: WKNavigationAction) -> WKFrameInfo? { action.value(forKey: "sourceFrame") as? WKFrameInfo }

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
        tries?.hear(at: Self.now)
        // An app's page, or a sign-in, has something to show from here on; the shell has once it has drawn.
        if !showsShell { landed() }
        holdsShell = showsShell
        drewEarly = false
        // Its frames went with the last page.
        lent = LentOrigins()
        sayClient()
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
        landed()
        takeGround(webView.themeColor)
        sayClient()
        // Over a phone's network what the shell reads to fill its page may be a while behind the page.
        if drewEarly || isRemote && holdsShell { return }
        hasContent = true
        check()
    }

    /// The shell counts as there once it has drawn: one picture that hangs does not keep the page back.
    private func awaitShell() {
        let page = checks
        webView.callAsyncJavaScript(Self.shellDrawn, arguments: ["filled": isRemote], in: nil, in: .defaultClient) { [weak self] result in
            guard case .success = result, let self, page == self.checks else { return }
            self.landed()
            self.drewEarly = true
            self.hasContent = true
            self.takeGround(self.webView.themeColor)
            self.sayClient()
            self.check()
        }
    }

    /// Resolves when the page's root (src/web/main.tsx) holds something, and that has been painted. A view that
    /// is not on the screen paints nothing, hence the time limit. `filled` waits for something to read as well.
    private static let shellDrawn = """
    const root = () => document.getElementById("root");
    const drawn = () => root()?.firstElementChild && (!filled || root().innerText.trim());
    if (!drawn()) await new Promise((done) => {
      const o = new MutationObserver(() => { if (drawn()) { o.disconnect(); done(); } });
      o.observe(document, { childList: true, characterData: true, subtree: true });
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
        lent = LentOrigins()
        ScreenAwake.set(false, for: awake)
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

    /// Camera and microphone for the Space's own pages only, and the microphone for an app the shell's page
    /// shows in a frame, which it has asked the person about (src/web/shell/AppMic.tsx); iOS still asks the operator.
    func webView(_ webView: WKWebView, requestMediaCapturePermissionFor origin: WKSecurityOrigin, initiatedByFrame frame: WKFrameInfo,
                 type: WKMediaCaptureType, decisionHandler: @escaping (WKPermissionDecision) -> Void) {
        // Both the page and the frame that asks: a foreign frame inside a Space page gets neither.
        let own = hosts()
        let page = Self.url(of: origin), asking = Self.url(of: frame.securityOrigin)
        let isLent = type == .microphone && showsShell && page.map { ConnectionRules.sameOrigin($0, space) } == true && asking.map(lent.contains) == true
        decisionHandler(page.map(own.contains) == true && (asking.map(own.contains) == true || isLent) ? .prompt : .deny)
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

    /// There is a page that can be asked.
    var mayObject: Bool { hasContent && !state.isFailure }

    /// Whether the page would lose something by being closed, by its own word.
    func objectsToLeaving() async -> Bool {
        guard mayObject else { return false }
        return await Leaving.objects { answer in
            webView.evaluateJavaScript(Leaving.script, in: nil, in: .defaultClient) { said in answer((try? said.get()) as? Bool == true) }
        }
    }

    /// Asks whether to leave such a page; false when there is nobody to ask. The view need not be on the screen.
    func askToLeave(_ title: String, leave: @escaping () -> Void) -> Bool {
        let scene = webView.window?.windowScene ?? UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first { $0.activationState == .foregroundActive }
        guard let presenter = presenter(in: webView.window ?? scene?.keyWindow) else { return false }
        let alert = UIAlertController(title: String(localized: "Leave “\(title)”?"), message: String(localized: "Changes you made there may not be saved."), preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: String(localized: "Stay"), style: .cancel))
        alert.addAction(UIAlertAction(title: String(localized: "Leave"), style: .destructive) { _ in leave() })
        presenter.present(alert, animated: true)
        return true
    }

    /// WebKit must always get its answer, also when nothing can present the dialog.
    private func present(_ alert: UIAlertController, otherwise: () -> Void) {
        if let presenter = presenter(in: webView.window) { presenter.present(alert, animated: true) } else { otherwise() }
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

private extension UIColor {
    var ground: ShellGround? {
        var r: CGFloat = 0, g: CGFloat = 0, b: CGFloat = 0, a: CGFloat = 0
        guard getRed(&r, green: &g, blue: &b, alpha: &a) else { return nil }
        func byte(_ v: CGFloat) -> UInt32 { UInt32((min(max(v, 0), 1) * 255).rounded()) }
        return ShellGround(rgb: byte(r) << 16 | byte(g) << 8 | byte(b))
    }
}

/// The shell's web view, without the bar WebKit puts over the keyboard (previous, next, done). iOS counts
/// that bar as keyboard, and for a while keeps its place, 68 pt of nothing under the page, with no keyboard
/// up: as the keyboard goes, and when the app comes to the front. A drag down or a tap beside the box closes the keyboard.
final class ShellWebView: WKWebView {
    override var inputAccessoryView: UIView? { nil }
}

/// Hears from the page's script (WeakNetwork.script); WebKit holds on to it, so it does not hold the session.
private final class Refusals: NSObject, WKScriptMessageHandler {
    var told: () -> Void = {}
    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) { told() }
}
