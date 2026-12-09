import SwiftUI

/// The App Store (docs/app-catalog.md#the-app-store, src/web/Store.tsx), drawn by the phone:
/// Discover, Installed and Updates with a search, an app's details with every change it can take,
/// Batch Install and Update all, the step an install is on, and the owner's yes to an untrusted
/// publisher or to an update over source they changed. The requests are AppStoreStore's.
struct StorePage: View {
    @ObservedObject var model: AppModel
    let connection: Connection
    @ObservedObject var store: AppStoreStore
    @ObservedObject var loader: CatalogueLoader
    let icons: IconStore

    var body: some View {
        List {
            Group {
                if store.view == nil {
                    Section {
                        if let error = store.error {
                            Label { Text("Couldn't load this: \(error)") } icon: { Image(systemName: "exclamationmark.triangle").foregroundStyle(Theme.warning) }
                                .font(.footnote)
                            Button("Retry") { Task { await store.reread() } }
                        } else {
                            HStack(spacing: 10) {
                                ProgressView()
                                Text("Reading the app catalog…").foregroundStyle(.secondary)
                            }
                        }
                    }
                }
                if let v = store.view { content(v) }
            }
            .hubRows()
        }
        .navigationTitle(Text("App Store"))
        .searchable(text: $store.query, prompt: Text("Search apps"))
        .toolbar {
            ToolbarItemGroup(placement: .primaryAction) {
                if store.canSelect {
                    Button(store.ticking ? "Cancel" : "Batch Install") { store.selecting.toggle() }
                        .disabled(store.busy)
                }
                Button { Task { await store.reread() } } label: {
                    if store.isLoading && !store.busy { ProgressView() } else { Image(systemName: "arrow.clockwise") }
                }
                .accessibilityLabel(Text("Refresh"))
                .disabled(store.busy || store.view == nil)
            }
        }
        .safeAreaInset(edge: .bottom) {
            if store.ticking && !store.picked.isEmpty {
                Button { Task { await store.installPicked() } } label: {
                    Text(store.busy ? "Installing…" : "Install \(store.picked.count) chosen").frame(maxWidth: .infinity)
                }
                .buttonStyle(.borderedProminent).controlSize(.large)
                .disabled(store.busy)
                .padding(.horizontal, 16).padding(.bottom, 8)
            }
        }
        .refreshable { await store.reread() }
        .task { await store.refresh() }
        .navigationDestination(isPresented: Binding(get: { store.detail != nil }, set: { if !$0 { store.detail = nil } })) {
            if let name = store.detail {
                StoreDetail(model: model, connection: connection, store: store, loader: loader, icons: icons, name: name)
            }
        }
        // The questions present from the page on top: this one, or the details pushed over it.
        .modifier(StoreAsks(store: store, active: store.detail == nil))
        .modifier(StoreOnShow(store: store))
    }

    @ViewBuilder private func content(_ v: StoreView) -> some View {
        if v.sources.isEmpty {
            Section { Text("No app catalog is set for this Space (SPACE_APP_CATALOG=none).").foregroundStyle(.secondary) }
        } else {
            Section {
                Picker(selection: $store.tab) {
                    Text("Discover").tag(StoreTab.discover)
                    Text("Installed").tag(StoreTab.installed)
                    Text(store.updates.isEmpty ? "Updates" : "Updates (\(store.updates.count))").tag(StoreTab.updates)
                } label: { Text("App Store") }
                .pickerStyle(.segmented)
                .listRowBackground(Color.clear)
                .listRowInsets(EdgeInsets())
            } footer: {
                if let at = v.readAt { Text("catalog read \(Times.ago(at))") }
            }
        }
        ForEach(v.broken, id: \.url) { s in
            Section {
                Label {
                    VStack(alignment: .leading, spacing: 3) {
                        Text(s.stale == true ? "The app catalog could not be reached; showing the last copy." : "The app catalog could not be reached.")
                        if let e = s.error { Text(verbatim: e).font(.caption.monospaced()).foregroundStyle(.secondary) }
                    }
                } icon: { Image(systemName: "exclamationmark.triangle").foregroundStyle(Theme.warning) }
                .font(.footnote)
            }
        }
        if !v.sources.isEmpty && v.apps.isEmpty && v.broken.isEmpty {
            Section { Text("The app catalog lists no apps.").foregroundStyle(.secondary) }
        }
        if !store.failure.isEmpty {
            Section { Text(verbatim: store.failure).font(.footnote).foregroundStyle(Theme.danger) }
        }
        if !v.sources.isEmpty {
            if store.tab == .updates && !store.updates.isEmpty {
                Section {
                    HStack {
                        Text("\(store.updates.count) apps have a newer release.").font(.subheadline).foregroundStyle(.secondary)
                        Spacer(minLength: 8)
                        Button {
                            Task { await store.updateAll() }
                        } label: {
                            if store.busy, store.working?.how == .upgrade, let app = store.working?.app { Text("Updating \(app)…") } else { Text("Update all") }
                        }
                        .buttonStyle(.borderedProminent).disabled(store.busy)
                    }
                }
            }
            let shown = store.shown
            if !v.apps.isEmpty && shown.isEmpty {
                Section {
                    Text(!store.query.trimmingCharacters(in: .whitespaces).isEmpty ? "No app matches."
                         : store.tab == .installed ? "No app from the catalog is installed on this Space yet." : "Everything is up to date.")
                        .foregroundStyle(.secondary)
                }
            }
            if !shown.isEmpty {
                Section {
                    ForEach(shown) { app in
                        StoreCard(model: model, store: store, loader: loader, icons: icons, app: app, git: v.git)
                    }
                }
            }
            if !store.done.isEmpty {
                Section { Text("Done: \(store.done.joined(separator: ", "))").font(.footnote).foregroundStyle(.secondary) }
            }
        }
    }
}

/// While a Store page is on show and the app in front, the step of a change is read.
private struct StoreOnShow: ViewModifier {
    @ObservedObject var store: AppStoreStore
    @Environment(\.scenePhase) private var phase

    func body(content: Content) -> some View {
        content
            .onAppear { store.page(shown: true) }
            .onDisappear { store.page(shown: false) }
            .onChange(of: phase) { _, p in store.scene(active: p == .active) }
    }
}

/// The owner's yes, asked over the page: a publisher this Space does not trust yet, or source they
/// changed. Attached to the list and to the details pushed over it; only the one on top (`active`)
/// presents, as a question from a page under another may not show.
private struct StoreAsks: ViewModifier {
    @ObservedObject var store: AppStoreStore
    var active = true

    func body(content: Content) -> some View {
        content
            .alert(Text("Trust this publisher?"), isPresented: Binding(get: { active && store.askTrust != nil }, set: { if !$0, active, store.askTrust != nil { store.answer(false) } }), presenting: store.askTrust) { _ in
                Button("Trust and go on") { store.answer(true) }
                Button("Cancel", role: .cancel) { store.answer(false) }
            } message: { ask in
                Text("\(ask.publisher.name) (key \(String(ask.publisher.keyId.prefix(16)))…) is not trusted by this Space yet. Trust this publisher and go on?")
            }
            .alert(Text("Update over your changes to \(store.askSource ?? "")?"), isPresented: Binding(get: { active && store.askSource != nil }, set: { if !$0, active, store.askSource != nil { store.answer(false) } }), presenting: store.askSource) { _ in
                Button("Take the update", role: .destructive) { store.answer(true) }
                Button("Keep mine", role: .cancel) { store.answer(false) }
            } message: { app in
                Text("You changed the source of \(app) (app-src/\(app)). The update runs the release's code, without your changes. Take it, and have your copy moved aside (nothing is deleted)?")
            }
    }
}

/// What the catalog says an app needs, in the panel's words; an unknown need as it is.
enum StoreText {
    static func need(_ n: String) -> String {
        switch n {
        case "model": return String(localized: "needs an AI model")
        case "agent-logs": return String(localized: "reads agent session logs")
        case "operator": return String(localized: "changes Space settings")
        case "s3": return String(localized: "can use an object store")
        case "git": return String(localized: "needs git")
        default: return n
        }
    }

    static func stage(_ p: StoreProgress) -> String {
        let step: String
        switch p.stage {
        case "download": step = String(localized: "Downloading")
        case "verify": step = String(localized: "Checking the checksum and signature")
        case "install": step = String(localized: "Installing and starting")
        case "source": step = String(localized: "Copying the source to app-src")
        case "clone": step = String(localized: "Cloning the repository")
        case "pull": step = String(localized: "Bringing the checkout forward")
        default: step = String(localized: "Building")
        }
        guard p.stage == "download", let received = p.received, received > 0 else { return step }
        if let total = p.total, total > 0 {
            return "\(step) · " + String(localized: "\(StoreRules.megabytes(received)) of \(StoreRules.megabytes(total))")
        }
        return "\(step) · \(StoreRules.megabytes(received))"
    }
}

/// Small labels in a row that wraps: what an app needs, what only works online.
struct StoreChips: View {
    let items: [String]
    var tint: Color = .secondary

    var body: some View {
        StoreFlow(spacing: 6) {
            ForEach(Array(items.enumerated()), id: \.offset) { _, text in
                Text(verbatim: text).font(.caption2.weight(.medium)).foregroundStyle(tint)
                    .padding(.horizontal, 7).padding(.vertical, 3)
                    .background(Theme.hairline, in: Capsule())
            }
        }
    }
}

/// Lays its children out in lines, wrapping at the width offered.
struct StoreFlow: Layout {
    var spacing: CGFloat = 6

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let width = proposal.width ?? .infinity
        var x: CGFloat = 0, y: CGFloat = 0, line: CGFloat = 0, widest: CGFloat = 0
        for s in subviews {
            let size = s.sizeThatFits(.unspecified)
            if x > 0 && x + size.width > width { x = 0; y += line + spacing; line = 0 }
            x += size.width + spacing
            line = max(line, size.height)
            widest = max(widest, x - spacing)
        }
        return CGSize(width: min(widest, width), height: y + line)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        var x = bounds.minX, y = bounds.minY, line: CGFloat = 0
        for s in subviews {
            let size = s.sizeThatFits(.unspecified)
            if x > bounds.minX && x + size.width > bounds.maxX { x = bounds.minX; y += line + spacing; line = 0 }
            s.place(at: CGPoint(x: x, y: y), proposal: ProposedViewSize(size))
            x += size.width + spacing
            line = max(line, size.height)
        }
    }
}

/// The step an install or upgrade is on, with a bar: filled by the bytes for a download, moving on its own otherwise.
struct StoreProgressLine: View {
    let progress: StoreProgress

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(verbatim: StoreText.stage(progress)).font(.caption).foregroundStyle(.secondary)
            if let f = progress.fraction { ProgressView(value: f) } else { ProgressView(value: nil as Double?).progressViewStyle(.linear) }
        }
        .accessibilityElement(children: .combine)
    }
}

/// One app in a list: icon, title, publisher, release, downloads, what it needs, and one button for its state.
private struct StoreCard: View {
    @ObservedObject var model: AppModel
    @ObservedObject var store: AppStoreStore
    @ObservedObject var loader: CatalogueLoader
    let icons: IconStore
    let app: StoreApp
    let git: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Button { store.detail = app.name } label: {
                HStack(alignment: .top, spacing: 12) {
                    EntryIcon(icon: app.icon, fallback: "shippingbox.fill", icons: icons, size: 52)
                    VStack(alignment: .leading, spacing: 3) {
                        HStack(spacing: 6) {
                            Text(verbatim: app.shownTitle).font(.headline).foregroundStyle(Theme.text).lineLimit(1)
                            if app.isRecommended { Badge(text: String(localized: "Recommended")) }
                        }
                        Text(verbatim: meta).font(.caption).foregroundStyle(.secondary).lineLimit(2)
                        Text(verbatim: app.description.text()).font(.subheadline).foregroundStyle(Theme.text.opacity(0.85))
                            .lineLimit(3).multilineTextAlignment(.leading)
                        if !app.needsList.isEmpty { StoreChips(items: app.needsList.map(StoreText.need)).padding(.top, 2) }
                    }
                    Spacer(minLength: 0)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(Text("Details of \(app.shownTitle)"))
            HStack(spacing: 10) {
                if let i = app.installed {
                    Text("Installed \(i.version)").font(.caption).foregroundStyle(.secondary)
                } else if store.ticking && app.state == .available {
                    Button {
                        if store.picked.contains(app.name) { store.picked.remove(app.name) } else { store.picked.insert(app.name) }
                    } label: {
                        Label("choose", systemImage: store.picked.contains(app.name) ? "checkmark.circle.fill" : "circle")
                            .font(.subheadline)
                    }
                    .buttonStyle(.borderless).disabled(store.busy)
                    .accessibilityLabel(Text("Choose \(app.shownTitle)"))
                }
                Spacer(minLength: 0)
                // While choosing, the tick is the card's one control.
                if !(store.ticking && app.state == .available) { stateButton }
            }
            if let p = store.progress(app.name) { StoreProgressLine(progress: p) }
        }
        .padding(.vertical, 6)
    }

    private var meta: String {
        var parts = [app.publisher.name, app.latest.map { "v\($0.version)" } ?? String(localized: "no release yet")]
        if let d = StoreRules.downloadsText(app.downloads) { parts.append(d) }
        if !app.publisher.trusted { parts.append(String(localized: "not trusted yet")) }
        return parts.joined(separator: " · ")
    }

    private var entry: CatalogueEntry? { loader.catalogue?.apps.first { $0.ref == app.name } }

    @ViewBuilder private var stateButton: some View {
        let doing = store.doing(app.name)
        switch StoreRules.cardButton(app, git: git, canOpen: entry != nil) {
        case .install:
            Button(doing == .install ? "Installing…" : "Install") { Task { await store.install(app.name, StoreRequest(withSource: true)) } }
                .buttonStyle(.borderedProminent).disabled(store.busy)
        case .upgrade:
            Button(doing == .upgrade ? "Updating…" : "Update to \(app.latest?.version ?? "")") { Task { await store.upgrade(app.name) } }
                .buttonStyle(.borderedProminent).disabled(store.busy)
        case .open:
            Button("Open") { if let entry { model.openFromCover(entry) } }.buttonStyle(.bordered)
        case .installed:
            Text("Installed").font(.caption).foregroundStyle(.secondary)
        case .fromSource:
            Button(doing == .source ? "Building…" : "From source") { Task { await store.install(app.name, .source) } }
                .buttonStyle(.bordered).disabled(store.busy)
        case .legacy:
            Text("deployed the old way").font(.caption).foregroundStyle(.secondary)
        case .unreleased:
            Text("no release yet").font(.caption).foregroundStyle(.secondary)
        }
    }
}

/// Everything about one app, and every change it can take (src/web/Store.tsx `Detail`).
struct StoreDetail: View {
    @ObservedObject var model: AppModel
    let connection: Connection
    @ObservedObject var store: AppStoreStore
    @ObservedObject var loader: CatalogueLoader
    let icons: IconStore
    let name: String

    var body: some View {
        List {
            Group {
                if let app = store.view?.app(name), let git = store.view?.git {
                    head(app)
                    if let shots = app.screenshots, !shots.isEmpty { screenshots(shots) }
                    actions(app, git: git)
                    facts(app)
                } else {
                    Text("Loading…").foregroundStyle(.secondary)
                }
            }
            .hubRows()
        }
        .navigationTitle(Text(verbatim: store.view?.app(name)?.shownTitle ?? name))
        .navigationBarTitleDisplayMode(.inline)
        .onAppear { store.withSource = true }
        .refreshable { await store.reread() }
        .modifier(StoreAsks(store: store))
        .modifier(StoreOnShow(store: store))
        .confirmationDialog(Text("Uninstall \(store.view?.app(name)?.shownTitle ?? name)?"),
                            isPresented: Binding(get: { store.confirmingRemove == name }, set: { if !$0 { store.confirmingRemove = nil } }),
                            titleVisibility: .visible) {
            Button(store.doing(name) == .remove ? "Uninstalling…" : "Uninstall", role: .destructive) { Task { await store.remove(name) } }
        } message: {
            Text("It stops and leaves the panel. Its data and its source in app-src/\(name) are kept.")
        }
    }

    private var entry: CatalogueEntry? { loader.catalogue?.apps.first { $0.ref == name } }

    private func head(_ app: StoreApp) -> some View {
        Section {
            HStack(alignment: .center, spacing: 14) {
                EntryIcon(icon: app.icon, fallback: "shippingbox.fill", icons: icons, size: 72)
                VStack(alignment: .leading, spacing: 4) {
                    Text(verbatim: app.shownTitle).font(.title3.weight(.semibold)).foregroundStyle(Theme.text)
                    Text(verbatim: "\(app.publisher.name) · \(app.publisher.trusted ? String(localized: "trusted") : String(localized: "not trusted yet"))")
                        .font(.subheadline).foregroundStyle(.secondary)
                    if app.isRecommended { Badge(text: String(localized: "Recommended")) }
                }
                Spacer(minLength: 0)
                if app.installed != nil, let entry {
                    Button("Open") { model.openFromCover(entry) }.buttonStyle(.borderedProminent)
                }
            }
            .padding(.vertical, 4)
            Text(verbatim: app.description.text()).font(.body).foregroundStyle(Theme.text).fixedSize(horizontal: false, vertical: true)
        }
    }

    private func screenshots(_ shots: [String]) -> some View {
        Section {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 10) {
                    ForEach(shots, id: \.self) { s in
                        AsyncImage(url: URL(string: s, relativeTo: connection.url)) { image in
                            image.resizable().scaledToFit()
                        } placeholder: {
                            Rectangle().fill(Theme.hairline)
                        }
                        .frame(height: 280)
                        .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
                    }
                }
                .padding(.vertical, 4)
            }
            .listRowInsets(EdgeInsets(top: 8, leading: 12, bottom: 8, trailing: 12))
        }
    }

    @ViewBuilder private func actions(_ app: StoreApp, git: Bool) -> some View {
        let doing = store.doing(app.name)
        let actions = StoreRules.actions(app, git: git)
        Section {
            if app.state == .legacy {
                Text("Deployed the old way; remove that deployment to install it from here.").font(.subheadline).foregroundStyle(.secondary)
            }
            ForEach(Array(actions.enumerated()), id: \.offset) { _, action in
                switch action {
                case .install:
                    Button { Task { await store.install(app.name, StoreRequest(withSource: StoreRules.offersWithSource(app) ? store.withSource : nil)) } } label: {
                        Text(doing == .install ? "Installing…" : "Install").frame(maxWidth: .infinity)
                    }
                    .buttonStyle(.borderedProminent).controlSize(.large)
                    if StoreRules.offersWithSource(app) {
                        Toggle("with source you can change", isOn: $store.withSource)
                    }
                case .upgrade:
                    Button { Task { await store.upgrade(app.name) } } label: {
                        Text(doing == .upgrade ? "Updating…" : "Update to \(app.latest?.version ?? "")").frame(maxWidth: .infinity)
                    }
                    .buttonStyle(.borderedProminent).controlSize(.large)
                case .replaceUpgrade:
                    VStack(alignment: .leading, spacing: 4) {
                        Button("Update over my changes") { Task { await store.upgrade(app.name, StoreRequest(replaceSource: true)) } }
                        Text("Your copy in app-src/\(app.name) is moved aside (nothing is deleted) and the release's takes its place.")
                            .font(.caption).foregroundStyle(.secondary)
                    }
                case .fromSource:
                    VStack(alignment: .leading, spacing: 4) {
                        Button(doing == .source ? "Building…" : "From source") { Task { await store.install(app.name, .source) } }
                        Text("Clone the app's repository into app-src/ and build it on this machine; you can change it there.")
                            .font(.caption).foregroundStyle(.secondary)
                    }
                case .rebuild:
                    VStack(alignment: .leading, spacing: 4) {
                        Button(doing == .source ? "Building…" : "Rebuild") { Task { await store.rebuild(app.name) } }
                        Text("Build what is in app-src/\(app.name) on this machine and run it; data is kept and the version before stays for a rollback.")
                            .font(.caption).foregroundStyle(.secondary)
                    }
                case .remove:
                    Button("Uninstall", role: .destructive) { store.confirmingRemove = app.name }
                }
            }
            if let p = store.progress(app.name) { StoreProgressLine(progress: p) }
            if !store.failure.isEmpty { Text(verbatim: store.failure).font(.footnote).foregroundStyle(Theme.danger) }
        }
        .disabled(store.busy)
    }

    private func facts(_ app: StoreApp) -> some View {
        let i = app.installed
        return Section {
            fact("Release", app.latest.map { $0.tag == "v\($0.version)" || $0.tag == $0.version ? "v\($0.version)" : "v\($0.version) (\($0.tag))" } ?? String(localized: "no release yet"))
            if let d = StoreRules.downloadsText(app.downloads) { fact("Downloads", d) }
            fact("On this Space", i.map { "\(String(localized: "Installed \($0.version)")) · \(origin($0))" } ?? String(localized: "not installed"))
            if let i { fact("store.sourceDir", source(i, app: app.name)) }
            VStack(alignment: .leading, spacing: 3) {
                Text("Publisher").font(.caption).foregroundStyle(.secondary)
                HStack(spacing: 4) {
                    if let url = app.publisher.url.flatMap(URL.init(string:)) {
                        Button(app.publisher.name) { model.openInBrowser(url) }.buttonStyle(.borderless)
                    } else {
                        Text(verbatim: app.publisher.name)
                    }
                    Text(verbatim: "· \(app.publisher.trusted ? String(localized: "trusted") : String(localized: "not trusted yet"))").foregroundStyle(.secondary)
                }
                Text(verbatim: "\(app.publisher.keyId.prefix(16))…").font(.caption.monospaced()).foregroundStyle(.secondary)
            }
            VStack(alignment: .leading, spacing: 5) {
                Text("Needs").font(.caption).foregroundStyle(.secondary)
                if app.needsList.isEmpty { Text("nothing beyond the Space") } else { StoreChips(items: app.needsList.map(StoreText.need), tint: Theme.text) }
            }
            VStack(alignment: .leading, spacing: 5) {
                Text("Only online").font(.caption).foregroundStyle(.secondary)
                if app.onlineList.isEmpty { Text("everything works offline") } else { StoreChips(items: app.onlineList.map { $0.text() }, tint: Theme.text) }
            }
            if let license = app.license { fact("License", license) }
            if let repo = app.repo {
                VStack(alignment: .leading, spacing: 3) {
                    Text("Repository").font(.caption).foregroundStyle(.secondary)
                    if let url = URL(string: repo) {
                        Button { model.openInBrowser(url) } label: { Text(verbatim: repo).multilineTextAlignment(.leading) }.buttonStyle(.borderless)
                    } else {
                        Text(verbatim: repo)
                    }
                }
            }
        }
    }

    private func fact(_ label: LocalizedStringKey, _ value: String) -> some View {
        VStack(alignment: .leading, spacing: 3) {
            Text(label).font(.caption).foregroundStyle(.secondary)
            Text(verbatim: value).foregroundStyle(Theme.text)
        }
    }

    private func origin(_ i: StoreApp.Installed) -> String {
        switch i.origin {
        case "source": return i.dev == true ? String(localized: "development version (\(i.ref ?? ""))") : String(localized: "built from source")
        case "package": return String(localized: "from the signed package")
        default: return String(localized: "installed another way")
        }
    }

    private func source(_ i: StoreApp.Installed, app: String) -> String {
        switch i.source {
        case "modified": return String(localized: "app-src/\(app), changed by you")
        case "pristine": return String(localized: "app-src/\(app), as released")
        case "own": return String(localized: "app-src/\(app), your own checkout")
        default: return String(localized: "no copy to change")
        }
    }
}

// MARK: - The home screen's first-use card

/// A Space with no catalog app on it: the App Store, one tap away (src/web/AppCatalog.tsx `CatalogWelcome`).
struct StoreWelcomeCard: View {
    @ObservedObject var welcome: StoreWelcome
    let open: () -> Void

    var body: some View {
        if welcome.offers > 0 {
            VStack(alignment: .leading, spacing: 10) {
                Label { Text("Add your first apps").font(.headline) } icon: { Image(systemName: "bag.fill").foregroundStyle(Theme.accent) }
                Text("The App Store has \(welcome.offers) apps for this Space. Install the ones you want there.")
                    .font(.subheadline).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                HStack {
                    Button("Open the App Store") { welcome.hide(); open() }.buttonStyle(.borderedProminent)
                    Button("Not now") { welcome.dismiss() }.buttonStyle(.bordered)
                }
            }
            .padding(16)
            .frame(maxWidth: .infinity, alignment: .leading)
            .glass()
        }
    }
}

// MARK: - Add an app, uninstall one

/// Add app (src/web/AppForms.tsx `AddForm`): a way to the App Store, then a new app made inside
/// this Space by its assistant, or an app from a link.
struct AddAppSheet: View {
    @ObservedObject var model: AppModel
    let connection: Connection
    @ObservedObject var form: AddAppStore

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    Button {
                        model.addingApp = nil
                        DispatchQueue.main.asyncAfter(deadline: .now() + 0.4) { model.openBuiltin("store") }
                    } label: {
                        HStack {
                            VStack(alignment: .leading, spacing: 2) {
                                Text("Open the App Store").foregroundStyle(Theme.text)
                                Text("Signed apps from the app catalog: install, update and uninstall them there.").font(.caption).foregroundStyle(Color.secondary)
                            }
                            Spacer(minLength: 8)
                            Image(systemName: "chevron.right").font(.caption.weight(.semibold)).foregroundStyle(.tertiary)
                        }
                    }
                    .disabled(form.busy)
                }
                Section {
                    Picker(selection: $form.mode) {
                        Text("New app").tag(AddAppStore.Mode.new)
                        Text("From a link").tag(AddAppStore.Mode.link)
                    } label: { Text("What to add") }
                    .pickerStyle(.segmented)
                    .listRowBackground(Color.clear)
                    .listRowInsets(EdgeInsets())
                }
                if form.mode == .new {
                    Section {
                        LabeledContent {
                            TextField(text: $form.title, prompt: Text("Reading list")) { Text("Title") }
                        } label: { Text("Title") }
                        LabeledContent {
                            TextField(text: Binding(get: { form.name }, set: { form.setName($0) }), prompt: Text(verbatim: "my-app")) { Text("Name *") }
                                .textInputAutocapitalization(.never).autocorrectionDisabled()
                        } label: { Text("Name *") }
                        VStack(alignment: .leading, spacing: 6) {
                            Text("What should it do? *").font(.caption).foregroundStyle(.secondary)
                            TextField(text: $form.what, prompt: Text("Keep a list of books to read, with a note and a done mark for each."), axis: .vertical) { Text("What should it do? *") }
                                .lineLimit(3...6)
                        }
                    } header: {
                        Text("made inside this Space by its assistant")
                    } footer: {
                        Text("The app starts from a template in app-src/ of the workspace and is installed right away; then Space Assistant builds what you described. No GitHub needed.")
                    }
                    .disabled(form.busy)
                } else {
                    Section {
                        TextField(text: $form.link, prompt: Text(verbatim: "https://github.com/you/my-app")) { Text("Link *") }
                            .keyboardType(.URL).textInputAutocapitalization(.never).autocorrectionDisabled()
                            .onSubmit { Task { await save() } }
                    } header: {
                        Text("from a link, resolved by the agent")
                    } footer: {
                        Text("The name, icon and description are read from the link and written to a manifest-only app under apps/.")
                    }
                    .disabled(form.busy)
                }
                if !form.error.isEmpty {
                    Section { Text(verbatim: form.error).foregroundStyle(Theme.danger).font(.footnote) }
                }
            }
            .navigationTitle(Text("Add app"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { model.addingApp = nil }.disabled(form.busy) }
                ToolbarItem(placement: .confirmationAction) {
                    if form.busy {
                        HStack(spacing: 6) {
                            ProgressView()
                            Text(form.mode == .new ? "Making…" : "Resolving…").foregroundStyle(.secondary)
                        }
                    } else {
                        Button(form.mode == .new ? "Make" : "Save") { Task { await save() } }
                    }
                }
            }
            .interactiveDismissDisabled(form.dirty || form.busy)
        }
    }

    private func save() async {
        if form.mode == .new {
            if let made = await form.create() { model.madeApp(made, on: form.screen, in: connection) }
        } else if let id = await form.save() {
            model.linkedApp(id, on: form.screen, in: connection)
        }
    }
}

/// The confirmation behind a tile's Uninstall: what happens to the app, then the request.
struct UninstallSheet: View {
    @ObservedObject var model: AppModel
    let connection: Connection
    @ObservedObject var job: AppUninstall

    var body: some View {
        let r = job.removal
        NavigationStack {
            List {
                Section {
                    if let port = r.port { row("stop.circle", Text("Its service is stopped (port \(port)).")) } else { row("stop.circle", Text("It has no service to stop.")) }
                    if r.manifestOnly { row("link", Text("The link entry is deleted.")) } else { row("folder", Text("Its directory leaves the workspace: a symlink is removed, a checkout is moved to the workspace trash. No code is deleted.")) }
                    row("square.grid.2x2", Text("Its tasks, agents and widgets disappear from the panel. The data directory is kept."))
                } header: {
                    if let peer = r.peer { Text("On \(peer)") }
                }
                if !job.error.isEmpty {
                    Section { Text(verbatim: job.error).foregroundStyle(Theme.danger).font(.footnote) }
                }
                Section {
                    Button(role: .destructive) {
                        Task { if await job.run() { model.uninstalled(in: connection) } }
                    } label: {
                        HStack {
                            Text(job.busy ? "Uninstalling…" : "Uninstall")
                            if job.busy { Spacer(); ProgressView() }
                        }
                    }
                    .disabled(job.busy)
                }
            }
            .navigationTitle(Text("Uninstall \(r.title)"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Cancel") { model.uninstalling = nil }.disabled(job.busy) } }
            .interactiveDismissDisabled(job.busy)
        }
        .presentationDetents([.medium, .large])
    }

    private func row(_ symbol: String, _ text: Text) -> some View {
        Label { text.fixedSize(horizontal: false, vertical: true) } icon: { Image(systemName: symbol).foregroundStyle(.secondary) }
    }
}
