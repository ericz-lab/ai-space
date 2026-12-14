import SwiftUI

/// What the Status section has open and the service control waiting for its confirmation.
@MainActor
final class StatusViewState: ObservableObject {
    /// The rows start shown: the section has a page of its own, as on the panel.
    @Published var open = true
    @Published var confirming: (service: SpaceService, action: ServiceAction)?
}

/// Settings › Status (src/web/SettingsStatus.tsx): the running time, then one summary line with a tally
/// of what is wrong, and under it the peers (with how each is reached), the private network, the
/// runtimes per machine, the speech providers, the services (with start / stop / restart for a unit
/// the Space supervises) and the backups.
struct StatusCards: View {
    @ObservedObject var loader: CatalogueLoader
    @ObservedObject var settings: SettingsLoader
    let icons: IconStore
    @StateObject private var store: StatusStore
    @StateObject private var state = StatusViewState()

    init(loader: CatalogueLoader, settings: SettingsLoader, icons: IconStore) {
        self.loader = loader
        self.settings = settings
        self.icons = icons
        _store = StateObject(wrappedValue: StatusStore(api: loader.api))
    }

    var body: some View {
        let peers = loader.catalogue?.peers ?? []
        SectionCards {
            if let u = store.uptime {
                SettingsCard {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(verbatim: u.line()).font(.subheadline)
                        Text("This Space's own running time on this machine, every restart added up").font(.caption).foregroundStyle(.secondary)
                    }
                    .settingsRow(vertical: 10)
                }
            }
            SettingsCard {
                Button { withAnimation(.easeOut(duration: 0.15)) { state.open.toggle() } } label: {
                    HStack(spacing: 8) {
                        Text(verbatim: summary(peers: peers)).lineLimit(3)
                        Spacer(minLength: 8)
                        if settings.settings != nil, loader.status == .ok {
                            let problems = store.problems(settings.settings, peersDown: peers.filter(\.isOffline).count)
                            HStack(spacing: 6) {
                                Dot(color: problems == 0 ? Theme.success : Theme.danger, size: 8)
                                Text(problems == 0 ? String(localized: "all ok") : String(localized: "\(problems) issues"))
                                    .font(.subheadline).foregroundStyle(.secondary)
                            }
                        } else if settings.isLoading {
                            ProgressView().controlSize(.small)
                        }
                        Image(systemName: "chevron.right").font(.caption.weight(.semibold)).foregroundStyle(.tertiary)
                            .rotationEffect(.degrees(state.open ? 90 : 0))
                    }
                }
                .buttonStyle(SettingsRowStyle())
                .accessibilityValue(Text(state.open ? "Shown" : "Hidden"))
                if state.open { rows(peers: peers) }
            }
        }
        .task { await store.refresh() }
        .confirmationDialog(Text(confirmTitle), isPresented: Binding(get: { state.confirming != nil }, set: { if !$0 { state.confirming = nil } }), titleVisibility: .visible) {
            if let c = state.confirming {
                Button(c.action.title, role: c.action == .start ? nil : .destructive) {
                    Task { await store.control(c.service, c.action) { await settings.refresh() } }
                }
            }
        }
    }

    private var confirmTitle: String {
        guard let c = state.confirming else { return "" }
        return "\(c.action.title): \(c.service.displayTitle)"
    }

    @ViewBuilder private func rows(peers: [PeerStatus]) -> some View {
        if !peers.isEmpty {
            CardHead("Peers")
            ForEach(peers) { peer in
                let reach = PeerReach.text(peer: peer.name, legacy: settings.settings?.legacyPeers.contains(peer.name) == true, links: store.links, mesh: store.mesh)
                row(dot: peer.isOffline ? Color.secondary : Theme.success, title: peer.name,
                    detail: [reach, peerDetail(peer)].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · "),
                    value: peer.isOffline ? String(localized: "offline") : String(localized: "online"))
                    .settingsRow(vertical: 8)
            }
        }
        if let mesh = store.mesh {
            CardHead("Mesh")
            ForEach(Array(mesh.rows.enumerated()), id: \.offset) { _, r in
                let b = r.node.badge(isSelf: r.isSelf)
                row(dot: color(b.tone), title: r.node.name,
                    detail: r.isSelf ? [String(localized: "this machine"), r.node.detail].filter { !$0.isEmpty }.joined(separator: " · ") : r.node.detail,
                    value: b.text)
                    .settingsRow(vertical: 8)
            }
        }
        if let rt = store.runtimes, !rt.machines.isEmpty {
            CardHead("Runtimes by machine")
            ForEach(rt.machines) { c in
                let s = c.state
                row(dot: color(s.tone), title: c.runtime,
                    detail: [c.machine.isEmpty ? String(localized: "this machine") : c.machine,
                             c.lastOkAt.flatMap(Times.parse).map { String(localized: "last answer \(Times.ago($0))") },
                             c.used == false ? String(localized: "not in use") : nil,
                             c.lastErrorKind.map { String(localized: "last error: \(FailureKind.text($0))") }].compactMap { $0 }.joined(separator: " · "),
                    value: s.text)
                    .settingsRow(vertical: 8)
            }
            notes([rt.fallbackLine, rt.servesPeers.isEmpty ? nil : String(localized: "Offered to other spaces: \(rt.servesPeers.joined(separator: ", "))")])
        }
        if let sp = store.speech, sp.shown {
            CardHead("Speech")
            if let e = sp.configError { notes([String(localized: "The speech configuration has an error, so speech calls answer 503: \(e)")]) }
            ForEach(sp.providers) { c in
                let s = c.state
                row(dot: color(s.tone), title: c.provider,
                    detail: [(c.where ?? "").isEmpty ? String(localized: "this machine") : c.where!, c.detail].joined(separator: " · "),
                    value: s.text)
                    .settingsRow(vertical: 8)
            }
            notes([sp.defaultsLine, sp.fallbackLine, sp.usageLine] + sp.warnings)
        }
        if let s = settings.settings {
            CardHead("Services")
            if s.services.isEmpty {
                SettingsNote("No services").padding(.horizontal, 12).padding(.bottom, 10)
            }
            ForEach(s.services) { service in serviceRow(service) }
            if let e = store.controlError { notes([e], danger: true) }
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

    private func serviceRow(_ service: SpaceService) -> some View {
        let actions = ServiceAction.offered(service)
        return HStack(spacing: 12) {
            EntryIcon(icon: service.icon, fallback: "app", icons: icons, size: 28)
            VStack(alignment: .leading, spacing: 1) {
                Text(verbatim: service.displayTitle).foregroundStyle(Theme.text)
                Text(verbatim: [service.peer, service.port.map { ":\($0)" },
                                service.supervisor.map { $0 == "space" ? String(localized: "run by ai-space") : String(localized: "run by the operator's unit") },
                                service.hidden == true ? String(localized: "hidden") : nil].compactMap { $0 }.joined(separator: " · "))
                    .font(.caption).foregroundStyle(.secondary).lineLimit(2)
            }
            Spacer(minLength: 8)
            if store.controlling == service.app {
                ProgressView().controlSize(.small)
            } else if !actions.isEmpty {
                Menu {
                    ForEach(actions) { a in
                        Button { state.confirming = (service, a) } label: { Label(a.title, systemImage: a.symbol) }
                    }
                } label: {
                    Image(systemName: "ellipsis.circle").font(.body).foregroundStyle(Theme.accent)
                }
                .disabled(store.controlling != nil)
                .accessibilityLabel(Text("Service controls"))
            }
            stateLabel(service)
        }
        .settingsRow(vertical: 8)
    }

    private func notes(_ lines: [String?], danger: Bool = false) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            ForEach(lines.compactMap { $0 }, id: \.self) { Text(verbatim: $0).font(.caption).foregroundStyle(danger ? Theme.danger : Color.secondary) }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 14).padding(.bottom, 8)
    }

    private func summary(peers: [PeerStatus]) -> String {
        guard loader.status == .ok else { return statusText }
        guard let s = settings.settings else { return String(localized: "Loading…") }
        var parts = [String(localized: "\(s.services.count) services")]
        if !s.backups.isEmpty { parts.append(String(localized: "\(s.backups.count) backups")) }
        if !peers.isEmpty { parts.append(String(localized: "\(peers.count) peers")) }
        if let m = store.mesh { parts.append(String(localized: "\(m.rows.count) mesh nodes")) }
        if let r = store.runtimes, !r.machines.isEmpty { parts.append(String(localized: "\(r.machines.count) runtimes")) }
        if let sp = store.speech, !sp.providers.isEmpty { parts.append(String(localized: "\(sp.providers.count) speech providers")) }
        return parts.joined(separator: " · ")
    }

    private func color(_ tone: StatusTone) -> Color {
        switch tone {
        case .ok: return Theme.success
        case .paused: return Theme.warning
        case .down: return Theme.danger
        case .archived: return .secondary
        }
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

    private func stateLabel(_ service: SpaceService) -> some View {
        let (color, text): (Color, String) = {
            if service.unitProblem { return (Theme.danger, String(localized: "unit problem")) }
            switch service.state {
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
        if let bytes = backup.lastOkBytes { parts.append(ByteCountFormatter.string(fromByteCount: Int64(Int(host: bytes, .towardZero)), countStyle: .file)) }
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
