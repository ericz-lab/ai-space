import SwiftUI

/// A section of Settings, as the panel's section nav and the Mac's have them.
enum SettingsSection: String, CaseIterable, Identifiable, Hashable {
    case general, appearance, models, gateway, automation, feedback, usage, status, packages, account

    var id: String { rawValue }

    var title: LocalizedStringKey {
        switch self {
        case .general: return "General"
        case .appearance: return "Appearance"
        case .models: return "Models"
        case .gateway: return "Gateway"
        case .automation: return "Automation"
        case .feedback: return "Feedback"
        case .usage: return "Usage"
        case .status: return "Status"
        case .packages: return "Packages"
        case .account: return "Account"
        }
    }

    var symbol: String {
        switch self {
        case .general: return "gearshape"
        case .appearance: return "circle.lefthalf.filled"
        case .models: return "cylinder.split.1x2"
        case .gateway: return "arrow.triangle.merge"
        case .automation: return "clock"
        case .feedback: return "exclamationmark.bubble"
        case .usage: return "chart.bar"
        case .status: return "waveform.path.ecg"
        case .packages: return "shippingbox"
        case .account: return "person.crop.circle"
        }
    }
}

/// Settings as the panel's (src/web/App.tsx, SettingsNav.tsx), opened from its tile
/// over the pages: the sections in their order, General, Appearance, Models, Gateway, Automation, Feedback,
/// Usage, Status, Packages and Account, each an icon and a title in one glass card, drawn as the panel
/// draws its cards over the Space's backdrop. A section opens as a page of its own with its rows
/// in such cards, and a row there that leads to a page of the Space opens it further in, as the
/// panel shows those pages inside Settings.
struct SettingsView: View {
    @ObservedObject var model: AppModel
    let connection: Connection
    @ObservedObject var loader: CatalogueLoader
    @ObservedObject var settings: SettingsLoader
    let icons: IconStore

    var body: some View {
        let backdrop = model.backdrops(for: connection)
        NavigationStack(path: $model.settingsPath) {
            ScrollView {
                VStack(alignment: .leading, spacing: 12) {
                    SettingsHeading("Settings")
                    SettingsCard {
                        ForEach(Array(SettingsSection.allCases.enumerated()), id: \.element) { index, section in
                            if index > 0 { CardDivider() }
                            NavigationLink(value: section) {
                                HStack(spacing: 12) {
                                    Image(systemName: section.symbol).foregroundStyle(.secondary).frame(width: 22)
                                    Text(section.title)
                                    Spacer()
                                    Image(systemName: "chevron.right").font(.caption.weight(.semibold)).foregroundStyle(.tertiary)
                                }
                            }
                            .buttonStyle(SettingsRowStyle())
                        }
                    }
                    Text("Version \(Bundle.main.shortVersion)").font(.caption).foregroundStyle(.secondary)
                        .frame(maxWidth: .infinity).padding(.top, 12)
                }
                .padding(.horizontal, 16).padding(.top, 4).padding(.bottom, 40)
            }
            .background { SpaceBackdrop(store: backdrop) }
            .settingsChrome(Text("Settings"))
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button { model.showingSettings = false } label: { Image(systemName: "xmark") }
                        .accessibilityLabel(Text("Close"))
                }
            }
            .navigationDestination(for: SettingsSection.self) { section in
                SettingsSectionPage(model: model, connection: connection, loader: loader, settings: settings, icons: icons, section: section)
                    .background { SpaceBackdrop(store: backdrop) }
            }
            .navigationDestination(for: HubPage.self) { page in
                HubPageContent(model: model, connection: connection, page: page, loader: loader, icons: icons)
                    .scrollContentBackground(.hidden)
                    .background { SpaceBackdrop(store: backdrop) }
                    .navigationBarTitleDisplayMode(.inline)
            }
        }
        .tint(Theme.accent)
        #if DEBUG
        .onAppear { DebugLaunch.settingsPath(&model.settingsPath) }
        #endif
        .sheet(isPresented: Binding(get: { model.sharedCapture != nil }, set: { if !$0 { model.sharedCapture = nil } })) {
            if let sharedCapture = model.sharedCapture { SharedCaptureView(model: sharedCapture) { model.sharedCapture = nil } }
        }
        // A Space is added from here while Settings is up; RootView's sheet serves the pages.
        .sheet(isPresented: Binding(get: { model.showingAdd && model.showingSettings }, set: { model.showingAdd = $0 })) {
            NavigationStack { ConnectView(model: model, isFirst: false) }
        }
        .task(id: loader.status) { await settings.refresh() }
    }
}

/// One section of Settings on a page of its own: its rows in glass cards, as the panel shows
/// the chosen section. What belongs to this phone joins the section it fits: the pages the panel
/// has as tiles go under General, the saved Spaces and the sign-in under Account.
struct SettingsSectionPage: View {
    @ObservedObject var model: AppModel
    let connection: Connection
    @ObservedObject var loader: CatalogueLoader
    @ObservedObject var settings: SettingsLoader
    let icons: IconStore
    let section: SettingsSection
    /// The status rows, shown first as on the panel, where the section has a page of its own.
    @State private var statusOpen = true
    /// The saved Space whose row is swiped open, so only one is open at a time.
    @State private var swipedSpace: UUID?

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 12) {
                SettingsHeading(section.title)
                switch section {
                case .general: general
                case .appearance: appearance
                case .models: models
                case .gateway: GatewayCards(api: loader.api)
                case .automation: automation
                case .feedback: FeedbackCards(api: loader.api)
                case .usage: usage
                case .status: status
                case .packages: packages
                case .account: account
                }
            }
            .padding(.horizontal, 16).padding(.top, 4).padding(.bottom, 40)
        }
        .settingsChrome(Text(section.title))
        .refreshable {
            await loader.refresh()
            await settings.refresh()
        }
    }

    // MARK: General

    /// The panel's General holds the browser's preferences; here they are this phone's.
    private var general: some View {
        SectionCards {
            SettingsCard {
                Toggle("Widgets", isOn: $model.showsWidgets).settingsRow()
                CardDivider()
                Button {
                    if let url = URL(string: UIApplication.openSettingsURLString) { UIApplication.shared.open(url) }
                } label: {
                    HStack {
                        Text("Language")
                        Spacer()
                        Text(verbatim: Locale.current.localizedString(forLanguageCode: Lang.current) ?? Lang.current).foregroundStyle(.secondary)
                    }
                }
                .buttonStyle(SettingsRowStyle())
                CardDivider()
                LabeledContent("Voice language") {
                    Picker("Voice language", selection: $model.voiceLanguage) {
                        Text("Same as AI Space").tag(VoiceLanguage.sameAsApp)
                        Text("Detect automatically").tag(VoiceLanguage.detect)
                        ForEach(VoiceLanguage.codes, id: \.self) { code in
                            Text(verbatim: Locale.current.localizedString(forLanguageCode: code) ?? code).tag(code)
                        }
                    }
                    .labelsHidden()
                }
                .settingsRow(vertical: 6)
                #if !targetEnvironment(macCatalyst)
                CardDivider()
                Button {
                    Task {
                        await model.prepareSharing()
                        model.sharedCapture = SharedCaptureModel()
                    }
                } label: { link("Pending Shares", "square.and.arrow.down") }
                .buttonStyle(SettingsRowStyle())
                #endif
            }
            SettingsCard {
                Toggle("Desk pet", isOn: $model.showsPet).settingsRow()
                if model.showsPet {
                    CardDivider()
                    LabeledContent("Pet size") {
                        Picker("Pet size", selection: $model.petSize) {
                            Text("Small").tag(PetSize.small)
                            Text("Medium").tag(PetSize.medium)
                            Text("Large").tag(PetSize.large)
                        }
                        .labelsHidden()
                    }
                    .settingsRow(vertical: 6)
                }
            }
            SettingsNote("Claude walks along the bottom of the pages and shows what the Space is doing: it looks on while agents work, hops in the corner while one waits for you, spins when a turn is done and sleeps when all is quiet. Tap it to open that chat or the inbox.")
            SettingsCard {
                pageRow("Inbox", "tray", .inbox)
                CardDivider()
                pageRow("Chat", "bubble.left.and.text.bubble.right", .chat(agent: nil))
                CardDivider()
                pageRow("Terminal", "terminal", .terminal)
                CardDivider()
                pageRow("Remote Desktop", "display", .desktop)
            }
            SettingsNote("These belong to this iPhone, as the same choices on the panel belong to each browser. The language follows the app's language in iOS Settings. Voice input is transcribed in that language too, unless Voice Language names another.")
        }
    }

    // MARK: Appearance

    private var appearance: some View {
        SectionCards {
            SettingsCard {
                LabeledContent("Appearance") {
                    Picker("Appearance", selection: $model.appearance) {
                        Text("System").tag(Appearance.system)
                        Text("Light").tag(Appearance.light)
                        Text("Dark").tag(Appearance.dark)
                    }
                    .labelsHidden()
                }
                .settingsRow(vertical: 6)
                CardDivider()
                LabeledContent("Theme") {
                    Picker("Theme", selection: $model.themeID) {
                        ForEach(ThemePreset.all) { Text(verbatim: $0.name).tag($0.id) }
                    }
                    .labelsHidden()
                }
                .settingsRow(vertical: 6)
            }
        }
    }

    // MARK: Models

    /// The default model, the one setting here that changes the Space itself, then the app models
    /// in a card of their own, as on the panel.
    private var models: some View {
        SectionCards {
            if let m = settings.settings?.models {
                SettingsCard {
                    LabeledContent("Default model") {
                        Picker("Default model", selection: Binding(get: { m.defaultModel ?? "" }, set: { value in
                            guard m.canPick(value) else { return }
                            Task { await settings.setDefaultModel(value.isEmpty ? nil : value) }
                        })) {
                            Text("Environment defaults").tag("")
                            ForEach(m.options) { o in Text(verbatim: o.shownLabel).tag(o.value).disabled(!o.isAvailable) }
                            if let current = m.defaultModel, !m.options.contains(where: { $0.value == current }) {
                                Text(verbatim: ModelChoiceText.saved(current)).tag(current)
                            }
                        }
                        .labelsHidden()
                    }
                    .settingsRow(vertical: 6)
                    .disabled(settings.isSaving || loader.status != .ok)
                    if let reason = settings.saveError {
                        CardDivider()
                        Label { Text("The change was not saved: \(reason)") } icon: { Image(systemName: "exclamationmark.triangle").foregroundStyle(Theme.warning) }
                            .font(.footnote)
                            .settingsRow()
                    }
                }
            } else if let reason = settings.modelsError {
                SettingsCard {
                    LabeledContent("Default model") {
                        Text("Unavailable: \(reason)").font(.footnote).foregroundStyle(Color.secondary).multilineTextAlignment(.trailing)
                    }
                    .settingsRow(vertical: 6)
                }
            }
            SettingsCard {
                pageRow("App models", "cpu", .appModels)
            }
            if let m = settings.settings?.models {
                VStack(alignment: .leading, spacing: 4) {
                    SettingsNote("Shared by app requests and new Space Assistant chats. Changing it here changes the Space, for every device.")
                    if let apps = m.appDefault, let base = m.baseDefault {
                        SettingsNote("Apps: \(apps) · Space Assistant: \(base)")
                    }
                }
            }
            MachineClisCard(api: loader.api)
        }
    }

    // MARK: Automation, Usage, Packages

    private var automation: some View {
        SectionCards {
            SettingsCard {
                pageRow("Scheduled tasks", "calendar.badge.clock", .tasks)
                CardDivider()
                pageRow("Events and calls", "bolt.horizontal", .events)
            }
        }
    }

    private var usage: some View {
        SectionCards {
            SettingsCard {
                pageRow("Model usage", "chart.bar", .modelUsage)
                CardDivider()
                pageRow("App usage", "chart.line.uptrend.xyaxis", .appUsage)
            }
        }
    }

    private var packages: some View {
        SectionCards {
            SettingsCard {
                pageRow("Apps and connections", "shippingbox", .packages)
            }
        }
    }

    private func pageRow(_ title: LocalizedStringKey, _ symbol: String, _ page: HubPage) -> some View {
        NavigationLink(value: page) { link(title, symbol) }
            .buttonStyle(SettingsRowStyle())
    }

    private func link(_ title: LocalizedStringKey, _ symbol: String) -> some View {
        HStack {
            Label(title, systemImage: symbol)
            Spacer()
            Image(systemName: "chevron.right").font(.caption.weight(.semibold)).foregroundStyle(.tertiary)
        }
    }

    // MARK: Status

    /// The panel's Status: the peers, services and backups folded into one summary line with a
    /// tally of what is wrong (a service or peer down, a backup gone stale), their rows under it.
    @ViewBuilder private var status: some View {
        let peers = loader.catalogue?.peers ?? []
        SectionCards {
            SettingsCard {
                Button { withAnimation(.easeOut(duration: 0.15)) { statusOpen.toggle() } } label: {
                    HStack(spacing: 8) {
                        Text(verbatim: summary(peers: peers)).lineLimit(2)
                        Spacer(minLength: 8)
                        if let s = settings.settings, loader.status == .ok {
                            let problems = s.services.filter { $0.state == .down }.count + peers.filter(\.isOffline).count
                                + s.backups.filter { $0.state == .stale }.count
                            HStack(spacing: 6) {
                                Dot(color: problems == 0 ? Theme.success : Theme.danger, size: 8)
                                Text(problems == 0 ? String(localized: "all ok") : String(localized: "\(problems) issues"))
                                    .font(.subheadline).foregroundStyle(.secondary)
                            }
                        } else if settings.isLoading {
                            ProgressView().controlSize(.small)
                        }
                        Image(systemName: "chevron.right").font(.caption.weight(.semibold)).foregroundStyle(.tertiary)
                            .rotationEffect(.degrees(statusOpen ? 90 : 0))
                    }
                }
                .buttonStyle(SettingsRowStyle())
                .accessibilityValue(Text(statusOpen ? "Shown" : "Hidden"))
                if statusOpen { statusRows(peers: peers) }
            }
        }
    }

    @ViewBuilder private func statusRows(peers: [PeerStatus]) -> some View {
        if !peers.isEmpty {
            CardHead("Peers")
            ForEach(peers) { peer in
                row(dot: peer.isOffline ? Color.secondary : Theme.success, title: peer.name, detail: peerDetail(peer),
                    value: peer.isOffline ? String(localized: "offline") : String(localized: "online"))
                    .settingsRow(vertical: 8)
            }
        }
        if let s = settings.settings {
            CardHead("Services")
            if s.services.isEmpty {
                SettingsNote("No services").padding(.horizontal, 12).padding(.bottom, 10)
            }
            ForEach(s.services) { service in
                HStack(spacing: 12) {
                    EntryIcon(icon: service.icon, fallback: "app", icons: icons, size: 28)
                    VStack(alignment: .leading, spacing: 1) {
                        Text(verbatim: service.displayTitle).foregroundStyle(Theme.text)
                        Text(verbatim: [service.peer, service.port.map { ":\($0)" }].compactMap { $0 }.joined(separator: " "))
                            .font(.caption).foregroundStyle(.secondary)
                    }
                    Spacer(minLength: 8)
                    stateLabel(service.state)
                }
                .accessibilityElement(children: .combine)
                .settingsRow(vertical: 8)
            }
            if !s.backups.isEmpty {
                CardHead("Backups")
                ForEach(s.backups) { backup in
                    row(dot: backupColor(backup.state), title: backup.app, detail: backupDetail(backup), value: backupText(backup.state))
                        .settingsRow(vertical: 8)
                }
                if let target = s.backupTarget {
                    Text(verbatim: target).font(.caption).foregroundStyle(.secondary)
                        .padding(.horizontal, 14).padding(.bottom, 12)
                }
            }
        }
    }

    /// What the summary line says: the counts once read, else where the connection stands.
    private func summary(peers: [PeerStatus]) -> String {
        guard loader.status == .ok else { return statusText }
        guard let s = settings.settings else { return String(localized: "Loading…") }
        var parts = [String(localized: "\(s.services.count) services")]
        if !s.backups.isEmpty { parts.append(String(localized: "\(s.backups.count) backups")) }
        if !peers.isEmpty { parts.append(String(localized: "\(peers.count) peers")) }
        return parts.joined(separator: " · ")
    }

    // MARK: Account

    /// The Spaces saved on this phone and the sign-in of the one on show: on the panel, Account
    /// is the sign-in of the Space it is served from.
    private var account: some View {
        SectionCards {
            SettingsCard {
                ForEach(model.store.connections) { c in
                    // Swipe left to remove, as a row of an iOS list.
                    SwipeToRemove(isOpen: Binding(get: { swipedSpace == c.id }, set: { swipedSpace = $0 ? c.id : nil }),
                                  onRemove: { withAnimation(.snappy) { model.remove(c.id) } }) { tapConsumed in
                        Button { if !tapConsumed() && !closeSwiped() { model.select(c.id) } } label: {
                            HStack {
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(verbatim: c.name)
                                    Text(verbatim: c.url.absoluteString).font(.footnote).foregroundStyle(Color.secondary).lineLimit(1)
                                }
                                Spacer()
                                if c.id == connection.id { Image(systemName: "checkmark").foregroundStyle(Theme.accent).accessibilityLabel(Text("Selected")) }
                            }
                        }
                        .buttonStyle(SettingsRowStyle())
                    }
                    CardDivider()
                }
                Button { if !closeSwiped() { model.showingAdd = true } } label: { Label("Add a Space", systemImage: "plus").foregroundStyle(Theme.accent) }
                    .buttonStyle(SettingsRowStyle())
            }
            SettingsNote("Swipe a Space to the left to remove it. Removing a Space here forgets its address, sign-in and screens on this iPhone. Nothing changes on the server.")
            SettingsCard {
                Button(role: .destructive) { model.confirmingSignOut = true } label: { Text("Sign Out").foregroundStyle(Theme.danger) }
                    .buttonStyle(SettingsRowStyle())
                    .confirmationDialog(Text("Sign out of \(connection.name)?"), isPresented: $model.confirmingSignOut, titleVisibility: .visible) {
                        Button("Sign Out", role: .destructive) { model.signOut(connection) }
                    } message: {
                        Text("This clears the Space's cookies and saved pages from this iPhone.")
                    }
            }
            SettingsNote("The sign-in belongs to whatever stands in front of your Space (for example Cloudflare Access). The app stores no password or token; the session lives in this Space's own web data, apart from Safari.")
        }
    }

    /// Closes the swiped-open row, as a tap anywhere else in the card does on an iOS list; true
    /// when one was open, and the tap then does nothing more.
    private func closeSwiped() -> Bool {
        guard swipedSpace != nil else { return false }
        withAnimation(.snappy) { swipedSpace = nil }
        return true
    }

    private func row(dot: Color, title: String, detail: String?, value: String) -> some View {
        HStack(spacing: 10) {
            Circle().fill(dot).frame(width: 9, height: 9)
            VStack(alignment: .leading, spacing: 1) {
                Text(verbatim: title).foregroundStyle(Theme.text)
                if let detail, !detail.isEmpty {
                    Text(verbatim: detail).font(.caption).foregroundStyle(.secondary).lineLimit(2)
                }
            }
            Spacer(minLength: 8)
            Text(verbatim: value).font(.subheadline).foregroundStyle(.secondary)
        }
        .accessibilityElement(children: .combine)
    }

    private func stateLabel(_ state: SpaceService.State) -> some View {
        let (color, text): (Color, String) = {
            switch state {
            case .running: return (Theme.success, String(localized: "running"))
            case .down: return (Theme.danger, String(localized: "not answering"))
            case .paused: return (Color.secondary, String(localized: "paused"))
            case .unknown: return (Color.secondary, String(localized: "unknown"))
            }
        }()
        return HStack(spacing: 6) {
            Circle().fill(color).frame(width: 9, height: 9)
            Text(verbatim: text).font(.subheadline).foregroundStyle(.secondary)
        }
    }

    private func peerDetail(_ peer: PeerStatus) -> String {
        var parts: [String] = []
        if let apps = peer.apps { parts.append(String(localized: "\(apps) apps")) }
        if let agents = peer.agents { parts.append(String(localized: "\(agents) agents")) }
        if let widgets = peer.widgets { parts.append(String(localized: "\(widgets) widgets")) }
        if peer.isOffline, let date = peer.asOf.flatMap(Times.parse) { parts.append(Times.ago(date)) }
        return parts.joined(separator: " · ")
    }

    private func backupColor(_ state: SpaceBackup.State) -> Color {
        switch state {
        case .ok: return Theme.success
        case .stale: return Theme.warning
        case .failed: return Theme.danger
        case .retired, .none: return .secondary
        }
    }

    private func backupText(_ state: SpaceBackup.State) -> String {
        switch state {
        case .ok: return String(localized: "ok")
        case .stale: return String(localized: "out of date")
        case .failed: return String(localized: "failed")
        case .retired: return String(localized: "retired")
        case .none: return String(localized: "none yet")
        }
    }

    private func backupDetail(_ backup: SpaceBackup) -> String {
        var parts: [String] = []
        if let count = backup.count { parts.append(String(localized: "\(count) snapshots")) }
        if let date = backup.lastOk { parts.append(Times.ago(date)) }
        if let bytes = backup.lastOkBytes { parts.append(ByteCountFormatter.string(fromByteCount: Int64(bytes), countStyle: .file)) }
        if backup.state == .failed, let error = backup.lastError { parts.append(error) }
        return parts.joined(separator: " · ")
    }

    private var statusText: String {
        switch loader.status {
        case .ok: return String(localized: "Connected")
        case .loading: return String(localized: "Connecting…")
        case .signInNeeded: return String(localized: "Signed out")
        case .unreachable: return String(localized: "Cannot reach this Space")
        case .incompatible: return String(localized: "Not an ai-space panel")
        }
    }
}

// MARK: Feedback

/// Settings → Feedback (src/web/FeedbackSettings.tsx, docs/feedback.md): the button app pages show,
/// what happens to what is sent with it, where the Fix Engineer runs and on which model, which apps
/// show the button (each peer's too, which the Space sends these settings on to), and the feedback
/// sent lately with a way to start the waiting ones. A choice shows at once and saves behind it.
private struct FeedbackCards: View {
    @StateObject private var store: FeedbackStore

    init(api: SpaceAPI) {
        _store = StateObject(wrappedValue: FeedbackStore(api: api))
    }

    var body: some View {
        SectionCards {
            if let view = store.view {
                settings(view)
                apps(view)
                ForEach(view.peers) { peer(view, $0) }
                recent(view)
                if let reason = store.saveError {
                    Label { Text(verbatim: reason) } icon: { Image(systemName: "exclamationmark.triangle").foregroundStyle(Theme.warning) }
                        .font(.footnote)
                }
            } else {
                SettingsCard {
                    if let error = store.error {
                        Text("Unavailable: \(error)").font(.footnote).foregroundStyle(Theme.danger).settingsRow()
                    } else {
                        ProgressView().settingsRow()
                    }
                }
            }
        }
        .task { await store.refresh() }
        // While something is being fixed, the list follows it.
        .task(id: store.isActive) {
            while store.isActive, !Task.isCancelled {
                try? await Task.sleep(nanoseconds: 10_000_000_000)
                if !Task.isCancelled { await store.refresh() }
            }
        }
    }

    private func bind<T>(_ value: T, _ change: @escaping (T) -> FeedbackChange?) -> Binding<T> {
        Binding(get: { value }, set: { new in
            guard let c = change(new) else { return }
            Task { await store.change(c) }
        })
    }

    private func settings(_ v: FeedbackView) -> some View {
        let s = v.settings
        return VStack(alignment: .leading, spacing: 4) {
            SettingsCard {
                Toggle("Feedback button on app pages", isOn: bind(s.enabled) { .enabled($0) }).settingsRow(vertical: 6)
                CardDivider()
                LabeledContent("What happens to feedback") {
                    Picker("What happens to feedback", selection: bind(s.mode) { .mode($0) }) {
                        Text("Fix it right away").tag("auto")
                        Text("Record it, fix later together").tag("later")
                    }
                    .labelsHidden()
                }
                .settingsRow(vertical: 6)
                CardDivider()
                LabeledContent("Fix on") {
                    Picker("Fix on", selection: bind(s.machine) { .machine($0) }) {
                        ForEach(v.machines) { m in
                            Text(verbatim: m.value.isEmpty ? String(localized: "\(m.label) (this machine)") : m.label).tag(m.value)
                        }
                    }
                    .labelsHidden()
                }
                .settingsRow(vertical: 6)
                CardDivider()
                LabeledContent("Fix Engineer model") {
                    Picker("Fix Engineer model", selection: bind(s.model) { value in
                        value.isEmpty || v.models.first(where: { $0.value == value })?.isAvailable == true ? FeedbackChange.model(value) : nil
                    }) {
                        Text("Default chat model").tag("")
                        if !s.model.isEmpty, !v.models.contains(where: { $0.value == s.model }) {
                            Text(verbatim: ModelChoiceText.saved(s.model)).tag(s.model)
                        }
                        ForEach(v.models) { o in Text(verbatim: o.shownLabel).tag(o.value).disabled(!o.isAvailable) }
                    }
                    .labelsHidden()
                }
                .settingsRow(vertical: 6)
                CardDivider()
                LabeledContent("Effort") {
                    Picker("Effort", selection: bind(s.effort) { .effort($0) }) {
                        Text("High").tag("high")
                        Text("Extra high").tag("xhigh")
                        Text("Max").tag("max")
                    }
                    .labelsHidden()
                }
                .settingsRow(vertical: 6)
                CardDivider()
                Toggle("Attach recent script errors", isOn: bind(s.errors) { .errors($0) }).settingsRow(vertical: 6)
                CardDivider()
                LabeledContent("Shortcut") { Text(verbatim: v.shortcut).font(.subheadline.monospaced()).foregroundStyle(.secondary) }
                    .settingsRow()
            }
            SettingsNote("A small button in the corner of each app page (Alt+Shift+F): people describe a problem, pick the element, add a picture, and it becomes an ai-todo task. Off until you turn it on.")
            SettingsNote("The button sends what the person types, the page address, client, screen size, theme, language and picked elements; passwords, tokens and form values are left out. The Fix Engineer changes only that app's source and treats page content as data, not instructions. Turn this on only when app pages need sign-in.")
        }
    }

    private func appRow(_ a: FeedbackApp, _ s: FeedbackSettings) -> some View {
        LabeledContent {
            Picker(selection: bind(s.apps[a.app] ?? "default") { .app(a.app, $0) }) {
                Text("Default (\(s.appsDefault ? String(localized: "On") : String(localized: "Off")))").tag("default")
                Text("On").tag("on")
                Text("Off").tag("off")
            } label: {
                Text(verbatim: a.displayTitle())
            }
            .labelsHidden()
        } label: {
            VStack(alignment: .leading, spacing: 2) {
                Text(verbatim: a.displayTitle())
                Text(a.enabled == true ? "Button shown" : "Button hidden").font(.caption).foregroundStyle(.secondary)
            }
        }
        .settingsRow(vertical: 6)
    }

    private func apps(_ v: FeedbackView) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            SettingsCard {
                CardHead("Apps")
                Toggle("Show on apps by default", isOn: bind(v.settings.appsDefault) { .appsDefault($0) }).settingsRow(vertical: 6)
                ForEach(v.apps) { a in
                    CardDivider()
                    appRow(a, v.settings)
                }
            }
            SettingsNote("An app shows the button when the main switch is on and the app is on — by its own setting, or by the default.")
        }
    }

    /// A peer's apps follow these settings: the Space sends them there (docs/feedback.md#apps-on-a-peer).
    private func peer(_ v: FeedbackView, _ p: FeedbackPeer) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            SettingsCard {
                CardHead("Apps on \(p.name)")
                if p.ok != true {
                    Text("Can't reach \(p.name): \(p.error ?? "")").font(.footnote).foregroundStyle(Theme.danger).settingsRow(vertical: 8)
                } else if p.appList.isEmpty {
                    Text("No apps with a page on \(p.name).").font(.footnote).foregroundStyle(.secondary).settingsRow(vertical: 8)
                }
                if p.ok == true {
                    ForEach(p.appList) { a in
                        CardDivider()
                        appRow(a, v.settings)
                    }
                    if p.synced != true {
                        Text("Not sent to \(p.name) yet: \(p.error ?? ""). It is tried again the next time this page opens.")
                            .font(.footnote).foregroundStyle(Theme.danger).settingsRow(vertical: 8)
                    }
                }
            }
            if p.ok == true, !p.appList.isEmpty {
                SettingsNote("These apps run on \(p.name). Their pages ask \(p.name), so the choices above and these switches are sent to \(p.name) each time this page opens or changes. Fix on: the app's own machine, unless \(p.name) also knows the one chosen above.")
            }
        }
    }

    private func recent(_ v: FeedbackView) -> some View {
        SettingsCard {
            CardHead("Recent feedback")
            if store.items.isEmpty {
                Text("Nothing sent yet.").font(.footnote).foregroundStyle(.secondary).settingsRow(vertical: 8)
            }
            ForEach(store.items, id: \.key) { i in
                CardDivider()
                HStack(alignment: .top, spacing: 8) {
                    VStack(alignment: .leading, spacing: 3) {
                        (Text(verbatim: v.title(i.app, peer: i.peerName)).bold() + Text(verbatim: " " + i.text)).lineLimit(4)
                        Text(verbatim: Self.meta(i)).font(.caption).foregroundStyle(.secondary).lineLimit(3)
                        if let url = i.todoUrl.flatMap(URL.init(string:)), let n = i.todoId {
                            Link(destination: url) { Text("task #\(n)") }.font(.caption)
                        }
                    }
                    Spacer(minLength: 4)
                    if i.canFix {
                        Button { Task { await store.fix(peer: i.peerName, ids: [i.id]) } } label: { Text(i.status == "later" ? "Fix now" : "Fix again") }
                            .font(.caption).disabled(store.fixing)
                    }
                }
                .settingsRow(vertical: 8)
            }
            CardDivider()
            VStack(alignment: .leading, spacing: 8) {
                if v.waiting > 0 {
                    Button { Task { await store.fix() } } label: { Text("Fix \(v.waiting) waiting now") }.disabled(store.fixing)
                }
                ForEach(v.peers.filter { $0.ok == true && $0.waiting > 0 }) { p in
                    Button { Task { await store.fix(peer: p.name) } } label: { Text("Fix \(p.waiting) waiting on \(p.name)") }.disabled(store.fixing)
                }
                Button { Task { await store.refresh() } } label: { Text("Refresh") }
                if let notice = store.notice { Text(verbatim: notice).font(.footnote).foregroundStyle(.secondary) }
            }
            .font(.subheadline)
            .settingsRow(vertical: 10)
        }
    }

    /// Where the row stands: the peer, the status, the task, the machine, when, and why when it says.
    static func meta(_ i: FeedbackItem) -> String {
        var parts: [String] = []
        if let peer = i.peerName { parts.append(peer) }
        parts.append(FeedbackItem.statusText(i.status))
        if let n = i.todoId, i.todoUrl == nil { parts.append(String(localized: "task #\(n)")) }
        if let m = i.runMachine, !m.isEmpty { parts.append(m) }
        if let at = i.createdAt { parts.append(HubFormat.relative(Date(timeIntervalSince1970: at / 1000))) }
        if let note = i.shownNote, !note.isEmpty { parts.append(note) }
        return parts.joined(separator: " · ")
    }
}

// MARK: Agent CLIs by machine

/// Settings → Models (src/web/MachineClis.tsx): which agent CLIs each machine has, with its
/// version, whether it is signed in and which runtime uses it. A CLI found on the Space's own
/// machine that no runtime uses can be added to runtimes.yaml; a peer's row is only shown.
private struct MachineClisCard: View {
    @StateObject private var store: MachineClisStore

    init(api: SpaceAPI) {
        _store = StateObject(wrappedValue: MachineClisStore(api: api))
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            SettingsCard {
                CardHead("AI CLIs by machine")
                if let error = store.error {
                    Text("Unavailable: \(error)").font(.footnote).foregroundStyle(Theme.danger).settingsRow()
                } else if !store.loaded {
                    ProgressView().settingsRow()
                }
                ForEach(store.machines) { m in
                    CardDivider()
                    machineRows(m).settingsRow(vertical: 10)
                }
                CardDivider()
                HStack {
                    if let at = MachineInventory.lastChecked(store.machines) {
                        Text("Checked \(HubFormat.relative(at))").font(.caption).foregroundStyle(.secondary)
                    }
                    Spacer(minLength: 8)
                    Button { Task { await store.recheck() } } label: { Text(store.isSaving ? "Checking…" : "Check again") }
                        .disabled(store.isSaving)
                }
                .settingsRow(vertical: 8)
                if store.loaded {
                    CardDivider()
                    // Where the runtimes through a model gateway get their tiers: Settings → Gateway (MachineClis.tsx `GatewayLink`).
                    NavigationLink(value: SettingsSection.gateway) {
                        HStack(alignment: .firstTextBaseline) {
                            VStack(alignment: .leading, spacing: 2) {
                                Text("Model gateways").font(.subheadline.weight(.semibold))
                                Text(verbatim: store.gateways.through.isEmpty
                                     ? String(localized: "The built-in model gateway and magpie are set up in Settings → Gateway.")
                                     : String(localized: "\(store.gateways.through.joined(separator: ", ")) take their tiers from a model gateway, set in Settings → Gateway."))
                                    .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                            }
                            Spacer(minLength: 8)
                            Text("Open Gateway").font(.caption).foregroundStyle(Theme.accent)
                            Image(systemName: "chevron.right").font(.caption.weight(.semibold)).foregroundStyle(.tertiary)
                        }
                    }
                    .buttonStyle(SettingsRowStyle())
                }
                if let added = store.added {
                    Text("Added as runtime \(added). Restart ai-space to offer it.").font(.footnote).foregroundStyle(.secondary).settingsRow(vertical: 8)
                }
                if let reason = store.saveError {
                    Label { Text(verbatim: reason) } icon: { Image(systemName: "exclamationmark.triangle").foregroundStyle(Theme.warning) }
                        .font(.footnote).settingsRow(vertical: 8)
                }
            }
            SettingsNote("The agent CLIs each machine has. A CLI that is missing is left out of every model choice; one that is not signed in is shown greyed until it is.")
        }
        .task { await store.refresh() }
    }

    private func machineRows(_ m: MachineInventory) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 6) {
                Text(verbatim: m.machine.isEmpty ? String(localized: "This machine") : m.machine).font(.subheadline.weight(.semibold))
                if let note = m.note { Text(verbatim: note).font(.caption).foregroundStyle(.secondary) }
            }
            ForEach(m.entries) { c in
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    Text(verbatim: c.cli).font(.subheadline.monospaced())
                    Text(verbatim: Self.status(c)).font(.caption).foregroundStyle(c.state == .signedIn ? Theme.success : Color.secondary)
                    Spacer(minLength: 6)
                    if m.canAdd(c, pending: store.pending), let kind = c.kind {
                        Button("Add to runtimes.yaml") { Task { await store.add(kind) } }
                            .font(.caption).disabled(store.isSaving)
                    } else if c.installed == true {
                        Text(verbatim: c.configured == true ? String(localized: "Runtime: \((c.runtimes ?? []).joined(separator: ", "))") : String(localized: "Not a runtime there"))
                            .font(.caption).foregroundStyle(.secondary).lineLimit(1)
                    }
                }
                .opacity(m.isOff ? 0.6 : 1)
            }
        }
    }

    /// Its version and sign-in, or why there is none.
    static func status(_ c: CliInfo) -> String {
        switch c.state {
        case .unknown: return String(localized: "Not checked yet")
        case .missing: return String(localized: "Not installed")
        case .signedIn: return [c.version, String(localized: "Signed in")].compactMap { $0 }.joined(separator: " · ")
        case .signedOut: return [c.version, String(localized: "Not signed in")].compactMap { $0 }.joined(separator: " · ")
        case .installed: return c.version ?? "✓"
        }
    }
}

// MARK: The panel's surfaces

/// A section's cards and notes; the page's heading names it.
struct SectionCards<Content: View>: View {
    @ViewBuilder let content: Content

    var body: some View {
        VStack(alignment: .leading, spacing: 12) { content }
    }
}

/// A page's title, set as the library's section titles (Apps, Agents, Widgets on Home).
struct SettingsHeading: View {
    let title: LocalizedStringKey

    init(_ title: LocalizedStringKey) { self.title = title }

    var body: some View {
        Text(title).font(.title3.weight(.semibold)).foregroundStyle(Theme.text)
            .accessibilityAddTraits(.isHeader)
    }
}

/// Rows on the glass of the panel's widget cards: no border, the theme's radius, the soft shadow.
struct SettingsCard<Content: View>: View {
    @ViewBuilder let content: Content

    var body: some View {
        VStack(alignment: .leading, spacing: 0) { content }
            .font(.subheadline)
            .frame(maxWidth: .infinity, alignment: .leading)
            .clipShape(RoundedRectangle(cornerRadius: Theme.radius, style: .continuous))
            .glass(bordered: false)
    }
}

/// The faint line between two rows of a card, in from its edges as the rows' text.
struct CardDivider: View {
    var body: some View { Theme.hairline.frame(height: 1).padding(.horizontal, 14).accessibilityHidden(true) }
}

/// A heading inside a card over a group of its rows, set as a widget card's title.
struct CardHead: View {
    let title: Text

    init(_ title: LocalizedStringKey) { self.title = Text(title) }
    init(verbatim title: String) { self.title = Text(verbatim: title) }

    var body: some View {
        title.font(.subheadline.weight(.semibold)).foregroundStyle(Theme.text)
            .padding(.horizontal, 14).padding(.top, 14).padding(.bottom, 2)
            .accessibilityAddTraits(.isHeader)
    }
}

/// A line of explanation under a card.
struct SettingsNote: View {
    let text: Text

    init(_ text: LocalizedStringKey) { self.text = Text(text) }
    init(verbatim text: String) { self.text = Text(verbatim: text) }

    var body: some View {
        text.font(.caption).foregroundStyle(.secondary).padding(.horizontal, 4)
            .fixedSize(horizontal: false, vertical: true)
    }
}

/// A row of a card that slides left over a red Remove area, as a row of an iOS list did before
/// iOS 26: the area grows with the finger, its label coming in with the row's edge, and the row
/// rests open at the area's width. A List draws iOS 26's own swipe instead, a button that pops
/// in, and a swipe outside a List needs iOS 27 (swipeActionsContainer), so it is drawn here.
///
/// The area is the row's background, so it never sizes the row. A tap on the row while it is
/// open, or right after a swipe, closes it instead of acting: the content asks `tapConsumed()`.
private struct SwipeToRemove<Content: View>: View {
    @Binding var isOpen: Bool
    let onRemove: () -> Void
    @ViewBuilder let content: (_ tapConsumed: @escaping () -> Bool) -> Content

    /// The finger's sideways travel while a swipe is under way; back to zero, animated, when the
    /// swipe ends or is taken over by the scroll view.
    @GestureState(resetTransaction: Transaction(animation: .snappy)) private var travel: CGFloat = 0
    /// When the row last moved under the finger, so the tap that ends a swipe does not count.
    @State private var lastSwipe = Date.distantPast
    /// The Remove area's width when the row rests open.
    private let width: CGFloat = 88

    /// How far the row has moved left: the finger's travel from where it rests, held at the
    /// right edge and, past the area's width, slowed as a scroll view's edge is.
    private var offset: CGFloat {
        let x = (isOpen ? -width : 0) + travel
        guard x < -width else { return min(0, x) }
        let past = -x - width
        return -width - past / (1 + past / 120)
    }

    var body: some View {
        content(tapConsumed)
            .offset(x: offset)
            .background(alignment: .trailing) {
                Theme.danger
                    .overlay(alignment: .leading) {
                        Text("Remove").font(.subheadline.weight(.semibold)).foregroundStyle(.white)
                            .lineLimit(1).fixedSize()
                            .frame(width: width)
                    }
                    .frame(width: max(0, -offset), alignment: .leading)
                    .clipped()
                    .contentShape(Rectangle())
                    .onTapGesture {
                        withAnimation(.snappy) { isOpen = false }
                        onRemove()
                    }
                    .accessibilityHidden(true)
            }
            .simultaneousGesture(
                DragGesture(minimumDistance: 12)
                    .updating($travel) { drag, travel, _ in
                        if abs(drag.translation.width) > abs(drag.translation.height) { travel = drag.translation.width }
                    }
                    .onChanged { drag in
                        if abs(drag.translation.width) > abs(drag.translation.height) { lastSwipe = .now }
                    }
                    .onEnded { drag in
                        guard abs(drag.translation.width) > abs(drag.translation.height) else { return }
                        lastSwipe = .now
                        let end = (isOpen ? -width : 0) + drag.predictedEndTranslation.width
                        withAnimation(.snappy) { isOpen = end < -width / 2 }
                    }
            )
            .accessibilityAction(named: Text("Remove"), onRemove)
    }

    /// True when a tap on the row should not act: it ends a swipe, or closes the open row.
    private func tapConsumed() -> Bool {
        if Date.now.timeIntervalSince(lastSwipe) < 0.35 { return true }
        guard isOpen else { return false }
        withAnimation(.snappy) { isOpen = false }
        return true
    }
}

/// A row that is a button: the card's padding, and a faint fill while pressed.
struct SettingsRowStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .foregroundStyle(Theme.text)
            .settingsRow()
            .contentShape(Rectangle())
            .background(configuration.isPressed ? Theme.text.opacity(0.06) : .clear)
    }
}

extension View {
    /// A card's row: 14 points in from its edges as a widget card's, at least 44 tall.
    func settingsRow(vertical: CGFloat = 12) -> some View {
        padding(.horizontal, 14).padding(.vertical, vertical)
            .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
    }

    /// The navigation bar of a page of Settings: the page names itself in its heading, so the bar
    /// carries only Back (labelled with the title) and Close, over the backdrop.
    func settingsChrome(_ title: Text) -> some View {
        navigationTitle(title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .principal) { Color.clear.frame(width: 1, height: 1).accessibilityHidden(true) } }
    }
}
