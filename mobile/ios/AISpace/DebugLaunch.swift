#if DEBUG
import SwiftUI
import UIKit
import WebKit

/// Launch-time switches for checking screens without touching the device, read from the
/// environment of a debug build only (`simctl launch` and `open --env` can set them):
///   AISPACE_DATA_DIR   keep saved Spaces and screens there instead of the app's own folders
///   AISPACE_NETWORK_FILE the phone's network is what this file says, read again and again: offline, or the
///                      name of a network, so a change of it can be tried where the Mac's cannot be taken away
///   AISPACE_PAIR       a link to connect a phone (docs/remote.md#pairing), as if its code had been scanned
///   AISPACE_CONNECT    add this Space on a first launch
///   AISPACE_TAB        home | panel, settings for Settings over them, or web for the Space's web panel over them
///   AISPACE_SCROLL_Y   scroll the visible native page to this offset for safe-area checks
///   AISPACE_SCROLL_BENCH seconds to drive the visible page up and down, then the pager across,
///                      logging the frames the main thread dropped (see ScrollBench)
///                      and the times the page moved by itself under it
///   AISPACE_SCROLL_SPEED points per second of the bench's vertical sweep (default 2400)
///   AISPACE_SCROLL_RANGE "top,bottom": the offsets the bench's vertical sweep turns at (default the whole page)
///   AISPACE_SCROLL_WATCH 1 logs each frame the visible page moves further than a finger
///                      dragging it would (see ScrollWatch), for scrolling by hand
///   AISPACE_LAYERS     1 logs, five seconds after launch, the layers on show that the render
///                      server draws off screen first (see LayerAudit)
///   AISPACE_SEARCH     the search text on Home
///   AISPACE_CHAT_SEND  with AISPACE_HUB=chat:<agent key>: this message is sent three seconds after launch
///   AISPACE_CHAT_SCRIPT, AISPACE_ORDERS_SCRIPT, AISPACE_DELEGATION_STOP: a scripted walk (DebugScript.swift)
///   AISPACE_CHAT_OPEN  with AISPACE_HUB=chat:<agent key>: this stored session (its sid) is opened three seconds after launch
///   AISPACE_HUB        a page of the Space over the tabs: inbox | tasks | modelUsage | appUsage |
///                      appModels | events | packages | terminal | chat, or chat:<agent key> for one agent
///   AISPACE_TERMINAL_RUN with AISPACE_HUB=terminal: a shell opens on the Space's own machine three seconds
///                      after launch (on the peer AISPACE_TERMINAL_PEER names, when set) and this line
///                      is typed into it two seconds later
///   AISPACE_DESKTOP_CONNECT with AISPACE_HUB=desktop: a session opens on this machine (by name) three
///                      seconds after launch; AISPACE_DESKTOP_POINTER touch | trackpad, AISPACE_DESKTOP_STATS 1
///                      set that machine's remembered choices first, AISPACE_DESKTOP_KEYBOARD 1 raises the keyboard
///   AISPACE_STORE_TAB  with AISPACE_HUB=store: discover | installed | updates; AISPACE_STORE_QUERY its search,
///                      AISPACE_STORE_BATCH 1 turns Batch Install on, AISPACE_STORE_DETAIL an app's details,
///                      AISPACE_STORE_INSTALL an app installed (with its source) three seconds after launch,
///                      AISPACE_STORE_TRUST 1 answering yes to an untrusted publisher on the way
///   AISPACE_ORDERS_VIEW with AISPACE_HUB=orders: topics | board | scheduled | settings | new, the view
///                      it opens on; AISPACE_ORDERS_ARCHIVED 1 the archive; AISPACE_ORDERS_TOPIC a topic (by id)
///                      pushed, AISPACE_ORDERS_DELEGATION one of its delegations over it, AISPACE_ORDERS_RAIL 1
///                      its rail; AISPACE_ORDERS_TEXT words put in the box; AISPACE_ORDERS_SCHEDULE words read
///                      as a schedule three seconds after launch (the proposal, or the form)
///   AISPACE_SHORTCUTS_ACTION with AISPACE_HUB=shortcuts: this action's form opens (by catalogue key),
///                      AISPACE_SHORTCUTS_RUN 1 opens the newest recent run's card instead
///   AISPACE_COMMAND    the text of universal search on the first screen
///   AISPACE_ADD_APP    new | link: the add-app dialog over the first screen
///   AISPACE_UNINSTALL  an app's catalogue ref: its tile's uninstall comes up; AISPACE_UNINSTALL_RUN 1 confirms it
///   AISPACE_OPEN_URL   an aispace:// link, handled as if another app had opened it
///   AISPACE_SETTINGS_SECTION a section of Settings (general … account) pushed on its page,
///                      AISPACE_SETTINGS_PAGE a page of the Space (tasks, appModels, …) pushed after it
///   AISPACE_SCREEN     the screen on show on the Panel tab, by id
///   AISPACE_EDIT_SCREEN 1 opens the sheet that rearranges that screen
///   AISPACE_SCREEN_MENU 1 opens the actions a long press on a screen brings up
///   AISPACE_SIGN_OUT   1 signs the selected Space out after the screen is up
///   AISPACE_LOG_EXTERNAL 1 logs the addresses that would go to Safari instead of opening them
///   AISPACE_APP_MENU   1 expands the app browser menu for layout checks
///   AISPACE_PAGE_JS    a script to run in the open app page, else in the Space's shell, three seconds after launch
///   AISPACE_STYLE      light | dark, whatever the system uses
///   AISPACE_THEME      a theme's id, for this launch only
///   AISPACE_SNAPSHOT_BARE 1 leaves the pages' own content out of that PNG, to see what is drawn over them
///   AISPACE_SNAPSHOT   write a PNG of the window there after AISPACE_SNAPSHOT_DELAY seconds, then quit
enum DebugLaunch {
    @MainActor private static var applied = false

    @MainActor private static var paired = false

    /// The link of AISPACE_PAIR, once.
    @MainActor static func pairing() -> String? {
        defer { paired = true }
        return paired ? nil : ProcessInfo.processInfo.environment["AISPACE_PAIR"]
    }

    /// The App Store's switches: its tab, search, Batch Install, an app's details, an install.
    @MainActor private static func applyStore(_ env: [String: String], to model: AppModel) {
        guard let c = model.selected else { return }
        let store = model.appStore(for: c)
        if let tab = env["AISPACE_STORE_TAB"].flatMap(StoreTab.init(rawValue:)) { store.tab = tab }
        if let q = env["AISPACE_STORE_QUERY"] { store.query = q }
        if let app = env["AISPACE_STORE_DETAIL"] { DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) { store.detail = app } }
        if env["AISPACE_STORE_BATCH"] == "1" {
            DispatchQueue.main.asyncAfter(deadline: .now() + 2.5) {
                store.selecting = true
                if let first = store.view?.apps.first(where: { $0.state == .available }) { store.picked = [first.name] }
            }
        }
        if let app = env["AISPACE_STORE_INSTALL"] {
            DispatchQueue.main.asyncAfter(deadline: .now() + 3) { Task { await store.install(app, StoreRequest(withSource: true)) } }
            if env["AISPACE_STORE_TRUST"] == "1" {
                func answer(tries: Int) {
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) {
                        if store.askTrust != nil { store.answer(true) } else if tries < 240 { answer(tries: tries + 1) }
                    }
                }
                answer(tries: 0)
            }
        }
    }

    /// What the Orders page opens on at launch.
    @MainActor private static func applyOrders(_ env: [String: String], to model: AppModel) {
        guard let c = model.selected else { return }
        let store = model.orders(for: c)
        if env["AISPACE_ORDERS_ARCHIVED"] == "1" { store.archived = true }
        switch env["AISPACE_ORDERS_VIEW"] {
        case "board": store.page = .board
        case "scheduled": store.page = .scheduled
        case "settings": store.path = [.settings]
        case "new": store.path = [.newOrder]
        default: break
        }
        if let topic = env["AISPACE_ORDERS_TOPIC"].flatMap(Int.init) {
            store.path = [.topic(topic)]
            if let d = env["AISPACE_ORDERS_DELEGATION"].flatMap(Int.init) { store.path.append(.delegation(topic: topic, delegation: d)) }
            if env["AISPACE_ORDERS_RAIL"] == "1" { DispatchQueue.main.asyncAfter(deadline: .now() + 2) { store.showRail = true } }
        }
        if let text = env["AISPACE_ORDERS_TEXT"] {
            let topic = env["AISPACE_ORDERS_TOPIC"].flatMap(Int.init)
            DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) { store.setText(text, topic.flatMap(store.topic)) }
        }
        if let script = env["AISPACE_ORDERS_SCRIPT"] {
            DispatchQueue.main.asyncAfter(deadline: .now() + 3) { Task { await DebugScript.orders(script, store) } }
        }
        if let words = env["AISPACE_ORDERS_SCHEDULE"] {
            store.page = .scheduled
            store.scheduleWords = words
            DispatchQueue.main.asyncAfter(deadline: .now() + 3) { Task { await store.propose() } }
        }
    }

    /// What a page of the Space reads at launch, for the Shortcuts page: which form or card opens.
    @MainActor static func applyShortcuts(to store: ShortcutsStore) {
        let env = ProcessInfo.processInfo.environment
        guard env["AISPACE_HUB"] == "shortcuts", store.selected == nil, store.openRun == nil else { return }
        if let key = env["AISPACE_SHORTCUTS_ACTION"] { store.selected = key }
        if env["AISPACE_SHORTCUTS_RUN"] == "1" { store.openRun = store.runs.first?.id }
    }

    /// Universal search's text on the first screen.
    static var command: String? { ProcessInfo.processInfo.environment["AISPACE_COMMAND"] }

    @MainActor static func apply(to model: AppModel) {
        guard !applied else { return }
        applied = true
        let env = ProcessInfo.processInfo.environment
        if let address = env["AISPACE_CONNECT"], model.store.connections.isEmpty, let url = try? ConnectionRules.normalize(address) {
            model.add(name: env["AISPACE_CONNECT_NAME"] ?? "", url: url)
        }
        if env["AISPACE_PAIR"] != nil, !model.store.connections.isEmpty { model.showingAdd = true }
        if let screen = env["AISPACE_SCREEN"] {
            model.pagerID = screen
            if env["AISPACE_EDIT_SCREEN"] == "1" { model.editingScreen = screen }
        }
        if env["AISPACE_SCREEN_MENU"] == "1" { model.showingScreenMenu = true }
        if let theme = env["AISPACE_THEME"] {
            // Drawn in it without keeping it: the saved choice is the operator's.
            let saved = UserDefaults.standard.string(forKey: "theme")
            model.themeID = theme
            UserDefaults.standard.set(saved, forKey: "theme")
        }
        if let text = env["AISPACE_SEARCH"] { model.query = text }
        if let message = env["AISPACE_CHAT_SEND"], let key = env["AISPACE_HUB"].flatMap({ $0.hasPrefix("chat:") ? String($0.dropFirst(5)) : nil }) {
            DispatchQueue.main.asyncAfter(deadline: .now() + 3) {
                guard let c = model.selected, let agent = model.loader(for: c).catalogue?.agent(key),
                      let base = ChatRoute.base(ref: agent.ref, peer: agent.peer) else { return }
                let chat = model.chat(for: c, base: base)
                chat.draft = message
                chat.send()
            }
        }
        if let script = env["AISPACE_CHAT_SCRIPT"], let key = env["AISPACE_HUB"].flatMap({ $0.hasPrefix("chat:") ? String($0.dropFirst(5)) : nil }) {
            DispatchQueue.main.asyncAfter(deadline: .now() + 4) {
                guard let c = model.selected, let agent = model.loader(for: c).catalogue?.agent(key),
                      let base = ChatRoute.base(ref: agent.ref, peer: agent.peer) else { return }
                Task { await DebugScript.chat(script, model.chat(for: c, base: base)) }
            }
        }
        if let sid = env["AISPACE_CHAT_OPEN"], let key = env["AISPACE_HUB"].flatMap({ $0.hasPrefix("chat:") ? String($0.dropFirst(5)) : nil }) {
            DispatchQueue.main.asyncAfter(deadline: .now() + 3) {
                guard let c = model.selected, let agent = model.loader(for: c).catalogue?.agent(key),
                      let base = ChatRoute.base(ref: agent.ref, peer: agent.peer) else { return }
                Task { await model.chat(for: c, base: base).open(ChatSessionInfo(sid: sid)) }
            }
        }
        if let line = env["AISPACE_TERMINAL_RUN"], env["AISPACE_HUB"] == "terminal" {
            // The machines come with the page's first read; a first launch can take a few seconds to get there.
            func open(tries: Int) {
                DispatchQueue.main.asyncAfter(deadline: .now() + (tries == 0 ? 3 : 1)) {
                    guard let c = model.selected,
                          let machine = model.terminal(for: c).machines.first(where: { $0.peer == env["AISPACE_TERMINAL_PEER"] }) else {
                        return tries < 10 ? open(tries: tries + 1) : NSLog("ai-space: no such terminal machine")
                    }
                    let terminal = model.terminal(for: c)
                    terminal.open(on: machine)
                    DispatchQueue.main.asyncAfter(deadline: .now() + 2) { terminal.currentTab?.type(line) }
                }
            }
            open(tries: 0)
        }
        if let name = env["AISPACE_DESKTOP_CONNECT"], env["AISPACE_HUB"] == "desktop" {
            func open(tries: Int) {
                DispatchQueue.main.asyncAfter(deadline: .now() + (tries == 0 ? 3 : 1)) {
                    guard let c = model.selected else { return }
                    let desktop = model.desktop(for: c)
                    guard desktop.view(name) != nil else {
                        return tries < 10 ? open(tries: tries + 1) : NSLog("ai-space: no such desktop machine")
                    }
                    desktop.editPrefs(name) { p in
                        if let m = env["AISPACE_DESKTOP_POINTER"].flatMap(DesktopPointerMode.init(rawValue:)) { p.pointer = m }
                        if env["AISPACE_DESKTOP_STATS"] == "1" { p.stats = true }
                    }
                    Task {
                        await desktop.connect(name)
                        if env["AISPACE_DESKTOP_KEYBOARD"] == "1" {
                            try? await Task.sleep(nanoseconds: 2_000_000_000)
                            desktop.keyboardUp = true
                        }
                    }
                }
            }
            open(tries: 0)
        }
        if env["AISPACE_HUB"] == "store" { applyStore(env, to: model) }
        if env["AISPACE_HUB"] == "orders" { applyOrders(env, to: model) }
        if let mode = env["AISPACE_ADD_APP"] {
            DispatchQueue.main.asyncAfter(deadline: .now() + 2) {
                guard let c = model.selected else { return }
                model.addApp(to: model.screens.screens(c.id).first?.id ?? Screens.home, in: c)
                model.addingApp?.mode = mode == "link" ? .link : .new
            }
        }
        if let ref = env["AISPACE_UNINSTALL"] {
            func open(tries: Int) {
                DispatchQueue.main.asyncAfter(deadline: .now() + 1) {
                    guard let c = model.selected, let entry = model.loader(for: c).catalogue?.apps.first(where: { $0.ref == ref }) else {
                        return tries < 10 ? open(tries: tries + 1) : NSLog("ai-space: no such app to uninstall")
                    }
                    model.uninstall(entry, in: c)
                    if env["AISPACE_UNINSTALL_RUN"] == "1", let job = model.uninstalling {
                        DispatchQueue.main.asyncAfter(deadline: .now() + 2) { Task { if await job.run() { model.uninstalled(in: c) } } }
                    }
                }
            }
            open(tries: 0)
        }
        if let hub = env["AISPACE_HUB"] {
            let pages: [String: HubPage] = ["inbox": .inbox, "tasks": .tasks, "modelUsage": .modelUsage, "appUsage": .appUsage,
                                            "appModels": .appModels, "events": .events, "packages": .packages, "terminal": .terminal, "desktop": .desktop, "store": .store, "shortcuts": .shortcuts, "orders": .orders, "chat": .chat(agent: nil)]
            model.hubPage = hub.hasPrefix("chat:") ? .chat(agent: String(hub.dropFirst(5))) : pages[hub]
        }
        switch env["AISPACE_TAB"] {
        case "home": model.tab = .home
        case "panel": model.tab = .panel
        case "settings": model.showingSettings = true
        case "web": model.openWebPanel()
        default: break
        }
        if env["AISPACE_LOG_EXTERNAL"] == "1" {
            model.openInBrowser = { NSLog("ai-space: to the browser %@", $0.absoluteString) }
        }
        if let js = env["AISPACE_PAGE_JS"] {
            DispatchQueue.main.asyncAfter(deadline: .now() + 3) {
                (model.page?.session ?? model.selected.map(model.shell(for:)))?.webView.evaluateJavaScript(js) { _, error in
                    if let error { NSLog("ai-space: page script failed: %@", error.localizedDescription) }
                }
            }
        }
        if let text = env["AISPACE_OPEN_URL"], let url = URL(string: text) { model.handle(url) }
        if env["AISPACE_SIGN_OUT"] == "1", let c = model.selected {
            DispatchQueue.main.asyncAfter(deadline: .now() + 2) { model.signOut(c) }
        }
        if let style = env["AISPACE_STYLE"] {
            for window in UIApplication.shared.connectedScenes.compactMap({ $0 as? UIWindowScene }).flatMap(\.windows) {
                window.overrideUserInterfaceStyle = style == "dark" ? .dark : .light
            }
        }
        if let offset = env["AISPACE_SCROLL_Y"].flatMap(Double.init) {
            DispatchQueue.main.asyncAfter(deadline: .now() + 3) {
                let windows = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.flatMap(\.windows)
                for window in windows {
                    scrollVisiblePage(in: window, window: window, offset: CGFloat(offset))
                }
            }
        }
        if let seconds = env["AISPACE_SCROLL_BENCH"].flatMap(Double.init) {
            DispatchQueue.main.asyncAfter(deadline: .now() + 4) { ScrollBench.run(seconds: seconds) }
        }
        if env["AISPACE_SCROLL_WATCH"] == "1" {
            DispatchQueue.main.asyncAfter(deadline: .now() + 2) { ScrollWatch.start() }
        }
        if env["AISPACE_LAYERS"] == "1" {
            DispatchQueue.main.asyncAfter(deadline: .now() + 5) { LayerAudit.log() }
        }
        if let path = env["AISPACE_SNAPSHOT"] {
            let delay = Double(env["AISPACE_SNAPSHOT_DELAY"] ?? "") ?? 5
            DispatchQueue.main.asyncAfter(deadline: .now() + delay) {
                Task { @MainActor in
                    await snapshot(to: URL(fileURLWithPath: path))
                    exit(0)
                }
            }
        }
    }

    /// The pages Settings opens on, from AISPACE_SETTINGS_SECTION and AISPACE_SETTINGS_PAGE.
    @MainActor static func settingsPath(_ path: inout NavigationPath) {
        let env = ProcessInfo.processInfo.environment
        guard path.isEmpty, let section = env["AISPACE_SETTINGS_SECTION"].flatMap(SettingsSection.init(rawValue:)) else { return }
        path.append(section)
        let pages: [String: HubPage] = ["inbox": .inbox, "tasks": .tasks, "modelUsage": .modelUsage, "appUsage": .appUsage,
                                        "appModels": .appModels, "events": .events, "packages": .packages, "terminal": .terminal, "desktop": .desktop, "store": .store, "shortcuts": .shortcuts, "orders": .orders, "chat": .chat(agent: nil)]
        if let page = env["AISPACE_SETTINGS_PAGE"].flatMap({ pages[$0] }) { path.append(page) }
    }

    @MainActor private static func scrollVisiblePage(in view: UIView, window: UIWindow, offset: CGFloat) {
        if let scroll = view as? UIScrollView,
           scroll.contentSize.height > scroll.bounds.height + 100,
           scroll.bounds.height > 200,
           window.bounds.contains(scroll.convert(CGPoint(x: scroll.bounds.midX, y: scroll.bounds.midY), to: window)) {
            let maximum = scroll.contentSize.height - scroll.bounds.height + scroll.adjustedContentInset.bottom
            scroll.setContentOffset(CGPoint(x: scroll.contentOffset.x, y: min(maximum, offset)), animated: false)
        }
        for child in view.subviews { scrollVisiblePage(in: child, window: window, offset: offset) }
    }

    /// The window as drawn, with each web view's own snapshot laid over its frame (a web view's
    /// content is composited out of process and is missing from the window's drawing).
    @MainActor private static func snapshot(to file: URL) async {
        let windows = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.flatMap(\.windows)
        guard let window = windows.first(where: \.isKeyWindow) ?? windows.first else { return }
        var webShots: [(CGRect, UIImage)] = []
        for web in webViews(in: window) where web.alpha > 0.5 && !web.isHidden && web.bounds.width > 100 {
            let frame = web.convert(web.bounds, to: window)
            NSLog("ai-space: page %@ back=%d loading=%d", web.url?.absoluteString ?? "-", web.canGoBack ? 1 : 0, web.isLoading ? 1 : 0)
            if let image = await shot(of: web) { webShots.append((frame, image)) }
        }
        let image = UIGraphicsImageRenderer(bounds: window.bounds).image { _ in
            for w in windows.sorted(by: { $0.windowLevel < $1.windowLevel }) {
                w.drawHierarchy(in: w.bounds, afterScreenUpdates: true)
            }
            // The shots cover whatever the app draws over a page; AISPACE_SNAPSHOT_BARE=1 leaves them out.
            if ProcessInfo.processInfo.environment["AISPACE_SNAPSHOT_BARE"] != "1" {
                for (frame, shot) in webShots { shot.draw(in: frame) }
            }
            // A sheet's own drawing is missing from its window's; it goes over the page it covers.
            var over = window.rootViewController?.presentedViewController
            while let sheet = over {
                if sheet.sheetPresentationController != nil, let view = sheet.view, !sheet.isBeingDismissed {
                    view.drawHierarchy(in: view.convert(view.bounds, to: window), afterScreenUpdates: true)
                }
                over = sheet.presentedViewController
            }
        }
        try? FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
        try? image.pngData()?.write(to: file)
        NSLog("ai-space: snapshot %@", file.path)
    }

    /// A web view in a window that is not on screen may never answer; give up after a while.
    @MainActor private static func shot(of web: WKWebView) async -> UIImage? {
        await withCheckedContinuation { continuation in
            var done = false
            let finish: (UIImage?) -> Void = { image in
                guard !done else { return }
                done = true
                continuation.resume(returning: image)
            }
            web.takeSnapshot(with: nil) { image, _ in finish(image) }
            DispatchQueue.main.asyncAfter(deadline: .now() + 4) { finish(nil) }
        }
    }

    @MainActor private static func webViews(in view: UIView) -> [WKWebView] {
        var out: [WKWebView] = []
        if let web = view as? WKWebView { out.append(web) }
        for sub in view.subviews { out += webViews(in: sub) }
        // A presented controller's views live in the same window, under its transition view.
        return out
    }
}

/// Counts the layers inside the window's bounds that cost the render server a pass of their own
/// on every frame they move: a shadow without a path, a mask, a filter, a backdrop, a group
/// drawn at an opacity. The count per kind, with the classes behind it, tells what to look at
/// before a recording does.
@MainActor
enum LayerAudit {
    static func log() {
        let windows = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.flatMap(\.windows)
        guard let window = windows.first(where: \.isKeyWindow) ?? windows.first else { return }
        var total = 0
        var tally: [String: Int] = [:]
        walk(window.layer, in: window, total: &total, tally: &tally)
        NSLog("ai-space: layers on show %d", total)
        for (kind, count) in tally.sorted(by: { $0.value > $1.value }) { NSLog("ai-space: layers %d %@", count, kind) }
    }

    private static func walk(_ layer: CALayer, in window: UIWindow, total: inout Int, tally: inout [String: Int]) {
        guard !layer.isHidden, layer.opacity > 0 else { return }
        let frame = layer.convert(layer.bounds, to: window.layer)
        if frame.intersects(window.bounds) || layer.bounds.isEmpty {
            total += 1
            let name = String(describing: type(of: layer))
            let size = "\(Int(layer.bounds.width))x\(Int(layer.bounds.height))"
            var kinds: [String] = []
            if layer.shadowOpacity > 0, layer.shadowPath == nil { kinds.append("shadow without a path") }
            if layer.mask != nil { kinds.append("mask") }
            if !(layer.filters ?? []).isEmpty { kinds.append("filters") }
            if layer.compositingFilter != nil { kinds.append("compositing filter") }
            if name.contains("Backdrop") { kinds.append("backdrop") }
            if layer.opacity < 1, layer.allowsGroupOpacity, !(layer.sublayers ?? []).isEmpty { kinds.append("group opacity") }
            if layer.masksToBounds, layer.cornerRadius > 0, !(layer.sublayers ?? []).isEmpty { kinds.append("rounded clip of sublayers") }
            if layer.shouldRasterize { kinds.append("rasterized") }
            for kind in kinds { tally["\(kind): \(name) \(size)", default: 0] += 1 }
        }
        for child in layer.sublayers ?? [] { walk(child, in: window, total: &total, tally: &tally) }
        if let mask = layer.mask { walk(mask, in: window, total: &total, tally: &tally) }
    }
}

/// Watches the page on show while a finger scrolls it: a frame where the content moved more than
/// 40 pt, or its height changed, is logged with the offset, the height and whether a finger was on it.
@MainActor
final class ScrollWatch: NSObject {
    private static var running: ScrollWatch?
    private var link: CADisplayLink?
    private var lastY: CGFloat?
    private var lastHeight: CGFloat?

    static func start() {
        guard running == nil else { return }
        let watch = ScrollWatch()
        running = watch
        let link = CADisplayLink(target: watch, selector: #selector(tick))
        link.add(to: .main, forMode: .common)
        watch.link = link
    }

    private func pages(in view: UIView) -> [UIScrollView] {
        ((view as? UIScrollView).map { [$0] } ?? []) + view.subviews.flatMap(pages)
    }

    @objc private func tick(_ link: CADisplayLink) {
        let windows = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.flatMap(\.windows)
        guard let window = windows.first(where: \.isKeyWindow),
              let page = pages(in: window).first(where: { $0.contentSize.height > $0.bounds.height + 100 && $0.bounds.height > 200
                  && window.bounds.contains($0.convert(CGPoint(x: $0.bounds.midX, y: $0.bounds.midY), to: window)) })
        else { lastY = nil; return }
        let y = page.contentOffset.y, height = page.contentSize.height
        if let lastY, let lastHeight, abs(y - lastY) > 40 || abs(height - lastHeight) > 0.5 {
            NSLog("ai-space: scroll watch y=%.0f -> %.0f height %.0f -> %.0f tracking=%d", lastY, y, lastHeight, height, page.isTracking ? 1 : 0)
        }
        lastY = y; lastHeight = height
    }
}

/// Scrolls the launcher by itself, as a finger would move it, so a profiler can be pointed at
/// the device without anyone touching it: the visible page up and down for the first half of
/// the time, then the pager from page to page. What it logs is the main thread's part only
/// (a late display link); frames the render server drops show in Instruments' Animation Hitches.
@MainActor
final class ScrollBench: NSObject {
    private static var running: ScrollBench?
    /// Points per second of the vertical sweep, about a brisk flick; AISPACE_SCROLL_SPEED sets another.
    private static let range: (CGFloat, CGFloat)? = ProcessInfo.processInfo.environment["AISPACE_SCROLL_RANGE"].flatMap { text in
        let parts = text.split(separator: ",").compactMap { Double($0) }
        return parts.count == 2 ? (CGFloat(parts[0]), CGFloat(parts[1])) : nil
    }
    private static let speed = ProcessInfo.processInfo.environment["AISPACE_SCROLL_SPEED"].flatMap(Double.init).map { CGFloat($0) } ?? 2400

    private let seconds: Double
    private var link: CADisplayLink?
    private var started: CFTimeInterval = 0
    private var last: CFTimeInterval = 0
    private struct Tally {
        var frames = 0, late = 0
        var lateTime: CFTimeInterval = 0, worst: CFTimeInterval = 0
    }
    private var vertical = Tally(), paging = Tally()
    private var direction: CGFloat = 1
    private var nextPage: CFTimeInterval = 0
    private var pageStep = 1
    private weak var page: UIScrollView?
    /// The offset the bench last set. Found elsewhere on the next frame, it is SwiftUI moving the
    /// content by itself: a lazy row came back at another height than the one it stood in for.
    private var placed: CGFloat?
    private var jumps = 0, worstJump: CGFloat = 0

    static func run(seconds: Double) {
        guard running == nil else { return }
        let bench = ScrollBench(seconds: seconds)
        running = bench
        bench.start()
    }

    private init(seconds: Double) { self.seconds = seconds }

    private func start() {
        let link = CADisplayLink(target: self, selector: #selector(tick))
        link.preferredFrameRateRange = CAFrameRateRange(minimum: 80, maximum: 120, preferred: 120)
        link.add(to: .main, forMode: .common)
        self.link = link
    }

    private var window: UIWindow? {
        let windows = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.flatMap(\.windows)
        return windows.first(where: \.isKeyWindow) ?? windows.first
    }

    private func scrollViews(in view: UIView) -> [UIScrollView] {
        ((view as? UIScrollView).map { [$0] } ?? []) + view.subviews.flatMap(scrollViews)
    }

    private func onShow(_ scroll: UIScrollView, in window: UIWindow) -> Bool {
        scroll.bounds.height > 200 && window.bounds.contains(scroll.convert(CGPoint(x: scroll.bounds.midX, y: scroll.bounds.midY), to: window))
    }

    private func count(_ gap: CFTimeInterval, expected: CFTimeInterval, in tally: inout Tally) {
        tally.frames += 1
        guard gap > expected * 1.5 else { return }
        tally.late += 1
        tally.lateTime += gap - expected
        tally.worst = max(tally.worst, gap)
    }

    @objc private func tick(_ link: CADisplayLink) {
        guard let window else { return }
        let now = link.timestamp
        if started == 0 { started = now; last = now; return }
        let gap = now - last
        last = now
        // A frame that came more than half an interval late is one the main thread missed.
        if now - started < seconds / 2 { count(gap, expected: link.duration, in: &vertical) } else { count(gap, expected: link.duration, in: &paging) }
        let elapsed = now - started
        if elapsed >= seconds { return finish(link) }
        if elapsed < seconds / 2 {
            // Looked up once: walking the window on every frame would be the bench's own cost.
            if page == nil { page = scrollViews(in: window).first { $0.contentSize.height > $0.bounds.height + 100 && onShow($0, in: window) } }
            guard let page else { return }
            if let placed, abs(page.contentOffset.y - placed) > 0.5 {
                jumps += 1
                worstJump = max(worstJump, abs(page.contentOffset.y - placed))
                NSLog("ai-space: scroll bench jump at y=%.0f by %.1f h=%.0f top=%.0f", placed, page.contentOffset.y - placed, page.contentSize.height, page.adjustedContentInset.top)
            }
            var top = -page.adjustedContentInset.top
            var bottom = page.contentSize.height - page.bounds.height + page.adjustedContentInset.bottom
            if let range = Self.range { top = max(top, range.0); bottom = min(bottom, range.1) }
            var y = page.contentOffset.y + direction * Self.speed * CGFloat(gap)
            if y >= bottom { y = bottom; direction = -1 }
            if y <= top { y = top; direction = 1 }
            page.setContentOffset(CGPoint(x: page.contentOffset.x, y: y), animated: false)
            placed = page.contentOffset.y
        } else if now >= nextPage {
            guard let pager = scrollViews(in: window).first(where: { $0.contentSize.width > $0.bounds.width * 1.5 && onShow($0, in: window) }) else { return }
            nextPage = now + 0.7
            let width = pager.bounds.width
            let count = Int((pager.contentSize.width / width).rounded())
            var index = Int((pager.contentOffset.x / width).rounded()) + pageStep
            if index >= count || index < 0 { pageStep = -pageStep; index += 2 * pageStep }
            pager.setContentOffset(CGPoint(x: CGFloat(index) * width, y: pager.contentOffset.y), animated: true)
        }
    }

    private func finish(_ link: CADisplayLink) {
        link.invalidate()
        for (name, tally) in [("vertical", vertical), ("paging", paging)] {
            NSLog("ai-space: scroll bench %@ frames=%d late=%d lateMs=%.0f worstMs=%.1f", name, tally.frames, tally.late, tally.lateTime * 1000, tally.worst * 1000)
        }
        NSLog("ai-space: scroll bench jumps=%d worstJump=%.1f", jumps, worstJump)
        Self.running = nil
    }
}
#endif
