import SwiftUI
import UIKit

/// The Space's Remote Desktop, drawn by the phone (docs/desktop.md#the-viewer): a home of machines,
/// then a session in which the picture owns the screen. The data and requests are DesktopStore's,
/// decoding DesktopDecoder's, the picture and its input DesktopStage's.
struct DesktopPage: View {
    @ObservedObject var store: DesktopStore
    let decoder: DesktopDecoder
    @Environment(\.scenePhase) private var phase

    var body: some View {
        Group {
            if let name = store.current {
                DesktopSessionView(store: store, decoder: decoder, name: name)
                    .toolbar(.hidden, for: .navigationBar)
                    .statusBarHidden(true)
                    .persistentSystemOverlays(.hidden)
            } else {
                DesktopHome(store: store)
                    .navigationTitle(Text("Remote Desktop"))
            }
        }
        // Read when the home comes up, again every 30 seconds while it is on show.
        .task(id: store.current == nil) {
            guard store.current == nil else { return }
            while !Task.isCancelled {
                await store.refresh()
                try? await Task.sleep(nanoseconds: 30_000_000_000)
            }
        }
        .onChange(of: phase) { _, now in
            // iOS drops the socket in the background: the session ends cleanly instead.
            if now == .background, store.current != nil { DesktopPage.leaveInBackground(store) }
        }
        .onDisappear { if store.current != nil { store.leave() } }
        .alert(Text("Desktop passphrase"), isPresented: Binding(get: { store.asking != nil }, set: { if !$0, store.asking != nil { store.asking = nil; store.leave() } }), presenting: store.asking) { ask in
            SecureField("Passphrase", text: $store.passphraseDraft)
            Button("Connect") { store.submitPassphrase() }
            Button("Cancel", role: .cancel) {
                store.passphraseDraft = ""
                store.asking = nil
                store.leave()
            }
        } message: { ask in
            if let message = ask.message {
                Text(verbatim: "\(ask.machine): \(DesktopReasons.why(message).why == .passWrong ? DeskWhy.passWrong.text : message)")
            } else {
                Text("\(ask.machine) asks for the desktop passphrase (SPACE_DESKTOP_PASSPHRASE). It is kept in memory only.")
            }
        }
    }

    /// Ends the session with the time iOS gives an app going away.
    static func leaveInBackground(_ store: DesktopStore) {
        let task = BackgroundTask()
        task.id = UIApplication.shared.beginBackgroundTask(withName: "desktop-leave") { task.end() }
        store.leave(away: true)
        // The `bye`, then the route that ends the session half a second later.
        DispatchQueue.main.asyncAfter(deadline: .now() + 2) { task.end() }
    }

    private final class BackgroundTask: @unchecked Sendable {
        var id = UIBackgroundTaskIdentifier.invalid

        func end() {
            DispatchQueue.main.async { [self] in
                guard id != .invalid else { return }
                UIApplication.shared.endBackgroundTask(id)
                id = .invalid
            }
        }
    }
}

extension DesktopStore {
    /// The app's stores are made with a VideoToolbox decoder (AppModel.desktop); the tests give a scripted one.
    var decoder: DesktopDecoder { sink as! DesktopDecoder }
}

// MARK: - Home

private struct DesktopHome: View {
    @ObservedObject var store: DesktopStore

    var body: some View {
        let machines = store.machines
        List {
            Group {
                if let last = store.last {
                    Section {
                        Button { Task { await store.connect(last) } } label: {
                            Label { Text("Reconnect to \(last)") } icon: { Image(systemName: "arrow.clockwise") }.font(.headline)
                        }
                    } footer: {
                        Text("The session ended when you left the app.")
                    }
                }
                if store.error != nil || !store.loaded {
                    Section { HubNotice(store: store) }
                }
                if store.loaded, store.error == nil, !machines.contains(where: { $0.state.connectable }) {
                    Section {
                        VStack(alignment: .leading, spacing: 6) {
                            Text("No machine offers its screen yet.").font(.headline)
                            Text("On the machine to control, add SPACE_DESKTOP_ENABLED=1 to its workspace .env and restart ai-space there.")
                                .font(.subheadline).foregroundStyle(.secondary)
                        }
                        .padding(.vertical, 4)
                    }
                }
                if !machines.isEmpty {
                    Section {
                        ForEach(machines) { view in DesktopMachineCard(store: store, view: view) }
                    } header: {
                        Text("My machines")
                    }
                }
                if store.loaded, store.error == nil {
                    Section {
                        let recent = store.recent
                        if recent.isEmpty {
                            Text("No sessions yet.").foregroundStyle(.secondary)
                        }
                        ForEach(recent) { row in DesktopRecentRow(store: store, row: row) }
                    } header: {
                        Text("Recent sessions")
                    } footer: {
                        Text("Anyone at that machine can see the session. Pictures and keystrokes are not recorded; when a session opened and ended is.")
                    }
                }
            }
            .hubRows()
        }
        .refreshable { await store.refresh() }
    }
}

private struct DesktopMachineCard: View {
    @ObservedObject var store: DesktopStore
    let view: DesktopStore.MachineView

    private var name: String { view.machine.name }
    private var here: Bool { view.status?.here == true && view.machine.peer == nil }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 12) {
                Image(systemName: DeskOS(platform: view.status?.platform).symbol)
                    .font(.title2).frame(width: 36).foregroundStyle(Theme.text)
                VStack(alignment: .leading, spacing: 2) {
                    Text(verbatim: name).font(.headline).foregroundStyle(Theme.text)
                    HStack(spacing: 6) {
                        Dot(color: tone, size: 8)
                        Text(verbatim: view.state.title).font(.footnote).foregroundStyle(.secondary)
                    }
                    if let place = DesktopRules.whereText(view.machine) {
                        Text(verbatim: place).font(.caption).foregroundStyle(.secondary)
                    }
                }
                Spacer(minLength: 0)
                if view.state.connectable { options }
            }
            if here {
                VStack(alignment: .leading, spacing: 2) {
                    Text("This is the screen you are looking at.").font(.subheadline.weight(.medium))
                    Text("Connecting shows it inside itself; that is useful only for a second monitor or a test.").font(.caption).foregroundStyle(.secondary)
                }
            }
            switch view.state {
            case .lockedManual:
                Text("To unlock it when you connect, set SPACE_DESKTOP_UNLOCK=1 in that machine's workspace .env.").font(.caption).foregroundStyle(.secondary)
            case .unsupported:
                Text("ai-space has no desktop host for this machine's system yet (Linux and macOS for now).").font(.caption).foregroundStyle(.secondary)
            case .off, .checking:
                howTo
            default:
                EmptyView()
            }
            if view.state.connectable {
                Button { Task { await store.connect(name) } } label: {
                    Text(here ? "Connect anyway" : "Connect").frame(maxWidth: .infinity)
                }
                .buttonStyle(here ? AnyPrimitiveButtonStyle(.bordered) : AnyPrimitiveButtonStyle(.borderedProminent))
                .tint(Theme.accent)
            }
        }
        .padding(.vertical, 6)
        .accessibilityElement(children: .contain)
    }

    private var tone: Color {
        switch view.state.tone {
        case .ok: return Theme.success
        case .warn: return Theme.warning
        case .bad: return Theme.danger
        case .idle: return .secondary
        }
    }

    /// The card's options: what a session there starts with.
    private var options: some View {
        let p = store.prefs(name)
        return Menu {
            Picker(selection: Binding(get: { p.quality }, set: { q in store.editPrefs(name) { $0.quality = q } })) {
                ForEach(DesktopRules.qualities(view.status, current: p.quality)) { q in
                    Text(verbatim: q.title).tag(q)
                }
            } label: { Text("Quality") }
            .pickerStyle(.menu)
            Picker(selection: Binding(get: { p.pointer }, set: { m in store.editPrefs(name) { $0.pointer = m } })) {
                ForEach(DesktopPointerMode.allCases) { m in Text(verbatim: m.title).tag(m) }
            } label: { Text("Pointer") }
            .pickerStyle(.menu)
            if view.status?.viewOnly == true {
                Text("This machine allows watching only")
            } else {
                Toggle(isOn: Binding(get: { p.viewOnly }, set: { v in store.editPrefs(name) { $0.viewOnly = v } })) { Text("View only") }
            }
        } label: {
            Image(systemName: "ellipsis.circle").font(.title3).frame(width: 44, height: 44)
        }
        .accessibilityLabel(Text("Connection options for \(name)"))
        .id(store.prefsVersion)
    }

    /// What to set on that machine to turn it on, and what it still misses.
    private var howTo: some View {
        DisclosureGroup(isExpanded: Binding(get: { store.howToOpen.contains(name) }, set: { on in
            if on { store.howToOpen.insert(name) } else { store.howToOpen.remove(name) }
        })) {
            VStack(alignment: .leading, spacing: 8) {
                Text("Add this line to the workspace .env on \(name), then restart ai-space there:").font(.caption)
                CopyLine(text: DesktopRules.enableLine)
                switch DeskOS(platform: view.status?.platform) {
                case .linux:
                    Text("Optional, to connect while the screen is locked too:").font(.caption)
                    CopyLine(text: DesktopRules.unlockLine)
                case .mac:
                    Text("At the Mac, allow \(DesktopRules.macProgram(view.status)) in System Settings → Privacy & Security → Screen & System Audio Recording and → Accessibility.").font(.caption)
                    Text("It needs the Swift compiler: run xcode-select --install there once.").font(.caption)
                default:
                    EmptyView()
                }
                if let missing = view.status?.missing, !missing.isEmpty {
                    Text("Still missing there:").font(.caption.weight(.semibold))
                    ForEach(missing, id: \.self) { Text(verbatim: "• \($0)").font(.caption).foregroundStyle(.secondary) }
                }
            }
            .padding(.top, 4)
        } label: {
            Text("How to turn it on").font(.footnote)
        }
    }
}

private struct CopyLine: View {
    let text: String

    var body: some View {
        HStack {
            Text(verbatim: text).font(.system(.footnote, design: .monospaced)).textSelection(.enabled)
            Spacer()
            Button { UIPasteboard.general.string = text } label: { Image(systemName: "doc.on.doc") }
                .buttonStyle(.borderless)
                .accessibilityLabel(Text("Copy"))
        }
        .padding(8)
        .background(Theme.hairline, in: RoundedRectangle(cornerRadius: 8))
    }
}

private struct DesktopRecentRow: View {
    @ObservedObject var store: DesktopStore
    let row: DeskRecentRow

    var body: some View {
        let view = store.view(row.machine)
        let ok = view?.state.connectable == true
        Button { Task { await store.connect(row.machine) } } label: {
            HStack(spacing: 12) {
                Image(systemName: DeskOS(platform: view?.status?.platform).symbol).frame(width: 28).foregroundStyle(.secondary)
                VStack(alignment: .leading, spacing: 2) {
                    Text(verbatim: row.machine).foregroundStyle(Theme.text)
                    Text(verbatim: detail).font(.caption).foregroundStyle(.secondary)
                }
                Spacer(minLength: 8)
                if let why = why {
                    Text(verbatim: why).font(.caption).foregroundStyle(.secondary).multilineTextAlignment(.trailing).lineLimit(2)
                }
            }
        }
        .disabled(!ok)
        .accessibilityHint(ok ? Text("Connect to \(row.machine)") : Text(verbatim: ""))
    }

    private var detail: String {
        let when = HubFormat.relative(row.record.started)
        guard let d = row.record.duration else { return "\(when) · \(String(localized: "open now"))" }
        return "\(when) · \(HubFormat.duration(ms: d * 1000))"
    }

    private var why: String? {
        guard row.record.endedAt != nil else { return nil }
        return DesktopReasons.why(row.record.reason).why.text
    }
}

/// `.bordered` or `.borderedProminent`, chosen at run time.
private struct AnyPrimitiveButtonStyle: PrimitiveButtonStyle {
    private let make: (Configuration) -> AnyView

    init<S: PrimitiveButtonStyle>(_ style: S) {
        make = { AnyView(style.makeBody(configuration: $0)) }
    }

    func makeBody(configuration: Configuration) -> some View { make(configuration) }
}

// MARK: - A session

private struct DesktopSessionView: View {
    @ObservedObject var store: DesktopStore
    let decoder: DesktopDecoder
    let name: String

    var body: some View {
        let view = store.view(name)
        let prefs = store.prefs(name)
        ZStack {
            Color.black.ignoresSafeArea()
            DesktopStage(store: store, decoder: decoder, prefs: prefs, hostPlatform: view?.status?.platform)
                .ignoresSafeArea(.container)
                // An old picture is not to pass for the screen as it is.
                .opacity(store.reconnecting || store.info?.stale == true ? 0.45 : store.info?.drawn == true ? 1 : 0)
            overlay(view)
        }
        .overlay(alignment: .top) {
            VStack(spacing: 8) {
                DesktopToolbar(store: store, name: name, view: view, prefs: prefs)
                if store.reconnecting {
                    chip(Text("Connection lost. Reconnecting…"), symbol: "arrow.triangle.2.circlepath")
                } else if store.info?.stale == true {
                    chip(Text("\(name) does not answer. This picture is not live."), symbol: "wifi.exclamationmark")
                }
                if let toast = store.toast {
                    chip(Text(verbatim: toast), symbol: "info.circle")
                }
            }
            .padding(.top, 6)
            .animation(.easeInOut(duration: 0.2), value: store.toast)
        }
        .overlay(alignment: .bottomLeading) {
            if prefs.stats, let info = store.info, info.state == .open {
                VStack(alignment: .leading, spacing: 2) {
                    Text(verbatim: info.statsLine)
                    if let size = info.sizeLine {
                        Text(verbatim: [size, info.quality?.title, DesktopRules.encoderName(info.encoder), info.codec].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · "))
                    }
                }
                .font(.caption2.monospacedDigit())
                .foregroundStyle(.white)
                .padding(8)
                .background(.black.opacity(0.55), in: RoundedRectangle(cornerRadius: 8))
                .padding(10)
                .allowsHitTesting(false)
            }
        }
        .sheet(isPresented: $store.showingWindows) { DesktopWindowsSheet(store: store, status: view?.status) }
        // Kept awake for a live screen, not for one that may never come back.
        .onChange(of: store.info?.state == .open, initial: true) { _, open in UIApplication.shared.isIdleTimerDisabled = open }
        .onDisappear { UIApplication.shared.isIdleTimerDisabled = false }
    }

    private func chip(_ text: Text, symbol: String) -> some View {
        Label { text } icon: { Image(systemName: symbol) }
            .font(.footnote.weight(.medium))
            .foregroundStyle(.white)
            .padding(.horizontal, 12).padding(.vertical, 7)
            .background(.black.opacity(0.6), in: Capsule())
            .transition(.opacity)
    }

    /// One card at a time over the picture: connecting, or why it closed.
    @ViewBuilder private func overlay(_ view: DesktopStore.MachineView?) -> some View {
        if let info = store.info, !store.reconnecting {
            if info.state == .closed {
                card {
                    Text("Disconnected from \(name)").font(.headline)
                    let why = DesktopReasons.why(info.note)
                    Text(verbatim: why.why.text).font(.subheadline).foregroundStyle(.secondary).multilineTextAlignment(.center)
                    if let detail = why.detail { Text(verbatim: detail).font(.caption).foregroundStyle(.secondary).multilineTextAlignment(.center) }
                    HStack {
                        Button("Back") { store.leave() }.buttonStyle(.bordered)
                        if view?.state.connectable != false {
                            Button("Reconnect") { store.reconnect() }.buttonStyle(.borderedProminent).tint(Theme.accent)
                        }
                    }
                }
            } else if info.state == .connecting || !info.drawn {
                card {
                    ProgressView()
                    Text(info.state == .open ? "Waiting for the screen…" : "Connecting…").font(.headline)
                    if store.slowConnect {
                        Text("The first time, someone at \(name) has to allow screen sharing there.")
                            .font(.caption).foregroundStyle(.secondary).multilineTextAlignment(.center)
                    }
                    Button("Cancel") { store.leave() }.buttonStyle(.bordered)
                }
            }
        }
    }

    private func card<Content: View>(@ViewBuilder _ content: () -> Content) -> some View {
        VStack(spacing: 12) { content() }
            .padding(22)
            .frame(maxWidth: 360)
            .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
            .environment(\.colorScheme, .dark)
            .padding(24)
    }
}

/// The floating pill over the picture: the machine with its state and delay, the Display, Keyboard
/// and pointer menus, and Disconnect; it folds to a handle.
private struct DesktopToolbar: View {
    @ObservedObject var store: DesktopStore
    let name: String
    let view: DesktopStore.MachineView?
    let prefs: DesktopPrefs

    var body: some View {
        if store.toolbarCollapsed {
            Button { store.toolbarCollapsed = false } label: {
                Capsule().fill(.white.opacity(0.7)).frame(width: 44, height: 5).padding(.vertical, 10).padding(.horizontal, 20)
            }
            .accessibilityLabel(Text("Show toolbar"))
        } else {
            HStack(spacing: 2) {
                Button { store.toolbarCollapsed = true } label: {
                    HStack(spacing: 6) {
                        Dot(color: dot, size: 8)
                        Text(verbatim: name).font(.subheadline.weight(.semibold)).lineLimit(1)
                        if let d = store.info?.delayMs { Text(verbatim: "\(Int(host: d)) ms").font(.caption.monospacedDigit()).foregroundStyle(.white.opacity(0.7)) }
                    }
                    .padding(.horizontal, 10).frame(height: 40)
                }
                .accessibilityLabel(Text("Hide toolbar"))
                displayMenu
                Button { store.keyboardUp.toggle() } label: { icon(store.keyboardUp ? "keyboard.chevron.compact.down" : "keyboard") }
                    .accessibilityLabel(Text("Keyboard"))
                    .disabled(!usable)
                keyboardMenu
                pointerMenu
                Button { store.leave() } label: { icon("xmark") }
                    .accessibilityLabel(Text("Disconnect"))
            }
            .foregroundStyle(.white)
            .padding(.horizontal, 4)
            .background(.black.opacity(0.62), in: Capsule())
            .overlay(Capsule().strokeBorder(.white.opacity(0.15)))
        }
    }

    private var usable: Bool { store.session?.usable == true }

    private var dot: Color {
        switch store.info?.state {
        case .open?: return store.info?.drawn == true && store.info?.stale == false ? Theme.success : Theme.warning
        case .connecting?: return Theme.warning
        default: return .secondary
        }
    }

    private func icon(_ symbol: String) -> some View {
        Image(systemName: symbol).font(.system(size: 16, weight: .medium)).frame(width: 40, height: 40).contentShape(Rectangle())
    }

    private var displayMenu: some View {
        let info = store.info
        let kinds = DesktopRules.sourceKinds(view?.status)
        return Menu {
            if !kinds.isEmpty {
                Section("Source") {
                    ForEach(info?.sources?.displays ?? []) { d in
                        Button { store.pickSource(.display(d.id)) } label: {
                            let title = d.name.isEmpty ? String(localized: "Display \(d.id)") : d.name
                            let line = [title, d.main ? String(localized: "Main") : nil, DesktopRules.displayHint(d)].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · ")
                            if info?.source == .display(d.id) { Label(line, systemImage: "checkmark") } else { Text(verbatim: line) }
                        }
                    }
                    if kinds.contains("windows") {
                        Button { store.showingWindows = true } label: {
                            if info?.source?.window != nil { Label("Windows…", systemImage: "checkmark") } else { Text("Windows…") }
                        }
                    }
                }
            }
            Picker(selection: Binding(get: { prefs.scale }, set: { s in store.editPrefs(name) { $0.scale = s } })) {
                ForEach(DesktopScale.allCases) { Text(verbatim: $0.title).tag($0) }
            } label: { Text("Scale") }
            .pickerStyle(.menu)
            Picker(selection: Binding(get: { info?.quality ?? prefs.quality }, set: { store.setQuality($0) })) {
                ForEach(DesktopRules.qualities(view?.status, current: info?.quality)) { q in
                    Text(verbatim: q.title).tag(q)
                }
            } label: { Text("Quality") }
            .pickerStyle(.menu)
            if (info?.modes.count ?? 0) > 1 {
                Picker(selection: Binding(get: { info?.mode ?? .video }, set: { store.setMode($0) })) {
                    Text("Video").tag(DesktopMode.video)
                    Text("Pictures").tag(DesktopMode.pictures)
                } label: { Text("Stream") }
                .pickerStyle(.menu)
            }
            Toggle(isOn: Binding(get: { prefs.stats }, set: { v in store.editPrefs(name) { $0.stats = v } })) { Text("Show connection info") }
        } label: { icon("display") }
            .accessibilityLabel(Text("Display"))
    }

    private var keyboardMenu: some View {
        Menu {
            Section("Send keys") {
                ForEach(DesktopKeys.combos) { c in Button(c.title) { store.combo(c.codes) } }
            }
            Button { store.paste(UIPasteboard.general.string) } label: { Label("Paste clipboard text", systemImage: "doc.on.clipboard") }
            if DesktopRules.offersMetaAsCtrl(view?.status?.platform) {
                Toggle(isOn: Binding(get: { prefs.metaAsCtrl }, set: { v in store.editPrefs(name) { $0.metaAsCtrl = v } })) {
                    Text("⌘ as Ctrl")
                }
            }
        } label: { icon("command") }
            .accessibilityLabel(Text("Send keys"))
            .disabled(!usable)
    }

    private var pointerMenu: some View {
        Menu {
            Picker(selection: Binding(get: { prefs.pointer }, set: { m in store.editPrefs(name) { $0.pointer = m } })) {
                ForEach(DesktopPointerMode.allCases) { m in Text(verbatim: m.title).tag(m) }
            } label: { Text("Pointer") }
            if view?.status?.viewOnly == true || store.info?.input == false {
                Text("This machine allows watching only")
            } else {
                Toggle(isOn: Binding(get: { prefs.viewOnly }, set: { v in store.editPrefs(name) { $0.viewOnly = v } })) { Text("View only") }
            }
            if DesktopRules.offersLock(view?.status), usable {
                Button(role: .destructive) { store.lock() } label: { Label("Lock and disconnect", systemImage: "lock") }
            }
        } label: { icon(prefs.pointer == .trackpad ? "rectangle.and.hand.point.up.left" : "hand.point.up.left") }
            .accessibilityLabel(Text("Pointer"))
    }
}

/// One window of a Mac to show, from the host's list (asked for each time this opens).
private struct DesktopWindowsSheet: View {
    @ObservedObject var store: DesktopStore
    let status: DeskStatus?

    var body: some View {
        NavigationStack {
            List {
                let list = store.info?.sources
                if let need = list?.windowsNeed, need == "screen" {
                    Text("Listing windows needs Screen Recording for \(DesktopRules.macProgram(status)) on that Mac.").foregroundStyle(.secondary)
                } else if let error = list?.windowsError {
                    Text("The windows could not be listed: \(error)").foregroundStyle(.secondary)
                } else if let windows = list?.windows {
                    if windows.isEmpty { Text("No windows to show.").foregroundStyle(.secondary) }
                    ForEach(DesktopRules.sortWindows(windows)) { w in
                        Button {
                            store.pickSource(.window(w.id))
                            store.showingWindows = false
                        } label: {
                            HStack {
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(verbatim: w.app).foregroundStyle(Theme.text)
                                    Text(verbatim: w.title.isEmpty ? String(localized: "Untitled") : w.title).font(.caption).foregroundStyle(.secondary).lineLimit(1).truncationMode(.tail)
                                }
                                Spacer()
                                if store.info?.source == .window(w.id) { Image(systemName: "checkmark").foregroundStyle(Theme.accent) }
                            }
                        }
                    }
                } else {
                    HStack { ProgressView(); Text("Loading…").foregroundStyle(.secondary) }
                }
            }
            .navigationTitle(Text("Windows"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { store.showingWindows = false } } }
        }
        .presentationDetents([.medium, .large])
        .onAppear { store.askSources() }
    }
}
