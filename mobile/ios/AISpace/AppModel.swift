import Combine
import SwiftUI
import UIKit
import WebKit

/// Home is everything the Space has; Panel is this phone's screens. Settings is not a page of
/// them: as on the panel, it is a tile that opens over them (`showingSettings`).
enum MainTab: Hashable {
    case home, panel
}

/// How the app is drawn on this phone, whatever the panel in a browser is set to.
enum Appearance: String, CaseIterable {
    case system, light, dark
}

/// The pages the app swipes through, left to right: Home, then each screen. A screen's page is
/// its id; Home's is not a screen id (those are letters, digits, - and _ only).
enum Pager {
    static let home = "#home"
}

/// The page on show in the pager, as an object of its own. A published property of AppModel
/// would make every view that observes the model, each page of the pager among them, evaluate
/// again in the middle of a swipe, when the page under the finger changes.
@MainActor
final class PagerPosition: ObservableObject {
    @Published var id = Screens.home {
        didSet {
            if id != Pager.home { lastScreenID = id }
        }
    }
    var lastScreenID = Screens.home
}

/// An app's page on show over the tabs.
struct OpenPage: Identifiable {
    let id = UUID()
    /// The catalogue entry it was opened from, when there is one (for the pin to the home screen).
    let key: String?
    let title: String
    let connection: UUID
    let session: WebSession
    /// The launcher page from which this tab was created.
    let originPage: String

    /// The page's own title for a tab that was opened by its address alone.
    @MainActor var shownTitle: String {
        if !title.isEmpty { return title }
        return session.pageTitle.isEmpty ? session.home.host ?? session.home.absoluteString : session.pageTitle
    }
}

/// The app's state: saved Spaces, the catalogue, web sessions and screens of each, and what is
/// on show. Leaving a Space keeps its sign-in; signing out or removing it discards it. Leaving a Space keeps its sign-in; signing out or removing it discards it.
@MainActor
final class AppModel: ObservableObject {
    let store: ConnectionStore
    let screens: ScreenStore
    private let cache = CatalogueCache(directory: AppPaths.caches)

    @Published private(set) var selectedID: UUID? {
        didSet { if usageActive && oldValue != selectedID { setUsageActive(true, restart: true) } }
    }
    /// Where the pager stands, observed by the pager alone (PagerPosition).
    let pager = PagerPosition()
    /// The page on show: `Pager.home` or a screen's id. The app opens on the
    /// first screen of the panel; the library is one swipe to its left.
    var pagerID: String {
        get { pager.id }
        set {
            pager.id = newValue
        }
    }
    /// This phone's own display choices, kept in the app's defaults.
    @Published var appearance = Appearance(rawValue: UserDefaults.standard.string(forKey: "appearance") ?? "") ?? .system {
        didSet { UserDefaults.standard.set(appearance.rawValue, forKey: "appearance") }
    }
    /// The mode of what the app draws itself; over the shell it is the page's (ShellView).
    var colorScheme: ColorScheme? { appearance == .system ? nil : (appearance == .dark ? .dark : .light) }
    /// The theme this phone is drawn in, by the id of one of the panel's presets.
    /// A phone that stored nothing gets Window Light, as a browser does (DEFAULT_PRESET_ID).
    @Published var themeID = UserDefaults.standard.string(forKey: "theme") ?? ThemePreset.defaultID {
        didSet {
            UserDefaults.standard.set(themeID, forKey: "theme")
            applyTheme()
        }
    }
    /// The adjustments on top of the preset, per light/dark mode, in the panel's format (ThemePrefs).
    @Published var themeOverrides = AppModel.storedOverrides() {
        didSet {
            UserDefaults.standard.set(ThemeFile.store(themePrefs), forKey: "themeOverrides")
            applyTheme()
        }
    }

    private static func storedOverrides() -> ThemePrefs {
        ThemeFile.restore(UserDefaults.standard.data(forKey: "themeOverrides"), mode: "system", presetId: "")
    }

    /// The whole appearance as the panel's file has it.
    var themePrefs: ThemePrefs {
        var p = themeOverrides
        p.mode = appearance.rawValue
        p.presetId = ThemePreset.named(themeID).id
        return p
    }

    /// Draws the views again in the theme with its adjustments; `themeKey` changes with it.
    func applyTheme() {
        Theme.current = ThemePreset.named(themeID).applying(themeOverrides)
    }

    /// What RootView is rebuilt on: the preset and its adjustments.
    var themeKey: String { "\(themeID)|\(ThemeFile.export(themeOverrides))" }

    /// Takes an imported file: its mode, its preset and its adjustments, at once.
    func takeTheme(_ prefs: ThemePrefs) {
        appearance = Appearance(rawValue: prefs.mode) ?? .system
        var o = prefs
        o.mode = "system"
        o.presetId = ""
        themeOverrides = o
        themeID = prefs.presetId
    }
    @Published var showsWidgets = !UserDefaults.standard.bool(forKey: "hidesWidgets") {
        didSet { UserDefaults.standard.set(!showsWidgets, forKey: "hidesWidgets") }
    }
    /// The desk pet along the bottom of the pages (docs/app-spec.md#space-mood), and how big it is.
    @Published var showsPet = !UserDefaults.standard.bool(forKey: "hidesPet") {
        didSet { UserDefaults.standard.set(!showsPet, forKey: "hidesPet") }
    }
    /// What voice input is transcribed in (VoiceLanguage): "" the app's language, "auto" detect, or a code.
    @Published var voiceLanguage = UserDefaults.standard.string(forKey: VoiceLanguage.defaultsKey) ?? VoiceLanguage.sameAsApp {
        didSet { UserDefaults.standard.set(voiceLanguage, forKey: VoiceLanguage.defaultsKey) }
    }
    @Published var petSize = PetSize(rawValue: UserDefaults.standard.string(forKey: "petSize") ?? "") ?? .medium {
        didSet { UserDefaults.standard.set(petSize.rawValue, forKey: "petSize") }
    }
    /// The actions on the screens, asked for by a long press on a screen.
    @Published var showingScreenMenu = false
    @Published var query = ""
    /// The screen the Panel tab opens on: the one last shown. Not published, as the page on
    /// show is not: it changes with every swipe, and the views read it only when acted on.
    private(set) var homePage: String {
        get { pager.lastScreenID }
        set { pager.lastScreenID = newValue }
    }
    /// The sheet over the shell: the saved Spaces and what the phone keeps for itself.
    @Published var showingSpaces = false
    /// What comes up once that sheet has gone.
    private var afterSpaces: (() -> Void)?
    /// The Space's web panel over the tabs: the sign-in, package installs and what the app does not draw.
    @Published var showingWebPanel = false { didSet { deviceUsage.refresh() } }
    /// A page of the Space drawn by the app, over the tabs.
    @Published var hubPage: HubPage? { didSet { deviceUsage.refresh() } }
    /// The screen whose entries are being rearranged, in a sheet.
    @Published var editingScreen: String?
    @Published var confirmingDeleteScreen = false
    @Published var confirmingResetScreens = false
    @Published var page: OpenPage? { didSet { deviceUsage.refresh() } }
    /// Retained web pages, isolated by Space; returning home does not close a tab.
    @Published private(set) var appTabs: [OpenPage] = []
    /// Tabs whose pages are being asked whether they may go.
    private var closing = Set<UUID>()
    @Published var showingAdd = false
    /// Settings over the pages, opened from its tile as the panel opens it (App.tsx openSettings).
    @Published var showingSettings = false {
        didSet { if !showingSettings { settingsPath = NavigationPath() } }
    }
    /// Where Settings stands (a section, a page in it), kept here so a theme picked in it, which
    /// draws every view again, brings Settings back where it was.
    @Published var settingsPath = NavigationPath()
    @Published var confirmingSignOut = false
    /// Set when the web panel was opened to sign in, so a finished sign-in closes it again.
    private var closeWebPanelAfterSignIn = false
    /// A link that arrived before the catalogue of the Space it was opened in did.
    private var pendingLink: (link: DeepLink, connection: UUID)?

    /// Hands an address to the system browser; every way out of the app goes through here.
    var openInBrowser: (URL) -> Void = { UIApplication.shared.open($0) }

    private var loaders: [UUID: CatalogueLoader] = [:]
    private var icons: [UUID: IconStore] = [:]
    private var settings: [UUID: SettingsLoader] = [:]
    private var omniboxes: [UUID: OmniboxStore] = [:]
    private var chats: [String: ChatStore] = [:]
    private var terminals: [UUID: TerminalStore] = [:]
    private var desktops: [UUID: DesktopStore] = [:]
    private var appStores: [UUID: AppStoreStore] = [:]
    private var ordersStores: [UUID: OrdersStore] = [:]
    private var storeUpdates: [UUID: StoreUpdates] = [:]
    private var agentRings: [UUID: AgentRingStore] = [:]
    private var welcomes: [UUID: StoreWelcome] = [:]
    /// The add-app dialog, opened from a screen's actions (src/web/AppForms.tsx `AddForm`).
    @Published var addingApp: AddAppStore?
    /// An app's uninstall, asked from its tile's menu (src/web/AppForms.tsx `UninstallForm`).
    @Published var uninstalling: AppUninstall?
    private var backdrops: [UUID: BackdropStore] = [:]
    private var panels: [UUID: WebSession] = [:]
    /// Each Space's web shell, kept with its page while another Space is on show.
    private var shells: [UUID: WebSession] = [:]
    let fronts: SpaceFronts
    /// The entries pinned in each Space's rail, for the quick actions of one whose main screen is the shell.
    private var rails: [UUID: [String]] = [:]
    private var cookieSessions: [UUID: WebCookieSession] = [:]
    private var shareSignedOut = Set<UUID>()
    @Published var sharedCapture: SharedCaptureModel?
    /// The widget of the Space on show whose way to the Home Screen is shown.
    @Published var placingWidget: PhoneWidgetPick?

    /// Publish addresses separately from the device-only Keychain session.
    func prepareSharing() async {
        #if !targetEnvironment(macCatalyst)
        do { try ShareAccess.store().publish(store.connections) }
        catch { NSLog("ai-space: share setup: %@", error.localizedDescription) }
        for connection in store.connections where !shareSignedOut.contains(connection.id) {
            _ = await cookieSession(connection.id).cookies()
        }
        #endif
    }

    /// The phone's network, started with the app's first view (AISpaceApp).
    let network = NetworkWatch()

    private var watchers: Set<AnyCancellable> = []
    /// A screenshot taken in the app, offered to the Space's Spark.
    let screenshots = ScreenshotCapture()
    private var screenshotOverlay: ScreenshotOverlay?

    init(store: ConnectionStore? = nil, screens: ScreenStore? = nil, fronts: SpaceFronts? = nil) {
        self.fronts = fronts ?? SpaceFronts()
        self.store = store ?? ConnectionStore(fileURL: AppPaths.connections)
        Theme.current = ThemePreset.named(UserDefaults.standard.string(forKey: "theme") ?? ThemePreset.defaultID)
            .applying(Self.storedOverrides())
        self.screens = screens ?? ScreenStore(fileURL: AppPaths.screens)
        // Downloads are handed to the share sheet and not kept: what an earlier launch left goes.
        try? FileManager.default.removeItem(at: AppPaths.downloads)
        selectedID = self.store.defaultConnection?.id
        self.store.objectWillChange.sink { [weak self] in self?.objectWillChange.send() }.store(in: &watchers)
        self.fronts.objectWillChange.sink { [weak self] in self?.objectWillChange.send() }.store(in: &watchers)
        self.screens.objectWillChange.sink { [weak self] in
            self?.objectWillChange.send()
            DispatchQueue.main.async { self?.publishQuickActions() }
        }.store(in: &watchers)
        network.onChange = { [weak self] in self?.networkChanged($0) }
        screenshots.openPage = { [weak self] url in
            guard let self, let connection = self.selected else { return }
            self.open(url, title: String(localized: "Spark"), in: connection)
        }
    }

    /// iOS told the app a screenshot was just taken.
    func screenshotTaken() {
        guard let connection = selected else { return }
        if screenshotOverlay == nil { screenshotOverlay = ScreenshotOverlay(capture: screenshots) }
        screenshots.use(loader(for: connection).api)
        screenshots.screenshotTaken()
    }

    /// The tab the page on show belongs to; choosing Panel returns to the screen last shown.
    var tab: MainTab {
        get { pagerID == Pager.home ? .home : .panel }
        set {
            switch newValue {
            case .home: pagerID = Pager.home
            case .panel: pagerID = selected.map { c in screens.screens(c.id).contains { $0.id == homePage } } == true ? homePage : Screens.home
            }
        }
    }

    // MARK: Spaces

    private let deviceUsage = DeviceUsageReporter()
    private var usageActive = false

    func setUsageActive(_ active: Bool, restart: Bool = false) {
        guard restart || usageActive != active else { return }
        usageActive = active
        deviceUsage.setActive(active) { [weak self] in
            guard let self, let connection = self.selected else { return nil }
            return (self.loader(for: connection).api, self.usageApp)
        }
    }

    private var usageApp: String? {
        guard !showingWebPanel, hubPage == nil else { return nil }
        guard let page, page.connection == selected?.id else {
            // An app inside the shell is named by the shell's address.
            return selected.flatMap { showsShell($0) ? ShellAddress.app(of: shells[$0.id]?.currentURL) : nil }
        }
        let target = page.session.webView.url ?? page.session.home
        let homePath = page.session.home.path.hasSuffix("/") ? page.session.home.path : page.session.home.path + "/"
        if ConnectionRules.sameOrigin(target, page.session.home),
           target.path == page.session.home.path || target.path.hasPrefix(homePath), let key = DeviceUsageReporter.appKey(page.key) { return key }
        guard let connection = selected else { return nil }
        return loaders[connection.id]?.catalogue?.app(at: target, space: connection.url)?.ref
    }

    var selected: Connection? { selectedID.flatMap(store.connection) ?? store.defaultConnection }

    func dataStore(_ id: UUID) -> WKWebsiteDataStore {
        cookieSession(id).dataStore
    }

    private func cookieSession(_ id: UUID) -> WebCookieSession {
        if let session = cookieSessions[id] { return session }
        let session = WebCookieSession(identifier: id)
        #if !targetEnvironment(macCatalyst)
        session.onCookies = { [weak self] cookies in
            guard let self, !self.shareSignedOut.contains(id), let connection = self.store.connection(id) else { return }
            let isNew = (try? ShareAccess.session(for: connection, .widgets)) == nil
            defer { if isNew { PhoneWidgets.draw() } }
            do { try ShareAccess.publish(cookies, for: connection) }
            catch { NSLog("ai-space: share session: %@", error.localizedDescription) }
        }
        #endif
        cookieSessions[id] = session
        return session
    }

    func loader(for connection: Connection) -> CatalogueLoader {
        if let l = loaders[connection.id], l.connection.url == connection.url { return l }
        let cookieSession = cookieSession(connection.id)
        let l = CatalogueLoader(connection: connection, cache: cache) { await cookieSession.cookies() }
        l.api.onUnpaired = { [weak self] in self?.unpaired(connection.id) }
        l.onWidgets = { PhoneWidgets.take($0, at: $1, of: connection) }
        l.onCatalogue = { [weak self] catalogue in
            guard let self else { return }
            self.screens.seed(connection.id, from: catalogue.panelScreens)
            self.screens.merge(connection.id, groups: catalogue.agentGroups)
            self.icons[connection.id]?.retryFailed()
            self.backdrops[connection.id]?.retryFailed()
            self.publishQuickActions()
            // The App Store tile's badge follows the catalogue; the Space counts it from its cached catalogs.
            if self.showsShell(connection) {
                Task { await self.refreshRail(connection) }
            } else {
                let updates = self.storeUpdates(for: connection)
                Task { await updates.refresh() }
            }
            if let pending = self.pendingLink, pending.connection == connection.id {
                self.pendingLink = nil
                // The operator may have moved to another Space while this one was loading.
                if self.selected?.id == connection.id { self.handle(pending.link) }
            }
        }
        loaders[connection.id] = l
        icons[connection.id] = IconStore(api: l.api, directory: AppPaths.icons(connection.id))
        Task { await l.refresh() }
        return l
    }

    func icons(for connection: Connection) -> IconStore {
        if let s = icons[connection.id] { return s }
        _ = loader(for: connection)
        return icons[connection.id]!
    }

    func settings(for connection: Connection) -> SettingsLoader {
        if let s = settings[connection.id] { return s }
        let s = SettingsLoader(api: loader(for: connection).api)
        settings[connection.id] = s
        return s
    }

    func omnibox(for connection: Connection) -> OmniboxStore {
        if let store = omniboxes[connection.id] { return store }
        let store = OmniboxStore(api: loader(for: connection).api)
        omniboxes[connection.id] = store
        return store
    }

    /// An agent's conversation, kept while the app runs so leaving the page does not lose it.
    func chat(for connection: Connection, base: String) -> ChatStore {
        let key = "\(connection.id)|\(base)"
        if let s = chats[key] { return s }
        let loader = loader(for: connection)
        let s = ChatStore(api: loader.api, base: base, space: connection.id.uuidString)
        // An agent may have installed or changed an app: the catalogue catches up after each turn,
        // as the panel's does (docs/panel.md).
        s.onTurnSettled = { [weak loader] in Task { await loader?.refresh(afterCurrent: true) } }
        chats[key] = s
        return s
    }

    /// The Space's shells open on this phone, kept while the app runs as the chats are.
    func terminal(for connection: Connection) -> TerminalStore {
        if let s = terminals[connection.id] { return s }
        let s = TerminalStore(api: loader(for: connection).api, shelf: AppPaths.terminals(connection.id))
        s.openLink = { [weak self] in self?.openInBrowser($0) }
        terminals[connection.id] = s
        return s
    }

    /// A built-in tile, as the panel opens it: Settings over the pages, the others as the Space's pages.
    func openBuiltin(_ id: String) {
        switch id {
        case "settings": showingSettings = true
        case "inbox": hubPage = .inbox
        case "terminal": hubPage = .terminal
        case "desktop": hubPage = .desktop
        case "store": hubPage = .store
        case "shortcuts": hubPage = .shortcuts
        case "orders": hubPage = .orders
        default: break
        }
    }

    /// The Space's Orders page, kept while the app runs: a draft and what is open outlive the cover.
    func orders(for connection: Connection) -> OrdersStore {
        if let s = ordersStores[connection.id] { return s }
        let s = OrdersStore(api: loader(for: connection).api, seenKey: "orders-seen:\(connection.id.uuidString)")
        ordersStores[connection.id] = s
        return s
    }

    /// The Space's App Store, kept while the app runs so an install under way outlives the page.
    func appStore(for connection: Connection) -> AppStoreStore {
        if let s = appStores[connection.id] { return s }
        let s = AppStoreStore(api: loader(for: connection).api)
        s.onChange = { [weak self] change in self?.storeChanged(change, in: connection) }
        appStores[connection.id] = s
        return s
    }

    /// The App Store tile's badge.
    /// The agents' states drawn as rings on the screens' tiles.
    func agentRings(for connection: Connection) -> AgentRingStore {
        if let s = agentRings[connection.id] { return s }
        let s = AgentRingStore(api: loader(for: connection).api)
        agentRings[connection.id] = s
        return s
    }

    /// The library's filter by kind; the panel keeps it for the session, not across launches.
    @Published var libraryFilter: LibraryFilter = .all

    func storeUpdates(for connection: Connection) -> StoreUpdates {
        if let s = storeUpdates[connection.id] { return s }
        let s = StoreUpdates(api: loader(for: connection).api)
        storeUpdates[connection.id] = s
        return s
    }

    /// The first-use card of a Space without catalog apps.
    func storeWelcome(for connection: Connection) -> StoreWelcome {
        if let s = welcomes[connection.id] { return s }
        let s = StoreWelcome(api: loader(for: connection).api, space: connection.id.uuidString)
        welcomes[connection.id] = s
        return s
    }

    /// An app installed from the App Store lands on the home screen, where it can be found again;
    /// every change reads the catalogue and the badge again, so tiles appear and disappear.
    private func storeChanged(_ change: StoreChange, in connection: Connection) {
        if change.action == .installed { screens.edit(connection.id) { Screens.pin($0, Screens.home, "app:\(change.app)") } }
        welcomes[connection.id]?.hide()
        let loader = loader(for: connection), updates = storeUpdates(for: connection)
        Task {
            await loader.refresh(afterCurrent: true)
            await updates.refresh()
        }
    }

    /// The add-app dialog for a screen of this phone.
    func addApp(to screen: String, in connection: Connection) {
        addingApp = AddAppStore(api: loader(for: connection).api, screen: screen)
    }

    /// A new app made by Studio: pinned, the catalogue read again, and Space Assistant asked to build
    /// what was described (docs/app-studio.md).
    func madeApp(_ made: AddAppStore.Made, on screen: String, in connection: Connection) {
        screens.edit(connection.id) { Screens.pin($0, screen, "app:\(made.app)") }
        addingApp = nil
        Task { await loader(for: connection).refresh(afterCurrent: true) }
        askAssistant(NewAppRules.ask(name: made.app, what: made.description), in: connection)
    }

    /// A link app: pinned to the screen it was added from, the catalogue read again.
    func linkedApp(_ id: String, on screen: String, in connection: Connection) {
        if !id.isEmpty { screens.edit(connection.id) { Screens.pin($0, screen, "app:\(id)") } }
        addingApp = nil
        Task { await loader(for: connection).refresh(afterCurrent: true) }
    }

    /// Opens the uninstall of an app's tile.
    func uninstall(_ entry: CatalogueEntry, in connection: Connection) {
        guard let removal = AppRemoval.of(entry) else { return }
        uninstalling = AppUninstall(api: loader(for: connection).api, removal: removal)
    }

    func uninstalled(in connection: Connection) {
        uninstalling = nil
        let loader = loader(for: connection), updates = storeUpdates(for: connection)
        if let store = appStores[connection.id] { Task { await store.refresh() } }
        Task {
            await loader.refresh(afterCurrent: true)
            await updates.refresh()
        }
    }

    /// A new conversation with Space Assistant, as universal search's Ask opens it.
    func askAssistant(_ text: String, in connection: Connection) {
        guard let base = ChatRoute.base(ref: "space/assistant", peer: nil) else { return }
        let chat = chat(for: connection, base: base)
        guard !chat.isRunning else { hubPage = .chat(agent: "agent:space/assistant"); return }
        chat.newChat()
        chat.send(text: text, intentID: nil, timezone: TimeZone.current.identifier)
        hubPage = .chat(agent: "agent:space/assistant")
    }

    /// An entry opened from a page of the Space: the page's cover goes first, then the app's page comes up.
    func openFromCover(_ entry: CatalogueEntry) {
        hubPage = nil
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.45) { [weak self] in self?.open(entry) }
    }

    /// The Space's Remote Desktop, one session at a time, with its decoder (kept while the app runs).
    func desktop(for connection: Connection) -> DesktopStore {
        if let s = desktops[connection.id] { return s }
        let s = DesktopStore(api: loader(for: connection).api, space: connection.id.uuidString, sink: DesktopDecoder(), direct: { DesktopDirectLink() })
        desktops[connection.id] = s
        return s
    }

    /// The artwork of the themes that have one, as this Space serves it.
    func backdrops(for connection: Connection) -> BackdropStore {
        if let s = backdrops[connection.id] { return s }
        let s = BackdropStore(space: connection.url, dataStore: dataStore(connection.id), directory: AppPaths.backdrops(connection.id))
        backdrops[connection.id] = s
        return s
    }

    func hosts(for connection: Connection) -> SpaceHosts {
        SpaceHosts(connection, catalogue: loaders[connection.id]?.catalogue)
    }

    /// The Space's web panel: chat, inbox, tasks and settings as the browser has them.
    func panel(for connection: Connection) -> WebSession {
        if let s = panels[connection.id], s.space == connection.url { return s }
        let s = WebSession(space: connection.url, isRemote: connection.isPaired, dataStore: dataStore(connection.id)) { [weak self] in
            self?.hosts(for: connection) ?? SpaceHosts(connection, catalogue: nil)
        }
        s.network = { [weak self] in self?.network.isOffline != true }
        s.probe = probe(connection)
        s.openExternally = { [weak self] in self?.openInBrowser($0) }
        // Signing in on the panel is what lets the native catalogue in: refresh it right away.
        s.onStateChange = { [weak self, weak s] state in
            guard let self, let s, self.panels[connection.id] === s, state == .ready, let loader = self.loaders[connection.id] else { return }
            self.shareSignedOut.remove(connection.id)
            Task { await self.prepareSharing() }
            if loader.status != .ok { Task { await loader.refresh() } }
            if self.closeWebPanelAfterSignIn {
                self.closeWebPanelAfterSignIn = false
                self.showingWebPanel = false
            }
        }
        panels[connection.id] = s
        return s
    }

    // MARK: The shell

    /// Whether the Space's main screen is its web shell; one that has not said yet counts as having it.
    func showsShell(_ connection: Connection) -> Bool { fronts.front(connection.id) != .classic }

    /// Asks a paired Space over a new connection of the app's own.
    private func probe(_ connection: Connection) -> (() async -> Bool)? {
        guard connection.isPaired else { return nil }
        return { [weak self] in await self?.loader(for: connection).api.answersAnew() ?? false }
    }

    /// The Space's web shell (docs/unified-shell.md): the app's main screen, and where its sign-in happens.
    func shell(for connection: Connection) -> WebSession {
        if let s = shells[connection.id] {
            if s.space == connection.url { return s }
            s.stop()
        }
        let s = WebSession(space: connection.url, isShell: true, isRemote: connection.isPaired, ground: ShellGround.kept(connection.id), dataStore: dataStore(connection.id)) { [weak self] in
            self?.hosts(for: connection) ?? SpaceHosts(connection, catalogue: nil)
        }
        s.network = { [weak self] in self?.network.isOffline != true }
        s.openExternally = { [weak self] in self?.openInBrowser($0) }
        s.probe = probe(connection)
        s.redirect = { [weak self] in self?.redirect($0, inShell: true, in: connection) ?? false }
        s.onGround = { $0.keep(connection.id) }
        s.onStateChange = { [weak self, weak s] state in
            guard let self, let s, self.shells[connection.id] === s else { return }
            if state == .unpaired { self.closeCovers(of: connection.id) }
            guard state == .ready else { return }
            self.shareSignedOut.remove(connection.id)
            Task { await self.prepareSharing() }
            // Signed in now, if it was not: the Space can say which front end it has, and what it holds.
            Task { await self.askFront(connection) }
            if let loader = self.loaders[connection.id], loader.status != .ok { Task { await loader.refresh() } }
        }
        s.$currentURL.map(ShellAddress.app(of:)).removeDuplicates().dropFirst().sink { [weak self] _ in
            // The published value is set after this; the beat reads it then.
            DispatchQueue.main.async { self?.deviceUsage.refresh() }
        }.store(in: &watchers)
        shells[connection.id] = s
        return s
    }

    func askFront(_ connection: Connection) async {
        let api = loader(for: connection).api
        await fronts.ask(connection.id, mayChange: { [weak self] in
            guard let self else { return false }
            return self.selected?.id != connection.id || (self.page == nil && self.hubPage == nil && !self.showingSettings && !self.showingWebPanel)
        }) { try await api.data($0) }
        publishQuickActions()
    }

    /// The entries pinned in the shell's rail. A Space that does not answer keeps the ones it had.
    private func refreshRail(_ connection: Connection) async {
        struct Body: Decodable { var rail: [String] }
        guard let body = try? await loader(for: connection).api.get("/api/dashboards", as: Body.self) else { return }
        rails[connection.id] = body.rail
        publishQuickActions()
    }

    /// Takes a page's navigation to where it belongs (ShellLinks); false leaves it to the page.
    private func redirect(_ request: NavigationRequest, inShell: Bool, in connection: Connection) -> Bool {
        guard showsShell(connection) else { return false }
        switch ShellLinks.route(request, inShell: inShell, hosts: hosts(for: connection), space: connection.url) {
        case .page: return false
        case .native(let link): handle(link)
        case .microphone: if let url = URL(string: UIApplication.openSettingsURLString) { UIApplication.shared.open(url) }
        case .shell(let place): showShell(place, in: connection)
        case .tab: openTab(request.url, in: connection)
        }
        return true
    }

    /// The shell to the front, at a place in it when one is named.
    private func showShell(_ place: String?, in connection: Connection) {
        page = nil
        hubPage = nil
        showingSpaces = false
        if let place { shell(for: connection).show(place) }
    }

    /// A page of the Space in an app tab, named and pinned as its catalogue entry when it is one's.
    private func openTab(_ url: URL, in connection: Connection) {
        let entry = loaders[connection.id]?.catalogue?.app(at: url, space: connection.url)
        open(url, title: entry?.displayTitle() ?? "", key: entry?.key, in: connection)
    }

    /// Closes the sheet over the shell, then brings the next screen up: one at a time.
    func fromSpaces(_ next: @escaping () -> Void) {
        afterSpaces = next
        showingSpaces = false
    }

    func spacesClosed() {
        let next = afterSpaces
        afterSpaces = nil
        next?()
    }

    func select(_ id: UUID) {
        guard store.connection(id) != nil else { return }
        page = nil
        showingSettings = false
        showingSpaces = false
        placingWidget = nil
        selectedID = id
        query = ""
        homePage = Screens.home
        tab = .panel
        editingScreen = nil
        showingWebPanel = false
        hubPage = nil
        publishQuickActions()
        if let c = selected { Task { await askFront(c) } }
    }

    // MARK: Screens

    /// Pins the entry to the screen, or takes it off when it is there. This phone's layout only.
    func togglePin(_ key: String, screen: String, in connection: Connection) {
        let pinned = screens.isPinned(key, screen: screen, connection.id)
        screens.edit(connection.id) { pinned ? Screens.unpin($0, screen, key) : Screens.pin($0, screen, key) }
    }

    /// A new empty screen after the last one, shown at once.
    func addScreen(in connection: Connection) {
        guard let made = Screens.add(screens.screens(connection.id)) else { return }
        screens.edit(connection.id) { _ in made.screens }
        pagerID = made.id
    }

    func removeScreen(_ id: String, in connection: Connection) {
        guard id != Screens.home else { return }
        // The page before it comes up, as when a page of the home screen is removed.
        let all = screens.screens(connection.id)
        let before = all.firstIndex { $0.id == id }.map { all[max($0 - 1, 0)].id } ?? Screens.home
        if homePage == id { homePage = before }
        if pagerID == id { pagerID = before }
        if editingScreen == id { editingScreen = nil }
        screens.edit(connection.id) { Screens.remove($0, id) }
    }

    /// Throws this phone's layout away for the panel's as it is now.
    func resetScreens(in connection: Connection) {
        guard let catalogue = loaders[connection.id]?.catalogue else { return }
        homePage = Screens.home
        if tab == .panel { pagerID = Screens.home }
        editingScreen = nil
        screens.reset(connection.id, from: catalogue.panelScreens)
    }

    func add(name: String, url: URL) {
        let c = store.add(name: name, url: url)
        showingAdd = false
        select(c.id)
        Task { await prepareSharing() }
    }

    // MARK: Pairing

    /// The Space let this device in (docs/remote.md#pairing). Its credential goes into the Space's own WebKit
    /// store before anything is asked with it; a Space already saved keeps its place and gets the new one.
    /// False when the store did not take it.
    func paired(_ space: URL, credential: HTTPCookie, name: String) async -> Bool {
        let saved = store.connections.first { ConnectionRules.sameOrigin($0.url, space) }
        let id = saved?.id ?? UUID()
        guard await cookieSession(id).keep(credential) else {
            if saved == nil { cookieSessions[id] = nil }
            return false
        }
        // What there is of it was made for a device that was not let in.
        if saved != nil { discard(id) }
        if saved == nil {
            store.add(id: id, name: name.isEmpty ? Self.computerName(among: store.connections.map(\.name)) : name, url: space, isPaired: true)
        } else {
            store.setPaired(id)
        }
        return true
    }

    /// What a paired Space is called until the person names it: its address is twenty letters nobody can read.
    static func computerName(among taken: [String]) -> String {
        let name = String(localized: "My computer")
        return taken.contains(name) ? (2...).lazy.map { "\(name) \($0)" }.first { !taken.contains($0) }! : name
    }

    /// The pairing's last screen was seen: on to the Space.
    func openPaired(_ space: URL) {
        guard let c = store.connections.first(where: { ConnectionRules.sameOrigin($0.url, space) }) else { return }
        showingAdd = false
        select(c.id)
        Task { await prepareSharing() }
    }

    /// A request found that the Space does not know this device any more: its main screen says so.
    private func unpaired(_ id: UUID) {
        guard let shell = shells[id] else { return }
        shell.becameUnpaired()
    }

    /// What is over the main screen goes, so that what it says is seen.
    private func closeCovers(of id: UUID) {
        guard selected?.id == id else { return }
        page = nil
        hubPage = nil
    }

    func remove(_ id: UUID) {
        shareSignedOut.insert(id)
        cookieSessions[id]?.invalidateSharedCookies()
        if let connection = store.connection(id) { try? ShareAccess.clear(connection) }
        PhoneWidgets.forget(id)
        let cookies = cookieSession(id)
        discard(id)
        ShellGround.forget(id)
        screens.forget(id)
        store.remove(id)
        try? ShareAccess.store().publish(store.connections)
        PhoneWidgets.draw()
        if selectedID == id { selectedID = store.defaultConnection?.id }
        // What it holds goes at once; its empty files once WebKit has let go of them.
        Task { await cookies.empty() }
        DispatchQueue.main.asyncAfter(deadline: .now() + 1) {
            WKWebsiteDataStore.remove(forIdentifier: id) { _ in }
        }
        publishQuickActions()
    }

    /// Ends the Space's session on this phone: cookies and every other piece of website data of
    /// its store, the saved catalogue and the open pages. The address and the screens stay. A Space
    /// with built-in sign-in ends the session on its side first (`POST /api/auth/logout`, which
    /// another mode refuses and nothing waits on for long), while the cookie is still there to name it.
    func signOut(_ connection: Connection) {
        guard let api = loaders[connection.id]?.api else { return clearSession(connection) }
        Task { @MainActor in
            _ = try? await api.answer("POST", "/api/auth/logout", json: [:], timeout: 4)
            clearSession(connection)
        }
    }

    private func clearSession(_ connection: Connection) {
        shareSignedOut.insert(connection.id)
        cookieSessions[connection.id]?.invalidateSharedCookies()
        try? ShareAccess.clear(connection)
        PhoneWidgets.forget(connection.id)
        omniboxes[connection.id]?.clear()
        query = ""
        let data = dataStore(connection.id)
        icons[connection.id]?.clear()
        try? FileManager.default.removeItem(at: AppPaths.icons(connection.id))
        discardTabs(for: connection.id)
        terminals[connection.id]?.closeAll()
        TerminalStore.forget(AppPaths.terminals(connection.id))
        desktops[connection.id]?.closeAll()
        appStores[connection.id] = nil
        ordersStores[connection.id] = nil
        storeUpdates[connection.id] = nil
        agentRings[connection.id] = nil
        welcomes[connection.id] = nil
        panels[connection.id]?.stop()
        panels[connection.id] = nil
        let loader = loaders[connection.id]
        loader?.forget()
        settings[connection.id]?.forget()
        showingWebPanel = false
        showingSpaces = false
        rails[connection.id] = nil
        data.removeData(ofTypes: WKWebsiteDataStore.allWebsiteDataTypes(), modifiedSince: .distantPast) {
            Task { @MainActor in
                // The shell's page goes with its session; the new one starts at the sign-in.
                self.shells[connection.id]?.stop()
                self.shells[connection.id] = nil
                self.objectWillChange.send()
                // Again, for a refresh that started while the cookies were still there.
                loader?.forget()
                await loader?.refresh()
            }
        }
        tab = .home
        objectWillChange.send()
    }

    /// The saved Spaces, switched, added and removed: a sheet over the shell, and over the launcher
    /// Settings opened at Account, the way out of a Space whose library never loaded, which has no
    /// Settings tile to tap.
    func openSpaces() {
        if let c = selected, showsShell(c) {
            showingSpaces = true
            return
        }
        showingSettings = true
        settingsPath = NavigationPath([SettingsSection.account])
    }

    func signIn() {
        closeWebPanelAfterSignIn = true
        openWebPanel()
    }

    /// Shows the Space's web panel over the tabs.
    func openWebPanel() {
        showingWebPanel = true
        if let c = selected { panel(for: c).recoverIfFailed() }
    }

    /// One cover at a time: the page on show leaves before the next comes up.
    private func afterHub(_ next: @escaping () -> Void) {
        guard hubPage != nil else { return next() }
        hubPage = nil
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.6) { next() }
    }

    /// A link on one of the Space's pages: the page closes and the address opens as any other.
    func openFromHub(_ url: URL, title: String, in connection: Connection) {
        afterHub { [weak self] in self?.open(url, title: title, in: connection) }
    }

    private func discard(_ id: UUID) {
        discardTabs(for: id)
        shells[id]?.stop()
        shells[id] = nil
        rails[id] = nil
        fronts.forget(id)
        panels[id]?.stop()
        panels[id] = nil
        loaders[id]?.forget()
        loaders[id] = nil
        settings[id] = nil
        backdrops[id] = nil
        try? FileManager.default.removeItem(at: AppPaths.backdrops(id))
        omniboxes.removeValue(forKey: id)
        chats = chats.filter { !$0.key.hasPrefix("\(id)|") }
        terminals[id]?.closeAll()
        TerminalStore.forget(AppPaths.terminals(id))
        terminals[id] = nil
        desktops[id]?.closeAll()
        desktops[id]?.forgetPrefs()
        desktops[id] = nil
        appStores[id] = nil
        ordersStores[id] = nil
        UserDefaults.standard.removeObject(forKey: "orders-seen:\(id.uuidString)")
        storeUpdates[id] = nil
        agentRings[id] = nil
        welcomes[id] = nil
        icons[id]?.clear()
        // A Space can be removed before its icon store has been opened in this launch.
        try? FileManager.default.removeItem(at: AppPaths.icons(id))
        icons[id] = nil
        cookieSessions[id] = nil
    }

    /// Everything open looks at its connection again; without a network there is nothing to try.
    private func networkChanged(_ change: NetworkChange) {
        guard change != .lost else { return }
        for session in Array(shells.values) + Array(panels.values) + appTabs.map(\.session) { session.networkChanged() }
        for store in terminals.values { store.wake() }
        for store in desktops.values { store.wake() }
        for loader in loaders.values where loader.api.isRemote { loader.api.renewConnections() }
        if let c = selected, let l = loaders[c.id], case .unreachable = l.status { Task { await l.refresh() } }
    }

    /// The app goes out of sight; iOS may end the shell's page before it is back.
    func resigned() { if let c = selected { shells[c.id]?.keepLook() } }

    /// The phone came back to the app: failed pages try again and the catalogue catches up.
    func becameActive() {
        Task { await prepareSharing() }
        screenshots.recheck()
        // The switch may have been turned in Settings, or the question about it just answered.
        for shell in shells.values { shell.sayClient() }
        for store in terminals.values { store.wake() }
        guard let c = selected else { return }
        panels[c.id]?.recoverIfFailed()
        page?.session.cameBack()
        guard let l = loaders[c.id] else { return }
        // Its connections may have died while the app was away, without a word.
        if l.api.isRemote { l.api.renewConnections() }
        let shell = showsShell(c) ? shells[c.id] : nil
        shell?.cameBack()
        Task {
            await l.refresh(askingFirst: true)
            // The session ended while the app was away; its page would only say that nothing answers.
            if l.status == .signInNeeded {
                if let shell, shell.state == .ready { shell.load() }
                return
            }
            await askFront(c)
        }
    }

    // MARK: Opening

    func open(_ entry: CatalogueEntry) {
        guard let connection = selected else { return }
        guard let url = entry.pageURL(space: connection.url) else {
            // An agent has no page: it is talked to.
            if entry.kind == .agent { hubPage = .chat(agent: preferredAgent(entry, in: connection).key) } else { openWebPanel() }
            return
        }
        open(url, title: entry.displayTitle(), key: entry.key, in: connection)
    }

    /// The machine an agent's tile opens it on: the one picked last time on this phone while it
    /// answers, else the local one (AgentGroups.preferred).
    func preferredAgent(_ entry: CatalogueEntry, in connection: Connection) -> CatalogueEntry {
        guard let group = loaders[connection.id]?.catalogue?.agentGroup(entry) else { return entry }
        return AgentGroups.preferred(group, remembered: MachineChoice.remembered(group.key, space: connection.id))
    }

    /// A page of the Space opens in the app with the Space's session; any other address is Safari's.
    func open(_ url: URL, title: String, key: String? = nil, in connection: Connection) {
        if showsShell(connection), let place = ShellAddress.fragment(of: url, space: connection.url) {
            return showShell(place, in: connection)
        }
        guard hosts(for: connection).contains(url) else {
            openInBrowser(url)
            return
        }
        if let existing = appTabs.first(where: {
            $0.connection == connection.id && $0.key == key && $0.session.home == url
        }) {
            showTab(existing.id)
            return
        }
        let session = WebSession(space: connection.url, home: url, isRemote: connection.isPaired, dataStore: dataStore(connection.id)) { [weak self] in
            self?.hosts(for: connection) ?? SpaceHosts(connection, catalogue: nil)
        }
        session.network = { [weak self] in self?.network.isOffline != true }
        session.probe = probe(connection)
        session.openExternally = { [weak self] in self?.openInBrowser($0) }
        session.redirect = { [weak self] in self?.redirect($0, inShell: false, in: connection) ?? false }
        // An app's host may sit behind its own access rule; a sign-in finished there counts for the catalogue too.
        session.onStateChange = { [weak self] state in
            self?.deviceUsage.refresh()
            if state == .unpaired { self?.unpaired(connection.id) }
            guard state == .ready, let loader = self?.loaders[connection.id], loader.status != .ok else { return }
            Task { await loader.refresh() }
        }
        let opened = OpenPage(key: key, title: title, connection: connection.id, session: session, originPage: pagerID)
        appTabs.insert(opened, at: 0)
        page = opened
    }

    func returnToSpace() {
        if let page {
            let origin = page.originPage
            pagerID = origin == Pager.home || screens.screens(page.connection).contains { $0.id == origin }
                ? origin : Screens.home
        }
        page = nil
    }

    func showTab(_ id: UUID) {
        guard let index = appTabs.firstIndex(where: { $0.id == id && $0.connection == selected?.id }) else { return }
        let next = appTabs[index]
        if index != 0 {
            appTabs.remove(at: index)
            appTabs.insert(next, at: 0)
        }
        next.session.showControls()
        next.session.recoverIfFailed()
        page = next
    }

    /// Closes a tab; a page that would lose something by it is asked about first.
    func closeTab(_ id: UUID) {
        guard let tab = appTabs.first(where: { $0.id == id }) else { return }
        guard tab.session.mayObject else { return dropTab(id) }
        guard closing.insert(id).inserted else { return }
        Task {
            let objects = await tab.session.objectsToLeaving()
            closing.remove(id)
            if objects, tab.session.askToLeave(tab.shownTitle, leave: { self.dropTab(id) }) { return }
            dropTab(id)
        }
    }

    private func dropTab(_ id: UUID) {
        guard let index = appTabs.firstIndex(where: { $0.id == id }) else { return }
        let closed = appTabs.remove(at: index)
        closed.session.stop()
        if page?.id == id {
            let remaining = appTabs.filter { $0.connection == closed.connection }
            page = remaining.first
            page?.session.showControls()
        }
    }

    private func discardTabs(for connection: UUID) {
        if page?.connection == connection { page = nil }
        appTabs.filter { $0.connection == connection }.forEach { $0.session.stop() }
        appTabs.removeAll { $0.connection == connection }
    }

    func handle(_ url: URL) {
        guard let link = DeepLink(url) else { return }
        // A widget on the Home Screen leads into its own Space; into one that has been removed since, nowhere.
        guard show(DeepLink.space(of: url)) else { return }
        handle(link)
    }

    /// Brings the Space a link or a quick action is for to the front; false for one that is gone.
    private func show(_ space: UUID?) -> Bool {
        guard let space else { return true }
        guard store.connection(space) != nil else { return false }
        if selected?.id != space { select(space) }
        return true
    }

    /// `aispace://` links and home-screen quick actions. A link only ever shows something: it
    /// cannot send a message, since any web page can open one. Nor can a page change the Space with it: that takes
    /// the saved Space's ID (`DeepLink.space`), which this app's own links carry and no page knows.
    func handle(_ link: DeepLink) {
        guard let connection = selected else { return }
        if showsShell(connection) { return handleInShell(link, connection) }
        // What a link shows comes up over the pages, not under Settings.
        showingSettings = false
        switch link {
        case .spaces: openSpaces()
        case .terminal: handle(.open(app: "terminal"))
        case .desktop: handle(.open(app: "desktop"))
        case .show, .place:
            // The launcher has none of the shell's places, and shows itself.
            page = nil
            showingWebPanel = false
            tab = .home
        case .settings:
            page = nil
            showingWebPanel = false
            hubPage = nil
            showingSettings = true
        case .inbox:
            page = nil
            showingWebPanel = false
            hubPage = .inbox
        case .chat(let agent, let text):
            page = nil
            showingWebPanel = false
            let entry = agent.flatMap { id in loaders[connection.id]?.catalogue?.agent("agent:\(id)") }
            // The text is added to the field, never sent (any web page can open a link), and an
            // unsent draft there stays in front of it.
            if let entry, let text, let base = ChatRoute.base(ref: entry.ref, peer: entry.peer) {
                let c = chat(for: connection, base: base)
                c.draft = DeepLink.draft(c.draft, adding: text)
            }
            hubPage = .chat(agent: entry?.key)
        case .open(let app):
            // A built-in by name (`orders`, `builtin:orders`), as the desktop client opens it.
            if let id = Screens.linkedBuiltin(app) {
                page = nil
                showingWebPanel = false
                openBuiltin(id)
                return
            }
            guard let catalogue = loaders[connection.id]?.catalogue ?? loader(for: connection).catalogue else {
                pendingLink = (link, connection.id)
                return
            }
            if let entry = catalogue.app(named: app) { open(entry) }
        case .widget(let id): placingWidget = PhoneWidgetPick(space: connection.id, widget: id)
        case .widgetRow(let id, let mark): openRow(mark, of: id, link, in: connection)
        }
    }

    /// The page a row of a widget on the Home Screen leads to, by the rules of any address of the Space; the widget's
    /// own place when it has no such row any more. Which hosts are the Space's is known with its catalogue.
    private func openRow(_ mark: String, of id: String, _ link: DeepLink, in connection: Connection) {
        guard let catalogue = loader(for: connection).catalogue else {
            pendingLink = (link, connection.id)
            return
        }
        guard let widget = (try? ShareAccess.widgets().content(connection.id)?.widget(id)) ?? catalogue.widgets.first(where: { $0.id == id }) else { return }
        guard let url = PhoneWidgetLink.address(mark, in: widget, of: connection.url) else {
            return handle(PhoneWidgetLink.open(widget, space: connection.id))
        }
        open(url, title: widget.displayTitle(), in: connection)
    }

    /// The same links where the main screen is the shell: a place in it, or one of the app's own parts.
    private func handleInShell(_ link: DeepLink, _ connection: Connection) {
        switch link {
        case .show: showShell(nil, in: connection)
        case .inbox: showShell("#/inbox", in: connection)
        case .settings: showShell("#/settings", in: connection)
        case .place(let place): showShell(place, in: connection)
        case .chat(let agent, let text): showShell(ShellAddress.chat(agent: agent, text: text), in: connection)
        case .spaces: afterCovers { $0.showingSpaces = true }
        case .terminal: afterCovers { $0.hubPage = .terminal }
        case .desktop: afterCovers { $0.hubPage = .desktop }
        case .open(let app):
            if let place = ShellAddress.builtin(app) { return showShell(place, in: connection) }
            guard let catalogue = loader(for: connection).catalogue else {
                pendingLink = (link, connection.id)
                return
            }
            guard let entry = catalogue.app(named: app) else { return }
            // A link app's page is another site's, which Safari opens.
            if let url = entry.pageURL(space: connection.url), !hosts(for: connection).contains(url) { return openInBrowser(url) }
            showShell(ShellAddress.app(entry.ref), in: connection)
        case .widget(let id): afterCovers { $0.placingWidget = PhoneWidgetPick(space: connection.id, widget: id) }
        case .widgetRow(let id, let mark): openRow(mark, of: id, link, in: connection)
        }
    }

    /// Closes what is over the shell first, since two covers cannot change places at once.
    private func afterCovers(_ next: @escaping (AppModel) -> Void) {
        if showingSpaces { return fromSpaces { [weak self] in self.map(next) } }
        guard page != nil || hubPage != nil else { return next(self) }
        page = nil
        hubPage = nil
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.6) { [weak self] in self.map(next) }
    }

    /// A tap on the desk pet: the conversation of the agent the Space's mood points at, or the inbox.
    func openPet(_ open: SpaceMood.Open) {
        switch open.kind {
        case "inbox": handle(DeepLink.inbox)
        case "chat": if let agent = open.agent { handle(DeepLink.chat(agent: agent, text: nil)) }
        default: break
        }
    }

    /// A home-screen quick action opens the app of the Space it was made for, whichever Space is
    /// on show; one for a Space that has been removed since does nothing.
    func handle(_ action: QuickAction.Target) {
        if show(action.space) { handle(action.url) }
    }

    private func publishQuickActions() {
        guard let c = selected, let catalogue = loaders[c.id]?.catalogue else {
            UIApplication.shared.shortcutItems = []
            return
        }
        let pins = showsShell(c) ? rails[c.id] ?? [] : screens.screens(c.id).first?.items ?? []
        UIApplication.shared.shortcutItems = QuickAction.items(pins: pins, catalogue: catalogue).map { action in
            UIApplicationShortcutItem(type: QuickAction.type, localizedTitle: action.title, localizedSubtitle: action.subtitle,
                                      icon: UIApplicationShortcutIcon(systemImageName: "star"),
                                      userInfo: action.userInfo(space: c.id).mapValues { $0 as NSString })
        }
    }
}
