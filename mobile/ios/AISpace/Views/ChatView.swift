import PhotosUI
import SwiftUI

/// The agents of the Space, each leading to its conversation.
struct AgentsPage: View {
    @ObservedObject var model: AppModel
    let connection: Connection
    @ObservedObject var loader: CatalogueLoader
    let icons: IconStore

    var body: some View {
        let agents = loader.catalogue?.agents ?? []
        List {
            if agents.isEmpty { Text("This Space has no agents.").foregroundStyle(.secondary) }
            ForEach(agents) { agent in
                if ChatRoute.base(ref: agent.ref, peer: agent.peer) != nil {
                    NavigationLink { AgentChat(model: model, connection: connection, loader: loader, icons: icons, key: model.preferredAgent(agent, in: connection).key) } label: {
                        HStack(spacing: 12) {
                            EntryIcon(icon: agent.icon, fallback: "person.fill", icons: icons, size: 40, isRound: true)
                            VStack(alignment: .leading, spacing: 2) {
                                Text(verbatim: agent.displayTitle()).foregroundStyle(Theme.text)
                                if let detail = agent.displayDetail() { Text(verbatim: detail).font(.caption).foregroundStyle(.secondary).lineLimit(2) }
                            }
                        }
                        .accessibilityElement(children: .combine)
                    }
                    .disabled(loader.catalogue?.agentGroup(agent)?.machines.allSatisfy(\.isOffline) ?? agent.isOffline)
                    .listRowBackground(Theme.glass)
                }
            }
        }
        // The chat's sheet, as the conversations it leads to.
        .scrollContentBackground(.hidden)
        .background {
            ZStack {
                SpaceBackdrop(store: model.backdrops(for: connection))
                Sheet()
            }
        }
        .navigationTitle(Text("Chat"))
        .refreshable { await loader.refresh() }
    }
}

/// One agent's conversation on the machine picked for it (src/web/agent-groups.ts): the agent's
/// variants on each machine share a menu in the head, and each keeps its own conversation.
struct AgentChat: View {
    @ObservedObject var model: AppModel
    let connection: Connection
    @ObservedObject var loader: CatalogueLoader
    let icons: IconStore
    /// The variant on show, by its catalogue key.
    @State private var key: String

    init(model: AppModel, connection: Connection, loader: CatalogueLoader, icons: IconStore, key: String) {
        self.model = model
        self.connection = connection
        self.loader = loader
        self.icons = icons
        _key = State(initialValue: key)
    }

    var body: some View {
        if let agent = loader.catalogue?.agent(key), let base = ChatRoute.base(ref: agent.ref, peer: agent.peer) {
            let group = loader.catalogue?.agentGroup(agent)
            ChatPage(agent: agent, store: model.chat(for: connection, base: base), icons: icons, backdrop: model.backdrops(for: connection),
                     machines: group?.machines ?? [agent], pickMachine: { picked in
                guard picked.key != key, !picked.isOffline else { return }
                if let group { MachineChoice.remember(group.key, peer: picked.peer, space: connection.id) }
                key = picked.key
            }, cardApp: cardApp(agent), openCardLink: { [model, connection] url in
                // An item opens as an app page does: in the app with the Space's session, or in Safari.
                model.openFromHub(url, title: url.host ?? "", in: connection)
            })
            .id(agent.key)
        } else {
            AgentsPage(model: model, connection: connection, loader: loader, icons: icons)
        }
    }

    /// The agent's app on the same machine, from the catalogue: its icon and its name (cardApp in
    /// src/web/ChatCards.tsx). The Space's own agents have no app entry and get no header.
    private func cardApp(_ agent: CatalogueEntry) -> ChatCardApp {
        var parts = agent.ref.split(separator: "/").map(String.init)
        if let peer = agent.peer, parts.first == peer { parts.removeFirst() }
        guard parts.count == 2 else { return ChatCardApp() }
        let ref = agent.peer.map { "\($0)/\(parts[0])" } ?? parts[0]
        guard let app = loader.catalogue?.apps.first(where: { $0.ref == ref }) else { return ChatCardApp() }
        return ChatCardApp(icon: app.icon, name: app.displayTitle())
    }
}

/// One agent's conversation: the messages, the reply as it streams in, and the field to write in.
/// The model and the permission mode are the agent's defaults; the web panel's chat can pick them.
/// It is drawn as the panel's chat on a phone (src/web/Chat.tsx): a translucent sheet over the
/// Space's backdrop, the agent and the state of the conversation in the head, the composer on
/// the sheet under a hairline.
struct ChatPage: View {
    let agent: CatalogueEntry
    @ObservedObject var store: ChatStore
    let icons: IconStore
    let backdrop: BackdropStore
    /// The agent's variant on each machine, this one among them; a menu in the head when there are several.
    var machines: [CatalogueEntry] = []
    var pickMachine: ((CatalogueEntry) -> Void)? = nil
    /// The app heading the agent's chat cards, and where an item's link opens.
    var cardApp = ChatCardApp()
    var openCardLink: (URL) -> Void = { _ in }
    @State private var picked: [PhotosPickerItem] = []
    @State private var reading = 0
    @StateObject private var voice = OmniboxVoice()

    var body: some View {
        VStack(spacing: 0) {
            ScrollViewReader { proxy in
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 12) {
                        if store.bubbles.isEmpty { intro }
                        ForEach(store.bubbles) { bubble in
                            ChatBubble(bubble: bubble, answer: bubble.live ? { id, allow, answers in await store.answer(id, allow: allow, answers: answers) } : nil,
                                       cardsActionable: !bubble.cards.isEmpty && store.cardsActionable(bubble), cardStores: store.cardStores,
                                       openDelegation: { store.delegationShown = ChatDelegationRef(id: $0) },
                                       grant: store.isRunning ? nil : { denied in Task { await store.grantAndRetry(denied) } })
                        }
                        Color.clear.frame(height: 1).id("end")
                    }
                    .padding(.horizontal, 14).padding(.vertical, 12)
                }
                .scrollDismissesKeyboard(.interactively)
                .onChange(of: store.bubbles.last?.text) { _, _ in proxy.scrollTo("end") }
                .onChange(of: store.bubbles.last?.steps.count) { _, _ in proxy.scrollTo("end") }
                .onChange(of: store.bubbles.count) { _, _ in proxy.scrollTo("end") }
            }
            if let error = store.error {
                Text("Unavailable: \(error)").font(.footnote).foregroundStyle(Theme.danger).padding(.horizontal, 14).padding(.bottom, 6)
            }
            if let error = store.imageError {
                Text(verbatim: error).font(.footnote).foregroundStyle(Theme.danger).padding(.horizontal, 14).padding(.bottom, 6)
            }
            if agent.isOffline {
                Text("\(machineName(agent)) is offline. Pick another machine, or wait until it answers again.")
                    .font(.footnote).foregroundStyle(.secondary).padding(.horizontal, 14).padding(.bottom, 6)
            }
            if !store.images.isEmpty { attachments }
            VStack(spacing: 0) {
                options
                composer
            }
            .overlay(alignment: .top) { Theme.hairline.frame(height: 1) }
        }
        .background {
            ZStack {
                SpaceBackdrop(store: backdrop)
                Sheet()
            }
        }
        .navigationTitle(Text(verbatim: agent.displayTitle()))
        .toolbar {
            ToolbarItem(placement: .principal) { head }
            // As the head of the panel's chat on a phone: Stop while a turn runs, the history, a new conversation.
            ToolbarItemGroup(placement: .primaryAction) {
                if store.isRunning {
                    Button { store.stop() } label: {
                        if store.stopping { ProgressView() } else { Image(systemName: "stop.fill") }
                    }
                    .disabled(store.stopping)
                    .accessibilityLabel(store.stopping ? Text("Stopping") : Text("Stop"))
                }
                if !store.jobs.isEmpty { jobsMenu }
                if machines.count > 1 { machineMenu }
                Menu {
                    if store.sessions.isEmpty {
                        Text("No earlier chats")
                    } else {
                        Section {
                            ForEach(store.sessions.prefix(20)) { session in
                                Button { Task { await store.open(session) } } label: {
                                    Text(verbatim: Self.title(of: session))
                                }
                            }
                        } header: {
                            Text("Earlier chats")
                        }
                    }
                } label: {
                    Image(systemName: "clock.arrow.circlepath")
                }
                .disabled(!store.canLeave)
                .accessibilityLabel(Text("Chats"))
                Button { store.newChat() } label: { Image(systemName: "square.and.pencil") }
                    .disabled(!store.canLeave)
                    .accessibilityLabel(Text("New Chat"))
            }
        }
        .onChange(of: picked) { _, items in
            guard !items.isEmpty else { return }
            picked = []
            load(items)
        }
        .environment(\.chatCards, ChatCardsContext(icons: icons, app: cardApp, open: openCardLink))
        // A picture a reply names by its path on the agent's machine (docs/panel.md#chat).
        .environment(\.chatImages, ChatImageContext(source: ChatImageSource(base: store.base, sid: store.sessionID), api: store.api))
        .sheet(item: $store.delegationShown) { ref in
            ChatDelegationPage(api: store.api, id: ref.id, delegator: agent.displayTitle())
        }
        .task {
            store.facts = agent.agent
            await store.loadTeam()
            await store.restore()
        }
        // The watch stream while the page is open: turns started elsewhere and background jobs.
        .task { await store.watch() }
        .task { await store.loadSessions() }
        .task(id: store.isRunning) { if !store.isRunning { await store.loadSessions() } }
    }

    /// The agent, its name and where the conversation stands, as the head of the panel's chat.
    private var head: some View {
        HStack(spacing: 8) {
            EntryIcon(icon: agent.icon, fallback: "person.fill", icons: icons, size: 26, isRound: true)
            VStack(alignment: .leading, spacing: 0) {
                Text(verbatim: agent.displayTitle()).font(.subheadline.weight(.semibold)).foregroundStyle(Theme.text).lineLimit(1)
                HStack(spacing: 0) {
                    Text(store.isRunning ? "Thinking…" : store.inSession ? "in session" : "new session")
                    if machines.count > 1 { Text(verbatim: " · " + machineName(agent)) }
                }
                .font(.caption2).foregroundStyle(.secondary).lineLimit(1)
            }
        }
        .accessibilityElement(children: .combine)
    }

    /// The panel's composer: the attach button, the field on the sheet's glass, and the round Send.
    /// A message written during a turn joins it (docs/runtimes.md#live-chat), so Send stays.
    private var composer: some View {
        HStack(alignment: .bottom, spacing: 8) {
            PhotosPicker(selection: $picked, maxSelectionCount: max(1, 4 - store.images.count), matching: .images) {
                Image(systemName: "paperclip").font(.system(size: 18)).frame(width: 36, height: 36)
                    .foregroundStyle(.secondary)
            }
            .foregroundStyle(.secondary)
            .disabled(store.images.count >= 4 || reading > 0)
            .accessibilityLabel(Text("Add images"))
            HStack(alignment: .bottom, spacing: 4) {
                TextField(text: $store.draft, prompt: Text(store.isRunning ? "Add to the reply in progress…" : "Message"), axis: .vertical) { Text("Message") }
                    .lineLimit(1...6)
                    .padding(.vertical, 8)
                // Only where the Space can transcribe; what is heard goes into the field, unsent.
                VoiceMic(voice: voice, api: store.api, text: $store.draft, size: 16).padding(.bottom, 4)
            }
            .padding(.leading, 12).padding(.trailing, 6)
            .frame(minHeight: 36)
            .background(Theme.glass, in: RoundedRectangle(cornerRadius: Theme.radiusSmall, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: Theme.radiusSmall, style: .continuous).strokeBorder(Theme.glassBorder))
            ChatSendButton(enabled: store.canSend && reading == 0 && !agent.isOffline) { store.send() }
        }
        .padding(.horizontal, 14).padding(.top, 8).padding(.bottom, 10)
    }

    /// The next turn's model and permission, as the panel's chat picks them (the Orders composer's
    /// pills): the agent's runtime and tier when it offers them, else the shared Claude model; the
    /// permission, which for a team member is the team's. A Full member is warned about.
    private var options: some View {
        let facts = agent.agent
        let value = store.modelValue
        let model: [ComposerPill.Choice]
        if let facts, facts.modelOptions != nil {
            var list = [ComposerPill.Choice(id: "", label: ChatModelMenu.defaultLabel(facts), selected: value.isEmpty) { store.pickModel("") }]
            if ChatModelMenu.savedNotOffered(value, facts) {
                list.append(ComposerPill.Choice(id: "saved:" + value, label: ModelChoiceText.saved(value), selected: true) {})
            }
            for g in ChatModelMenu.groups(facts.modelOptions ?? []) {
                for o in g.options {
                    list.append(ComposerPill.Choice(id: o.value, label: o.label, hint: o.reason ?? "", disabled: o.reason != nil,
                                                    selected: o.value == value, section: g.runtime) { store.pickModel(o.value) })
                }
            }
            model = list
        } else {
            model = ChatModelMenu.shared.map { o in ComposerPill.Choice(id: o.value, label: o.label, selected: o.value == value) { store.pickModel(o.value) } }
        }
        let perm = store.turnPermission
        let permissions = ChatPermission.allCases.map { p in
            ComposerPill.Choice(id: p.rawValue, label: p.label, selected: p == perm) { Task { await store.pickPermission(p) } }
        }
        return VStack(alignment: .leading, spacing: 6) {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 6) {
                    ComposerPill(name: String(localized: "Model"), icon: "cpu",
                                 value: facts.map { ChatModelMenu.shown(value, $0) } ?? (ChatModelMenu.shared.first { $0.value == value }?.label ?? value),
                                 active: !value.isEmpty, choices: model,
                                 foot: facts?.modelOptions != nil ? String(localized: "Runtime and model tier (full context)") : String(localized: "Model (next message)"),
                                 disabled: facts?.modelOptions != nil && store.isRunning)
                    ComposerPill(name: String(localized: "Permission"), icon: "lock.shield", value: perm.label,
                                 active: perm != .readOnly, danger: perm == .all, choices: permissions,
                                 foot: store.member != nil ? String(localized: "The team's permission for this member (Orders › Settings › Team): orders and delegations use it too") : nil)
                }
            }
            if let m = store.member, m.permission == .full {
                Text("Full permission: \(m.name(Lang.current)) runs any command and changes any file on this machine without asking, deletions and deploys included; the members it delegates to run with Full too.")
                    .font(.caption2).foregroundStyle(Theme.danger).fixedSize(horizontal: false, vertical: true)
            }
            if let e = store.permError {
                Text(verbatim: e).font(.caption2).foregroundStyle(Theme.danger).fixedSize(horizontal: false, vertical: true)
            }
        }
        .padding(.horizontal, 14).padding(.top, 10)
    }

    /// The conversation's background jobs: a count while some run, the list under it.
    private var jobsMenu: some View {
        let running = store.jobs.filter(\.isRunning).count
        return Menu {
            Section {
                ForEach(store.jobs.reversed()) { j in
                    let time = Date(timeIntervalSince1970: (j.endedAt ?? j.startedAt) / 1000).formatted(date: .omitted, time: .shortened)
                    Button {} label: {
                        Text(verbatim: "\(ChatJobText.kind(j.kind)) · \(j.description?.isEmpty == false ? j.description! : j.id)")
                        Text(verbatim: "\(ChatJobText.status(j.status)) · \(time)")
                    }
                }
            } header: { Text("Background jobs") }
        } label: {
            HStack(spacing: 3) {
                Image(systemName: "waveform.path.ecg")
                if running > 0 { Text(verbatim: "\(running)").font(.caption.weight(.semibold)).monospacedDigit() }
            }
            .foregroundStyle(running > 0 ? Theme.link : Color.secondary)
        }
        .accessibilityLabel(Text(running > 0 ? String(format: String(localized: "%lld in background"), running) : String(localized: "Background jobs")))
    }

    /// The pictures waiting to go with the next message, each with a button to take it off.
    private var attachments: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                ForEach(store.images) { image in
                    ChatImageThumb(image: image)
                        .overlay(alignment: .topTrailing) {
                            Button { store.images.removeAll { $0.id == image.id } } label: {
                                Image(systemName: "xmark.circle.fill").font(.system(size: 18))
                                    .symbolRenderingMode(.palette).foregroundStyle(.white, .black.opacity(0.6))
                            }
                            .buttonStyle(.plain).padding(3)
                            .accessibilityLabel(Text("Remove image"))
                        }
                }
            }
            .padding(.horizontal, 16).padding(.vertical, 8)
        }
    }

    /// Reads the chosen pictures in the order chosen. PNG, JPEG, GIF and WebP within 5 MB go as
    /// they are; anything else (HEIC from the camera among them) is re-encoded as JPEG.
    private func load(_ items: [PhotosPickerItem]) {
        reading += 1
        Task { @MainActor in
            defer { reading -= 1 }
            for item in items {
                guard let data = try? await item.loadTransferable(type: Data.self), let image = Self.chatImage(data, number: store.images.count + 1) else {
                    store.imageError = String(localized: "Could not read this image.")
                    continue
                }
                if !store.attach(image) { break }
            }
        }
    }

    static func chatImage(_ data: Data, number: Int) -> ChatImage? {
        if let type = ChatRows.imageType(of: data), data.count <= ChatRows.maxImageBytes {
            return ChatImage(name: "Image \(number).\(type.ext)", mediaType: type.mime, bytes: data)
        }
        guard let picture = CapturePicture.prepare(data) else { return nil }
        return ChatImage(name: "Image \(number).\(picture.kind.fileExtension)", mediaType: picture.kind.mimeType, bytes: picture.data)
    }

    /// The machines the agent runs on; an offline one is shown and cannot be picked.
    private var machineMenu: some View {
        Menu {
            Section {
                ForEach(machines) { m in
                    Button { pickMachine?(m) } label: {
                        if m.key == agent.key {
                            Label { Text(verbatim: machineLabel(m)) } icon: { Image(systemName: "checkmark") }
                        } else {
                            Text(verbatim: machineLabel(m))
                        }
                    }
                    .disabled(m.isOffline && m.key != agent.key)
                }
            } header: {
                Text("The machine the agent runs on")
            }
        } label: {
            Image(systemName: "desktopcomputer")
        }
        .accessibilityLabel(Text("Machine"))
    }

    private func machineName(_ m: CatalogueEntry) -> String { m.peer ?? String(localized: "This machine") }

    private func machineLabel(_ m: CatalogueEntry) -> String {
        m.isOffline ? machineName(m) + " (" + String(localized: "offline") + ")" : machineName(m)
    }

    /// An earlier chat's name in the history: its title, or "Untitled" with when it was, as on Android.
    static func title(of session: ChatSessionInfo) -> String {
        if let title = session.title, !title.isEmpty { return String(title.prefix(60)) }
        let untitled = String(localized: "Untitled")
        guard let ts = session.ts else { return untitled }
        return untitled + " · " + HubFormat.relative(Date(timeIntervalSince1970: ts / 1000))
    }

    private var intro: some View {
        VStack(spacing: 6) {
            EntryIcon(icon: agent.icon, fallback: "person.fill", icons: icons, size: 52, isRound: true)
                .padding(.bottom, 2)
            Text(verbatim: agent.displayTitle()).font(.subheadline.weight(.semibold)).foregroundStyle(Theme.text)
            if let detail = agent.displayDetail() {
                Text(verbatim: detail).font(.footnote).foregroundStyle(.secondary).multilineTextAlignment(.center)
            }
        }
        .frame(maxWidth: .infinity).padding(.top, 28).padding(.horizontal, 20)
    }
}

/// The panel's Send: a round button in the accent's gradient, grey while there is nothing to send.
struct ChatSendButton: View {
    let enabled: Bool
    let send: () -> Void

    var body: some View {
        Button(action: send) {
            Image(systemName: "arrow.up").font(.system(size: 16, weight: .bold))
                .foregroundStyle(enabled ? Color.white : Color.secondary)
                .frame(width: 36, height: 36)
                .background {
                    if enabled {
                        Circle().fill(LinearGradient(colors: [Theme.accent, Theme.link], startPoint: .topLeading, endPoint: .bottomTrailing))
                    } else {
                        Circle().fill(Theme.text.opacity(0.09))
                    }
                }
        }
        .buttonStyle(.plain)
        .disabled(!enabled)
        .accessibilityLabel(Text("Send"))
    }
}

/// One message. The person's are in the accent; the agent's reply has no bubble, as on the panel:
/// its text and its tool calls in the order they happened, approvals and questions as cards.
struct ChatBubble: View {
    let bubble: ChatStore.Bubble
    /// Answers an approval or the questions of the running turn; nil once the turn is over.
    let answer: ((String, Bool, [String: [String]]?) async -> String?)?
    /// The reply is the conversation's latest, so its cards may act while their token is good.
    var cardsActionable = false
    /// The conversation's card stores; nil draws no cards.
    var cardStores: ChatCardStores? = nil
    /// Opens a delegation the reply started.
    var openDelegation: ((Int) -> Void)? = nil
    /// Grant and retry for the tools the reply was refused.
    var grant: (([String]) -> Void)? = nil

    var body: some View {
        if bubble.isUser {
            // A delegation's result delivered to the conversation reads as a folded result.
            if let h = OrdersRules.resultHeader(bubble.text) {
                OrdersResult(id: h.id, who: h.role, text: OrdersRules.resultBody(bubble.text))
            } else {
                user
            }
        } else {
            reply
        }
    }

    private var user: some View {
        HStack {
            Spacer(minLength: 40)
            VStack(alignment: .trailing, spacing: 6) {
                if !bubble.images.isEmpty {
                    HStack(spacing: 6) { ForEach(bubble.images) { ChatImageThumb(image: $0) } }
                }
                if !bubble.text.isEmpty {
                    Self.rendered(bubble.text).foregroundStyle(Theme.text).textSelection(.enabled)
                }
            }
            .padding(.horizontal, 12).padding(.vertical, 8)
            // The panel's `.msg.user`: the link colour faintly, its corner by the edge drawn in.
            .background(Theme.link.opacity(0.14), in: Self.userShape)
            .overlay(Self.userShape.strokeBorder(Theme.link.opacity(0.2)))
        }
    }

    private static var userShape: UnevenRoundedRectangle {
        let r = Theme.radiusSmall
        return UnevenRoundedRectangle(topLeadingRadius: r, bottomLeadingRadius: r, bottomTrailingRadius: 4, topTrailingRadius: r, style: .continuous)
    }

    private var waitingFor: String? {
        guard bubble.live else { return nil }
        let waiting = bubble.steps.filter { $0.kind == .approval && $0.state == .waiting }
        if waiting.isEmpty { return nil }
        return waiting.contains { bubble.asks[$0.id] != nil } ? String(localized: "Waiting for your answer…") : String(localized: "Waiting for your approval…")
    }

    private var reply: some View {
        VStack(alignment: .leading, spacing: 10) {
            if bubble.background {
                Label("Started by a background event", systemImage: "bell.badge").font(.caption).foregroundStyle(.secondary)
            }
            if bubble.steps.isEmpty {
                if !bubble.text.isEmpty { ChatMarkdownText(text: bubble.text) }
            } else {
                ChatStepList(steps: bubble.steps, asks: bubble.asks, historic: bubble.historic, answer: bubble.live ? answer : nil,
                             openDelegation: openDelegation)
                if let note = bubble.note {
                    Text(verbatim: note).font(.footnote).foregroundStyle(note.hasPrefix("⚠️") ? Theme.danger : .secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            if !bubble.cards.isEmpty, let cardStores {
                ChatCardsView(cards: bubble.cards, actionable: cardsActionable, stores: cardStores)
            }
            ForEach(Array(bubble.pending.enumerated()), id: \.offset) { item in
                ChatSteerLine(text: item.element, pending: true)
            }
            if let waitingFor {
                Text(verbatim: waitingFor).font(.caption).foregroundStyle(.secondary)
            }
            // A refusal without an approval to answer: the panel's Grant and retry.
            if !bubble.denied.isEmpty, !bubble.live, !bubble.steps.contains(where: { $0.kind == .approval }) {
                VStack(alignment: .leading, spacing: 6) {
                    Text(String(format: String(localized: "⛔ %@ was refused for lack of permission"), bubble.denied.joined(separator: ", ")))
                        .font(.footnote).foregroundStyle(Theme.danger)
                    if let grant {
                        Button("Grant and retry") { grant(bubble.denied) }.buttonStyle(.bordered).controlSize(.small)
                    }
                }
            }
            if let activity = bubble.activity {
                HStack(spacing: 8) {
                    ProgressView().controlSize(.small)
                    Text(verbatim: Self.text(activity)).font(.footnote).foregroundStyle(.secondary)
                }
            }
        }
        .padding(.horizontal, 2)
        .padding(.trailing, 16)
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    /// Inline Markdown (bold, code, links) with the line breaks kept, for the person's own words.
    static func rendered(_ text: String) -> Text {
        let options = AttributedString.MarkdownParsingOptions(interpretedSyntax: .inlineOnlyPreservingWhitespace)
        if let rich = try? AttributedString(markdown: text, options: options) { return Text(rich) }
        return Text(verbatim: text)
    }

    static func text(_ activity: ChatActivity) -> String {
        switch activity {
        case .starting: return String(localized: "Starting…")
        case .reconnecting: return String(localized: "Reconnecting…")
        case .background: return String(localized: "A background job reported back; the agent is replying…")
        case .thinking(let model): return model.isEmpty ? String(localized: "Thinking…") : String(localized: "Thinking (\(model))…")
        case .running(let tool): return String(localized: "Running \(tool)…")
        }
    }
}

/// A picture of a message, small and square.
struct ChatImageThumb: View {
    let image: ChatImage

    var body: some View {
        if let picture = CapturePicture.preview(image.bytes, maxPixelSize: 240) {
            Image(uiImage: picture).resizable().scaledToFill()
                .frame(width: 72, height: 72)
                .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
                .accessibilityLabel(Text(verbatim: image.name))
        }
    }
}

/// A run of calls of a past conversation folded to one line (src/web/ChatToolRow.tsx): what kind
/// of work ran and how many calls, so a reopened chat reads as its answers; a tap opens the calls.
struct ChatToolGroup: View {
    let steps: [ChatStep]
    @State private var open = false

    private var title: String {
        ChatRows.allCommands(steps) ? String(localized: "Ran commands") : String(localized: "Called tools")
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            Button { withAnimation(.easeOut(duration: 0.15)) { open.toggle() } } label: {
                HStack(spacing: 6) {
                    Image(systemName: "chevron.right").font(.caption2.weight(.semibold)).frame(width: 16)
                        .rotationEffect(.degrees(open ? 90 : 0))
                    Text(verbatim: title).font(.footnote.weight(.medium))
                    Text(verbatim: "\(steps.count)").font(.caption2).monospacedDigit().opacity(0.7)
                    Spacer(minLength: 0)
                }
                .foregroundStyle(open ? Theme.text : .secondary)
                .padding(.vertical, 4).padding(.horizontal, 4)
                .background(open ? Theme.text.opacity(0.05) : .clear, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(Text(verbatim: "\(title), \(steps.count)"))
            .accessibilityHint(Text(open ? "Hides the calls" : "Shows the calls"))
            if open {
                VStack(alignment: .leading, spacing: 2) { ForEach(steps) { ChatToolRow(step: $0) } }
                    .padding(.leading, 22)
            }
        }
    }
}

/// One tool call as a quiet single line (src/web/ChatToolRow.tsx): its glyph, title and first
/// line; a running call spins, and once it ends its dot says how, red for a failure and green
/// for a success. A tap opens the call's full input and output.
struct ChatToolRow: View {
    let step: ChatStep
    @State private var open = false

    private var kind: ChatRows.Tool { ChatRows.tool(step.title) }
    private var expandable: Bool { ChatRows.expandable(step) }
    private var failed: Bool { step.state == .failed }

    private var title: String {
        switch kind {
        case .bash: return String(localized: "Bash")
        case .read: return String(localized: "Read")
        case .write: return String(localized: "Write")
        case .edit: return String(localized: "Edit")
        case .search: return String(localized: "Search")
        case .web: return String(localized: "Web")
        case .code: return String(localized: "Code")
        case .task: return String(localized: "Agent")
        case .plan: return String(localized: "Plan")
        case .monitor: return String(localized: "Monitor")
        case .other: return ChatRows.plainName(step.title)
        }
    }

    private var symbol: String {
        switch kind {
        case .bash: return "terminal"
        case .read: return "doc.text"
        case .write, .edit: return "square.and.pencil"
        case .search: return "magnifyingglass"
        case .web: return "globe"
        case .code: return "number"
        case .task: return "sparkle"
        case .plan: return "list.bullet"
        case .monitor: return "waveform.path.ecg"
        case .other: return "gearshape"
        }
    }

    /// The dot between title and line: how the call ended, or the row's own color before that.
    private var dot: AnyShapeStyle {
        switch step.state {
        case .failed: return AnyShapeStyle(Theme.danger)
        case .succeeded: return AnyShapeStyle(Theme.success)
        default: return AnyShapeStyle(.secondary)
        }
    }

    /// Only what needs a look is said: a failure, a call without a result, one still running.
    private var cue: String? {
        switch step.state {
        case .running: return String(localized: "Running")
        case .failed: return String(localized: "Failed")
        case .incomplete: return String(localized: "No result received")
        case .background: return String(localized: "Running in background")
        case .stopped: return String(localized: "Stopped")
        default: return nil
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Button { if expandable { open.toggle() } } label: { row }
                .buttonStyle(.plain)
                .disabled(!expandable)
                .accessibilityLabel(Text(verbatim: [title, ChatRows.summary(step.text), cue ?? ""].filter { !$0.isEmpty }.joined(separator: ", ")))
                .accessibilityHint(expandable ? Text(open ? "Hides the input and output" : "Shows the input and output") : Text(verbatim: ""))
            if open { details }
        }
    }

    private var row: some View {
        HStack(spacing: 6) {
            Image(systemName: open ? "chevron.up" : symbol).font(.caption).frame(width: 16)
            Text(verbatim: title).font(.footnote.weight(.medium)).layoutPriority(1)
            let summary = ChatRows.summary(step.text)
            if !summary.isEmpty {
                Circle().fill(dot).frame(width: 3, height: 3).padding(.horizontal, 2)
                Text(verbatim: summary).font(.caption.monospaced()).lineLimit(1).truncationMode(.tail)
                    .foregroundStyle(failed ? Theme.danger : .secondary)
            }
            Spacer(minLength: 4)
            if step.state == .running || step.state == .background { ProgressView().controlSize(.mini) }
            if let cue { Text(verbatim: cue).font(.caption2).foregroundStyle(failed ? Theme.danger : .secondary).layoutPriority(1) }
        }
        .foregroundStyle(open ? Theme.text : .secondary)
        .padding(.vertical, 4).padding(.horizontal, 4)
        .background(open ? Theme.text.opacity(0.05) : .clear, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
        .contentShape(Rectangle())
    }

    private var details: some View {
        VStack(alignment: .leading, spacing: 0) {
            if !step.text.isEmpty { io(String(localized: "IN"), step.text, failed: false) }
            if !step.text.isEmpty && !step.output.isEmpty { Divider().overlay(Theme.hairline) }
            if !step.output.isEmpty {
                io(String(localized: "OUT"), step.output, failed: failed)
                if step.output.count >= 12000 {
                    Text("Output limited to 12,000 characters.").font(.caption2).foregroundStyle(.secondary)
                        .padding(.horizontal, 10).padding(.bottom, 8)
                }
            }
        }
        .background(Theme.codeBackground, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(Theme.hairline))
        .padding(.leading, 22)
    }

    private func io(_ label: String, _ text: String, failed: Bool) -> some View {
        HStack(alignment: .top, spacing: 10) {
            Text(verbatim: label).font(.caption2.weight(.semibold)).foregroundStyle(.secondary).frame(minWidth: 26, alignment: .leading)
            ScrollView(.vertical) {
                Text(verbatim: text).font(.caption.monospaced()).foregroundStyle(failed ? Theme.danger : Theme.text)
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            .frame(maxHeight: 180)
            .fixedSize(horizontal: false, vertical: true)
        }
        .padding(.horizontal, 10).padding(.vertical, 8)
    }
}

/// An action the agent waits on (docs/runtimes.md#live-chat): what it wants to do, why, and the
/// person's answer while the turn runs. Nothing is allowed without a tap here.
struct ChatApprovalCard: View {
    let step: ChatStep
    let answer: ((String, Bool, [String: [String]]?) async -> String?)?
    @State private var sending = false
    @State private var error = ""

    private var waiting: Bool { step.state == .waiting && answer != nil }

    private var status: String {
        switch step.state {
        case .waiting: return String(localized: "Waiting for you")
        case .allowed: return String(localized: "Allowed")
        case .denied: return String(localized: "Denied")
        case .cancelled: return String(localized: "Not answered")
        default: return ""
        }
    }

    private var asked: some View {
        Text(verbatim: step.text).font(.caption.monospaced())
            .frame(maxWidth: .infinity, alignment: .leading)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 8) {
                ChatWorkIcon(symbol: "exclamationmark.shield", tint: Theme.warning)
                Text(verbatim: step.title).font(.footnote.weight(.semibold))
                Spacer(minLength: 6)
                Text(status).font(.caption2).foregroundStyle(stateColor)
            }
            if !step.text.isEmpty {
                if waiting {
                    // Whole while it waits: nobody allows what they were not shown.
                    ViewThatFits(in: .vertical) {
                        asked
                        ScrollView { asked }
                    }
                    .frame(maxHeight: 220)
                } else {
                    asked.lineLimit(4)
                }
            }
            if !step.output.isEmpty {
                Text(verbatim: step.output).font(.caption).foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
            if waiting {
                HStack(spacing: 8) {
                    Button("Allow") { reply(allow: true) }
                        .buttonStyle(.borderedProminent)
                    Button("Deny") { reply(allow: false) }
                        .buttonStyle(.bordered)
                }
                .controlSize(.small)
                .buttonBorderShape(.capsule)
                .disabled(sending)
            }
            if !error.isEmpty {
                Text(verbatim: error).font(.caption).foregroundStyle(Theme.danger)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .chatWork(tint: step.state == .waiting ? Theme.warning : nil, fill: 0.10, edge: 0.40)
    }

    private var stateColor: Color {
        switch step.state {
        case .waiting: return Theme.warning
        case .allowed: return Theme.success
        case .denied: return Theme.danger
        default: return .secondary
        }
    }

    private func reply(allow: Bool) {
        guard let answer else { return }
        sending = true
        error = ""
        Task { @MainActor in
            let requestID = String(step.id.dropFirst("approval:".count))
            if let failed = await answer(requestID, allow, nil) { error = failed }
            sending = false
        }
    }
}

/// A question the agent asks while its turn runs (src/web/Chat.tsx `QuestionStep`): pick an
/// option or type an answer. One question with one choice goes back on the tap; otherwise the
/// answers go back with Send. Skip answers nothing and the agent goes on without it.
struct ChatQuestionCard: View {
    let step: ChatStep
    let ask: ChatAsk
    let answer: ((String, Bool, [String: [String]]?) async -> String?)?
    @State private var picked: [String: [String]] = [:]
    @State private var typed: [String: String] = [:]
    @State private var sending = false
    @State private var error = ""

    private var questions: [ChatRows.Question] { ask.questions }
    private var waiting: Bool { step.state == .waiting && answer != nil }

    private var status: String {
        switch step.state {
        case .waiting: return String(localized: "Waiting for you")
        case .allowed: return String(localized: "Answered")
        case .denied: return String(localized: "Skipped")
        case .cancelled: return String(localized: "Not answered")
        default: return ""
        }
    }

    private func answerOf(_ q: ChatRows.Question) -> [String] {
        ChatRows.answer(to: q, picked: picked[q.id] ?? [], typed: typed[q.id] ?? "")
    }

    private var all: [String: [String]] {
        Dictionary(uniqueKeysWithValues: questions.map { ($0.id, answerOf($0)) })
    }

    private var ready: Bool { questions.allSatisfy { !answerOf($0).isEmpty } }

    /// Send is needed when a tap alone cannot finish the answer.
    private var needsSend: Bool {
        questions.count > 1 || questions.contains { $0.multiple } || questions.contains { !(typed[$0.id] ?? "").trimmingCharacters(in: .whitespaces).isEmpty }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                ChatWorkIcon(symbol: "questionmark.circle", tint: Theme.link)
                Text("Question").font(.footnote.weight(.semibold))
                Spacer(minLength: 6)
                Text(status).font(.caption2).foregroundStyle(step.state == .waiting ? Theme.link : .secondary)
            }
            ForEach(questions) { q in item(q) }
            if waiting {
                HStack(spacing: 8) {
                    if needsSend {
                        Button("Send") { reply(all) }
                            .buttonStyle(.borderedProminent).disabled(!ready)
                    }
                    Button("Skip") { reply(nil) }
                        .buttonStyle(.bordered)
                }
                .controlSize(.small)
                .buttonBorderShape(.capsule)
                .disabled(sending)
            }
            if !error.isEmpty {
                Text(verbatim: error).font(.caption).foregroundStyle(Theme.danger)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .chatWork(tint: step.state == .waiting ? Theme.link : nil, fill: 0.08, edge: 0.35)
    }

    @ViewBuilder private func item(_ q: ChatRows.Question) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            if let header = q.header, !header.isEmpty {
                Text(verbatim: header).font(.caption2.weight(.semibold)).foregroundStyle(.secondary)
            }
            Text(verbatim: q.question).font(.subheadline).foregroundStyle(Theme.text)
                .fixedSize(horizontal: false, vertical: true)
            if waiting {
                ForEach(q.options, id: \.label) { option in
                    let on = (picked[q.id] ?? []).contains(option.label) && (q.multiple || (typed[q.id] ?? "").trimmingCharacters(in: .whitespaces).isEmpty)
                    Button { choose(q, option.label) } label: {
                        HStack(alignment: .firstTextBaseline, spacing: 8) {
                            Image(systemName: q.multiple ? (on ? "checkmark.square.fill" : "square") : (on ? "largecircle.fill.circle" : "circle"))
                                .foregroundStyle(on ? Theme.link : .secondary)
                            VStack(alignment: .leading, spacing: 2) {
                                Text(verbatim: option.label).font(.footnote.weight(.semibold)).foregroundStyle(Theme.text)
                                if let d = option.description, !d.isEmpty {
                                    Text(verbatim: d).font(.caption).foregroundStyle(.secondary)
                                        .fixedSize(horizontal: false, vertical: true)
                                }
                            }
                            Spacer(minLength: 0)
                        }
                        .padding(.horizontal, 10).padding(.vertical, 8)
                        .background(on ? Theme.link.opacity(0.14) : .clear, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                        .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(on ? Theme.link : Color.secondary.opacity(0.3)))
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .disabled(sending)
                    .accessibilityAddTraits(on ? .isSelected : [])
                }
                TextField(text: Binding(get: { typed[q.id] ?? "" }, set: { typed[q.id] = $0 }),
                          prompt: Text(q.options.isEmpty ? "Your answer" : "Or type your own answer")) { Text("Your answer") }
                    .font(.footnote)
                    .padding(.horizontal, 10).padding(.vertical, 8)
                    .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).strokeBorder(Color.secondary.opacity(0.3)))
                    .disabled(sending)
                    .submitLabel(.send)
                    .onSubmit { if ready { reply(all) } }
            } else if let shown = ask.answers?[q.id], !shown.isEmpty {
                Text(verbatim: "→ " + shown.joined(separator: ", ")).font(.footnote.weight(.semibold)).foregroundStyle(Theme.link)
            }
        }
    }

    private func choose(_ q: ChatRows.Question, _ label: String) {
        let current = picked[q.id] ?? []
        picked[q.id] = q.multiple ? (current.contains(label) ? current.filter { $0 != label } : current + [label]) : [label]
        if !q.multiple { typed[q.id] = "" }
        if questions.count == 1 && !q.multiple { reply(all) }
    }

    private func reply(_ answers: [String: [String]]?) {
        guard let answer else { return }
        sending = true
        error = ""
        Task { @MainActor in
            let requestID = String(step.id.dropFirst("approval:".count))
            if let failed = await answer(requestID, answers != nil, answers) { error = failed }
            sending = false
        }
    }
}

/// A message the person added while the turn ran, waiting for the agent to read it or already read.
struct ChatSteerLine: View {
    let text: String
    var pending = false
    /// Who added it; nil: the person.
    var by: String? = nil

    /// The panel's `.chat-steer`: a line in the link colour down its edge, dashed while it waits.
    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 4) {
            Text(verbatim: "↳ " + (by ?? String(localized: "You"))).font(.footnote.weight(.semibold)).foregroundStyle(Theme.link)
            if !text.isEmpty { Text(verbatim: text).font(.footnote).foregroundStyle(Theme.text) }
            if pending {
                Text(verbatim: "· " + String(localized: "the agent reads it after its current step")).font(.caption2).foregroundStyle(.secondary)
            }
        }
        .padding(.horizontal, 10).padding(.vertical, 6)
        .frame(maxWidth: .infinity, alignment: .leading)
        .overlay(alignment: .leading) {
            Line().stroke(Theme.link, style: StrokeStyle(lineWidth: 2, dash: pending ? [4, 3] : []))
                .frame(width: 2)
        }
        .opacity(pending ? 0.6 : 1)
    }

    private struct Line: Shape {
        func path(in rect: CGRect) -> Path {
            Path { p in
                p.move(to: CGPoint(x: rect.midX, y: rect.minY))
                p.addLine(to: CGPoint(x: rect.midX, y: rect.maxY))
            }
        }
    }
}

/// The small glyph at the head of an approval or a question, on a tile of its own colour.
struct ChatWorkIcon: View {
    let symbol: String
    let tint: Color

    var body: some View {
        Image(systemName: symbol).font(.caption.weight(.semibold)).foregroundStyle(tint)
            .frame(width: 22, height: 22)
            .background(tint.opacity(0.14), in: RoundedRectangle(cornerRadius: 6, style: .continuous))
            .accessibilityHidden(true)
    }
}

extension View {
    /// The panel's `.chat-work` card: the sheet's glass without a border, tinted and edged in the
    /// colour of what it waits for while it waits.
    func chatWork(tint: Color?, fill: Double, edge: Double) -> some View {
        let shape = RoundedRectangle(cornerRadius: Theme.radiusSmall, style: .continuous)
        return background {
            ZStack {
                shape.fill(Theme.glass)
                if let tint { shape.fill(tint.opacity(fill)) }
            }
        }
        .overlay { if let tint { shape.strokeBorder(tint.opacity(edge)) } }
    }
}

/// A reply's steps in the order they happened (src/web/ChatWork.tsx `RunSteps`): its words, runs of
/// tool calls (folded in a past conversation), approvals and questions as cards, messages added
/// while it ran, the delegations it started and the reports ai-space put in. The agent chat and the
/// Orders page draw a turn with it.
struct ChatStepList: View {
    let steps: [ChatStep]
    let asks: [String: ChatAsk]
    var historic = false
    /// Answers an approval or the questions of the running turn; nil once the turn is over.
    let answer: ((String, Bool, [String: [String]]?) async -> String?)?
    /// What a text step shows of its words (the Orders page leaves the Director's status line out).
    var words: (String) -> String = { $0 }
    /// Who added a message while it ran; nil: the person.
    var steerBy: (String) -> String? = { _ in nil }
    /// The delegations the page knows, for a restored step that holds only the id.
    var delegations: [DelegationView] = []
    /// Opens a delegation's own conversation; nil: the card does not open.
    var openDelegation: ((Int) -> Void)? = nil

    var body: some View {
        ForEach(ChatRows.groups(steps)) { group in
            switch group {
            case .tools(let run):
                if ChatRows.folds(run, historic: historic) {
                    ChatToolGroup(steps: run)
                } else {
                    VStack(alignment: .leading, spacing: 2) { ForEach(run) { ChatToolRow(step: $0) } }
                }
            case .step(let step):
                switch step.kind {
                case .text:
                    let shown = words(step.text)
                    if !shown.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { ChatMarkdownText(text: shown) }
                case .approval:
                    if let ask = asks[step.id] {
                        ChatQuestionCard(step: step, ask: ask, answer: answer)
                    } else {
                        ChatApprovalCard(step: step, answer: answer)
                    }
                case .steer, .tool:
                    ChatSteerLine(text: step.text, by: steerBy(step.text))
                case .delegation:
                    ChatDelegationStep(step: step, known: delegations, open: openDelegation)
                case .notice:
                    Label { Text(verbatim: step.text).font(.footnote) } icon: { Image(systemName: "info.circle") }
                        .foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
        }
    }
}

/// A delegation the turn started (docs/orders.md#in-the-chat-view): who it went to, its number
/// and state, and what it asks or gave; on the Orders page a tap opens the delegate's conversation.
struct ChatDelegationStep: View {
    let step: ChatStep
    let known: [DelegationView]
    let open: ((Int) -> Void)?

    private var delegation: DelegationView? {
        if let d = step.output.data(using: .utf8).flatMap({ try? JSONDecoder().decode(DelegationView.self, from: $0) }) {
            // The page's own copy is newer than the event the turn sent at its start.
            return known.first { $0.id == d.id } ?? d
        }
        return step.delegationID.flatMap { id in known.first { $0.id == id } }
    }

    var body: some View {
        let d = delegation
        let id = d?.id ?? step.delegationID ?? 0
        let content = VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 8) {
                ChatWorkIcon(symbol: "person.2.fill", tint: Theme.link)
                Text(verbatim: d.map { $0.to.title.isEmpty ? $0.to.role : $0.to.title } ?? step.title).font(.footnote.weight(.semibold))
                Text(verbatim: "#\(id)").font(.caption2.monospaced()).foregroundStyle(.secondary)
                Spacer(minLength: 6)
                if let d { OrdersStateLabel(state: d.state).font(.caption2) }
                if open != nil { Image(systemName: "chevron.right").font(.caption2).foregroundStyle(.tertiary) }
            }
            if let d, d.state == .waiting, let ask = d.asking.first {
                Text(verbatim: OrdersRules.plainWords(ask)).font(.caption).foregroundStyle(Theme.warning).lineLimit(3)
            } else if let d, d.ended, !OrdersRules.resultLine(d).isEmpty {
                Text(verbatim: OrdersRules.resultLine(d)).font(.caption).foregroundStyle(.secondary).lineLimit(2)
            }
        }
        .padding(10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .chatWork(tint: d?.state == .waiting ? Theme.warning : nil, fill: 0.10, edge: 0.40)
        if let open, id > 0 {
            Button { open(id) } label: { content }.buttonStyle(.plain)
                .accessibilityLabel(Text("Open the delegate's conversation"))
        } else {
            content
        }
    }
}

/// A background job's kind and state as the panel names them (`chat.jobs.kind.*`, `chat.jobs.status.*`).
enum ChatJobText {
    static func kind(_ k: String) -> String {
        switch k {
        case "bash": return String(localized: "Command")
        case "monitor": return String(localized: "Monitor")
        case "agent": return String(localized: "Agent")
        default: return String(localized: "Job")
        }
    }

    static func status(_ s: String) -> String {
        switch s {
        case "running": return String(localized: "Running")
        case "completed": return String(localized: "Finished")
        case "failed": return String(localized: "Failed")
        case "stopped": return String(localized: "Stopped")
        default: return s
        }
    }
}

/// A delegation the chat's agent started, opened over the chat: the delegate's conversation as the
/// Orders page draws it, followed while it works, with Stop.
struct ChatDelegationPage: View {
    @StateObject private var store: DelegationStore
    let delegator: String
    @Environment(\.dismiss) private var dismiss
    @Environment(\.scenePhase) private var phase

    init(api: SpaceAPI, id: Int, delegator: String) {
        _store = StateObject(wrappedValue: DelegationStore(api: api, id: id))
        self.delegator = delegator
    }

    var body: some View {
        NavigationStack {
            Group {
                if let d = store.delegation {
                    DelegationConversation(d: d, name: d.to.title.isEmpty ? d.to.role : d.to.title, delegator: delegator,
                                           messages: store.messages, unread: store.unread, run: store.run, error: store.error,
                                           stopping: store.stopping) { Task { await store.stop() } }
                } else if let error = store.error {
                    ContentUnavailableView { Label("Delegation", systemImage: "person.2") } description: { Text(verbatim: error) }
                } else {
                    ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
                }
            }
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .principal) {
                    if let d = store.delegation {
                        VStack(spacing: 1) {
                            HStack(spacing: 6) {
                                OrdersAvatar(name: d.to.title.isEmpty ? d.to.role : d.to.title, size: 18)
                                Text(verbatim: d.to.title.isEmpty ? d.to.role : d.to.title).font(.subheadline.weight(.semibold))
                                Text(verbatim: "#\(d.id)").font(.caption2.monospaced()).foregroundStyle(.secondary)
                            }
                            HStack(spacing: 4) {
                                OrdersStateLabel(state: d.state)
                                if !d.to.machine.isEmpty { Text(verbatim: "· " + d.to.machine) }
                            }
                            .font(.caption2).foregroundStyle(.secondary).lineLimit(1)
                        }
                        .accessibilityElement(children: .combine)
                    }
                }
                ToolbarItem(placement: .cancellationAction) { Button("Done") { dismiss() } }
            }
            .task(id: phase == .active) {
                guard phase == .active else { return }
                await store.watch()
            }
            #if DEBUG
            .task {
                guard DebugScript.stopDelegationOnOpen else { return }
                for _ in 0..<300 where store.delegation.map({ !$0.ended }) != true { try? await Task.sleep(nanoseconds: 100_000_000) }
                try? await Task.sleep(nanoseconds: 2_000_000_000)
                await store.stop()
            }
            #endif
        }
    }
}
