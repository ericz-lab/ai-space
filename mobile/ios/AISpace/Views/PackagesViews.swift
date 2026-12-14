import SwiftUI
import UniformTypeIdentifiers

/// An "are you sure" waiting for its answer, as the panel's confirm dialog.
struct PackageConfirm {
    var title: String
    var body: String
    var label: String
    var destructive = true
    var run: () async -> Void
}

/// The Packages page's working state: the dialog, the package file chosen and its switches, and the
/// new-connection form.
@MainActor
final class PackagesViewState: ObservableObject {
    @Published var confirm: PackageConfirm?
    @Published var picking = false
    @Published var file: (name: String, data: Data)?
    @Published var fileError: String?
    @Published var upgrade = false
    @Published var unsigned = false
    @Published var outgoing = true
    @Published var remote = ""
    @Published var endpoint = ""
    @Published var credential = ""
    @Published var alias: [String: String] = [:]
}

/// The confirmation dialog of a Packages page.
private struct ConfirmDialog: ViewModifier {
    @ObservedObject var state: PackagesViewState

    func body(content: Content) -> some View {
        content.confirmationDialog(Text(verbatim: state.confirm?.title ?? ""), isPresented: Binding(get: { state.confirm != nil }, set: { if !$0 { state.confirm = nil } }), titleVisibility: .visible) {
            if let c = state.confirm {
                Button(c.label, role: c.destructive ? .destructive : nil) { Task { await c.run() } }
            }
        } message: {
            Text(verbatim: state.confirm?.body ?? "")
        }
    }
}

/// Settings › Packages (src/web/Packages.tsx): install a package file, this Space's apps with their
/// process, run mode, rollback and removal, the apps connected Spaces share, and the connections.
struct PackagesPage: View {
    @ObservedObject var model: AppModel
    let connection: Connection
    @StateObject private var store: PackagesStore
    @StateObject private var state = PackagesViewState()

    init(model: AppModel, connection: Connection, api: SpaceAPI) {
        self.model = model
        self.connection = connection
        _store = StateObject(wrappedValue: PackagesStore(api: api, pendingKey: "package-operation.\(connection.id.uuidString)"))
    }

    var body: some View {
        let local = store.catalogue?.apps?.elements ?? []
        List {
            Group {
                Section {
                    HubNotice(store: store)
                    if let e = store.saveError { Text(verbatim: e).font(.footnote).foregroundStyle(Theme.danger) }
                }
                if store.pending != nil { pendingSection }
                installSection
                Section {
                    if store.loaded {
                        if let id = store.catalogue?.spaceId { LabeledContent("This Space ID") { Text(verbatim: id).font(.caption.monospaced()).lineLimit(1).textSelection(.enabled) } }
                        if local.isEmpty { Text("No package is installed on this Space.").foregroundStyle(.secondary) }
                        ForEach(local) { app in
                            NavigationLink { PackageAppPage(store: store, state: state, app: app.app) } label: { packageRow(app) }
                        }
                    }
                } header: { Text("Installed on this machine") }
                ForEach(store.catalogue?.remotes?.elements ?? []) { remote in
                    Section {
                        if (remote.apps?.elements ?? []).isEmpty { Text("Nothing is shared over this connection.").foregroundStyle(.secondary) }
                        ForEach(remote.apps?.elements ?? []) { app in remoteRow(app, opens: remote.available != false) }
                    } header: {
                        Text("Shared by \(SpaceLink.name(of: remote, in: store.links))")
                    } footer: {
                        if remote.available == false { Text("That Space is not answering.") }
                    }
                }
                Section {
                    ForEach(store.links) { link in
                        NavigationLink { ConnectionPage(store: store, state: state, id: link.id) } label: { linkRow(link) }
                    }
                    if store.loaded, store.links.isEmpty { Text("No connection yet.").foregroundStyle(.secondary) }
                } header: {
                    Text("Connections and sharing")
                } footer: {
                    Text("Select which local apps this connection may access. Nothing is shared by default. Unticking an app closes its active remote requests; the connection stays up.")
                }
                addConnectionSection
            }
            .hubRows()
        }
        .hubPage("Apps and connections", store)
        .modifier(ConfirmDialog(state: state))
        .fileImporter(isPresented: $state.picking, allowedContentTypes: [.data]) { result in pick(result) }
        .task { if store.pending != nil { await store.check() } }
    }

    private var pendingSection: some View {
        Section {
            Text(verbatim: store.progress ?? String(localized: "Check this operation before starting another upload.")).font(.footnote)
            if let id = store.pending?.id { LabeledContent("Operation ID") { Text(verbatim: id).font(.caption.monospaced()).lineLimit(1) } }
            HStack {
                Button("Check operation") { Task { await store.check() } }.disabled(store.busy)
                Spacer()
                Button("Clear this notice") {
                    state.confirm = PackageConfirm(title: String(localized: "Clear this notice?"), body: String(localized: "This does not cancel server work. Check the operation history before uploading again."),
                                                   label: String(localized: "Clear this notice"), destructive: false) { store.dismissPending() }
                }
                .disabled(store.busy)
            }
            .buttonStyle(.borderless)
        }
    }

    private var installSection: some View {
        Section {
            Button { state.picking = true } label: {
                LabeledContent {
                    Text(verbatim: state.file?.name ?? "—").lineLimit(1).foregroundStyle(.secondary)
                } label: { Label("Application package", systemImage: "doc.badge.plus") }
            }
            .disabled(store.busy)
            if let e = state.fileError { Text(verbatim: e).font(.footnote).foregroundStyle(Theme.danger) }
            Toggle("Upgrade an installed app", isOn: $state.upgrade)
            Toggle("Trust this unsigned package", isOn: $state.unsigned)
            Button {
                guard let f = state.file else { return }
                Task {
                    await store.install(f.data, unsigned: state.unsigned, upgrade: state.upgrade)
                    if store.saveError == nil { state.file = nil }
                }
            } label: {
                HStack {
                    Text(store.busy && store.progress != nil ? "Uploading and installing…" : "Install")
                    if store.busy && store.progress != nil { Spacer(); ProgressView() }
                }
            }
            .disabled(store.busy || state.file == nil || store.pending != nil)
        } header: { Text("Install apps and manage connections") }
    }

    private var addConnectionSection: some View {
        Section {
            Picker("Connection type", selection: $state.outgoing) {
                Text("Connect to a Hub").tag(true)
                Text("Accept a peer").tag(false)
            }
            TextField(String(localized: "Remote Space ID"), text: $state.remote).textInputAutocapitalization(.never).autocorrectionDisabled()
            if state.outgoing {
                TextField(String(localized: "Hub address"), text: $state.endpoint).keyboardType(.URL).textInputAutocapitalization(.never).autocorrectionDisabled()
                TextField(String(localized: "Host credential environment variable"), text: $state.credential).textInputAutocapitalization(.never).autocorrectionDisabled()
            }
            Button("Add connection") {
                Task {
                    if await store.addLink(remote: state.remote, outgoing: state.outgoing, endpoint: state.endpoint, credential: state.credential) {
                        state.remote = ""
                        state.endpoint = ""
                        state.credential = ""
                    }
                }
            }
            .disabled(store.busy || !PackageRules.connectionReady(remote: state.remote, outgoing: state.outgoing, endpoint: state.endpoint, credential: state.credential))
            if let token = store.invite {
                VStack(alignment: .leading, spacing: 6) {
                    Text("Connection token — shown once; save it on the peer host").font(.footnote)
                    Text(verbatim: token).font(.caption.monospaced()).textSelection(.enabled)
                    HStack {
                        Button("Copy") { UIPasteboard.general.string = token }
                        Spacer()
                        Button("Close") { store.invite = nil }
                    }
                    .buttonStyle(.borderless)
                }
            }
        } header: { Text("Add connection") }
    }

    private func pick(_ result: Result<URL, Error>) {
        state.fileError = nil
        switch result {
        case .failure(let e): state.fileError = e.localizedDescription
        case .success(let url):
            let scoped = url.startAccessingSecurityScopedResource()
            defer { if scoped { url.stopAccessingSecurityScopedResource() } }
            do { state.file = (url.lastPathComponent, try Data(contentsOf: url)) } catch { state.fileError = error.localizedDescription }
        }
    }

    private func packageRow(_ app: PackageApp) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(verbatim: app.title ?? app.app).foregroundStyle(Theme.text)
            Text(verbatim: [app.version, PackageRules.runtimeText(app.state)].compactMap { $0 }.joined(separator: " · ")).font(.caption).foregroundStyle(Color.secondary)
        }
    }

    @ViewBuilder private func remoteRow(_ app: PackageApp, opens: Bool) -> some View {
        let label = HStack {
            VStack(alignment: .leading, spacing: 2) {
                Text(verbatim: app.title ?? app.app).foregroundStyle(Theme.text)
                if let v = app.version { Text(verbatim: v).font(.caption).foregroundStyle(Color.secondary) }
            }
            Spacer(minLength: 8)
            if opens, app.page != false, app.url != nil { Image(systemName: "arrow.up.right").font(.caption.weight(.semibold)).foregroundStyle(.tertiary) }
        }
        if opens, app.page != false, let url = app.url.flatMap({ URL(string: $0, relativeTo: connection.url)?.absoluteURL }) {
            Button { model.openFromHub(url, title: app.title ?? app.app, in: connection) } label: { label }
        } else {
            label
        }
    }

    private func linkRow(_ link: SpaceLink) -> some View {
        HStack(spacing: 8) {
            Dot(color: link.connected == true ? Theme.success : Color.secondary)
            VStack(alignment: .leading, spacing: 2) {
                Text(verbatim: link.name).foregroundStyle(Theme.text)
                Text(verbatim: [link.connected == true ? String(localized: "up") : String(localized: "down"), PackageRules.pathText(link)].compactMap { $0 }.joined(separator: " · "))
                    .font(.caption).foregroundStyle(.secondary)
            }
        }
    }
}

/// One installed app: where it is, its process and run mode, and rollback and removal.
private struct PackageAppPage: View {
    @ObservedObject var store: PackagesStore
    @ObservedObject var state: PackagesViewState
    let app: String
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        List {
            Group {
                if let a = store.catalogue?.apps?.elements.first(where: { $0.app == app }) { content(a) }
                if let e = store.saveError { Text(verbatim: e).font(.footnote).foregroundStyle(Theme.danger) }
            }
            .hubRows()
        }
        .navigationTitle(Text(verbatim: store.catalogue?.apps?.elements.first { $0.app == app }?.title ?? app))
        .modifier(ConfirmDialog(state: state))
        .refreshable { await store.refresh() }
    }

    @ViewBuilder private func content(_ a: PackageApp) -> some View {
        Section {
            if let v = a.version { LabeledContent("Version") { Text(verbatim: v) } }
            LabeledContent("Status") { Text(verbatim: PackageRules.runtimeText(a.state)) }
            if let pid = a.runtime?.pid { LabeledContent("pid") { Text(verbatim: "\(pid)") } }
            if let since = a.runtime?.startedAt.flatMap(ISO8601.parse) { LabeledContent("since") { Text(verbatim: since.formatted(date: .abbreviated, time: .shortened)) } }
            if let unit = a.runtime?.unit { LabeledContent("system service") { Text(verbatim: unit).lineLimit(1) } }
            if let e = a.runtime?.error, a.state != "running" { Text(verbatim: e).font(.footnote).foregroundStyle(Theme.danger) }
            Text(a.sourceIncluded == true ? "Source included" : "Source not included").font(.footnote).foregroundStyle(.secondary)
            if let o = a.offline {
                Text(verbatim: "\(String(localized: "Available offline")): \(o.features.isEmpty ? String(localized: "None declared") : o.features.joined(separator: " · "))").font(.footnote)
                Text(verbatim: "\(String(localized: "Needs a connection")): \(o.online.isEmpty ? String(localized: "None declared") : o.online.joined(separator: " · "))").font(.footnote)
            }
        }
        let controls = PackageRules.controls(a)
        if a.runtime?.kind == "process" {
            Section {
                ForEach(controls, id: \.self) { c in
                    switch c {
                    case .start: Button("Start") { Task { await store.control(a, .start) } }.disabled(store.busy)
                    case .restart: Button("Restart") { Task { await store.control(a, .restart) } }.disabled(store.busy)
                    case .stop:
                        Button("Stop", role: .destructive) {
                            state.confirm = PackageConfirm(title: String(localized: "Stop this app?"), body: String(localized: "It stays off, also after ai-space restarts, until you start it."),
                                                           label: String(localized: "Stop")) { await store.control(a, .stop) }
                        }
                        .disabled(store.busy)
                    }
                }
                Picker("Run mode", selection: Binding(get: { a.runtime?.mode ?? "" }, set: { m in Task { await store.setMode(a, m) } })) {
                    ForEach(PackageRules.modes, id: \.self) { m in
                        Text(verbatim: PackageRules.modeText(m) + (m == a.runtime?.declaredMode ? " (\(String(localized: "app default")))" : "")).tag(m)
                    }
                }
                .pickerStyle(.navigationLink)
                .disabled(store.busy)
            }
        }
        Section {
            let versions = PackageRules.rollbacks(a.app, in: store.operations)
            if !versions.isEmpty {
                Menu {
                    ForEach(versions) { op in
                        Button {
                            state.confirm = PackageConfirm(title: String(localized: "Restore this code version?"), body: String(localized: "Current data will be kept; database migrations are not reversed."),
                                                           label: String(localized: "Restore previous version"), destructive: false) { await store.rollback(a, to: op) }
                        } label: { Text(verbatim: "\(op.version ?? "?") · \(op.id.prefix(8))") }
                    }
                } label: { Label("Restore previous version", systemImage: "clock.arrow.circlepath") }
                .disabled(store.busy)
            }
            Button("Uninstall", role: .destructive) {
                state.confirm = PackageConfirm(title: String(localized: "Uninstall this app?"), body: String(localized: "Its data and previous code will be kept."),
                                               label: String(localized: "Uninstall")) {
                    await store.remove(a)
                    if store.saveError == nil { dismiss() }
                }
            }
            .disabled(store.busy)
        }
    }
}

/// One connection: on or off, the apps it shares, the peer name, and what the other Space may do here.
private struct ConnectionPage: View {
    @ObservedObject var store: PackagesStore
    @ObservedObject var state: PackagesViewState
    let id: String
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        List {
            Group {
                if let link = store.links.first(where: { $0.id == id }) { content(link) }
                if let e = store.saveError { Text(verbatim: e).font(.footnote).foregroundStyle(Theme.danger) }
            }
            .hubRows()
        }
        .navigationTitle(Text(verbatim: store.links.first { $0.id == id }?.name ?? ""))
        .modifier(ConfirmDialog(state: state))
        .refreshable { await store.refresh() }
    }

    @ViewBuilder private func content(_ link: SpaceLink) -> some View {
        Section {
            LabeledContent("Status") {
                HStack(spacing: 6) {
                    Dot(color: link.connected == true ? Theme.success : Color.secondary)
                    Text(verbatim: link.connected == true ? String(localized: "up") : String(localized: "down"))
                }
            }
            if let path = PackageRules.pathText(link) { Text(verbatim: path).font(.footnote).foregroundStyle(.secondary) }
            if let url = link.url { LabeledContent("Address") { Text(verbatim: url).lineLimit(1) } }
            if let rid = link.remoteSpaceId { LabeledContent("Remote Space ID") { Text(verbatim: rid).font(.caption.monospaced()).lineLimit(1).textSelection(.enabled) } }
            Toggle("Connection enabled", isOn: Binding(get: { link.enabled != false }, set: { on in Task { await store.setEnabled(link, on) } }))
                .disabled(store.busy)
            if let peer = PackageRules.peerText(link.peer) { Text(verbatim: peer).font(.footnote).foregroundStyle(.secondary) }
        }
        Section {
            ForEach(store.catalogue?.grantable ?? []) { a in
                Toggle(isOn: Binding(get: { (link.apps ?? []).contains(a.app) }, set: { on in Task { await store.setShared(link, app: a.app, on) } })) {
                    Text(verbatim: (a.title ?? a.app) + (a.page == false ? " · \(String(localized: "API only"))" : ""))
                }
                .disabled(store.busy)
            }
        } header: { Text("Connections and sharing") } footer: {
            Text("Select which local apps this connection may access. Nothing is shared by default. Unticking an app closes its active remote requests; the connection stays up.")
        }
        Section {
            HStack {
                TextField(link.remoteName ?? String((link.remoteSpaceId ?? link.id).prefix(8)), text: Binding(get: { state.alias[link.id] ?? link.alias ?? "" }, set: { state.alias[link.id] = $0 }))
                    .textInputAutocapitalization(.never).autocorrectionDisabled()
                Button("Save") { Task { await store.setAlias(link, state.alias[link.id] ?? link.alias ?? "") } }
                    .buttonStyle(.borderless)
                    .disabled(store.busy || (state.alias[link.id] ?? link.alias ?? "") == (link.alias ?? ""))
            }
        } header: { Text("Peer name here") } footer: {
            Text("Leave empty to use the name the other Space gives itself. Use a legacy peer's old name to keep its history.")
        }
        Section {
            Toggle("Full trust: every scope, including those added later", isOn: Binding(get: { link.fullTrust == true }, set: { on in
                if on {
                    state.confirm = PackageConfirm(title: String(localized: "Grant full trust?"), body: String(localized: "The other Space will be able to use this machine's agents, models and terminal, change its apps, and use anything a later version adds."),
                                                   label: String(localized: "Grant full trust")) { await store.setFullTrust(link, true) }
                } else {
                    Task { await store.setFullTrust(link, false) }
                }
            }))
            .disabled(store.busy)
            Text("Full trust lets the other Space use this machine's agents, models and terminal, and change its apps. Grant it only to a machine you control.").font(.footnote).foregroundStyle(.secondary)
            // Under full trust every scope is granted; the ticks are kept for when it is turned off.
            ForEach(PackageRules.scopes, id: \.self) { s in
                Toggle(isOn: Binding(get: { link.fullTrust == true || (link.scopes ?? []).contains(s) }, set: { on in Task { await store.setScope(link, s, on) } })) {
                    Text(verbatim: PackageRules.scopeText(s)).font(.subheadline)
                }
                .disabled(store.busy || link.fullTrust == true)
            }
        } header: { Text("What the other Space may do on this machine") } footer: {
            Text("With the panel scope this machine shows on the other Space as a peer. Nothing is granted by default. Unticking a scope ends only the work that needed it; the connection stays up.")
        }
        Section {
            Button("Remove connection", role: .destructive) {
                state.confirm = PackageConfirm(title: String(localized: "Remove this connection?"), body: String(localized: "Its sharing choices and credential are deleted; create it again to reconnect."),
                                               label: String(localized: "Remove connection")) {
                    await store.removeLink(link)
                    if store.saveError == nil { dismiss() }
                }
            }
            .disabled(store.busy)
        }
    }
}
