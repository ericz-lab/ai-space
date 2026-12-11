import SwiftUI

/// Orders, the agent command desk (docs/orders.md#the-command-desk-page-as-built, src/web/orders/Orders.tsx),
/// as a phone navigation stack: the list (Topics, Board or Scheduled, with New order, the search,
/// the topics grouped by what they need and the delegations running under them, the Open / Archived
/// switch, the count being sorted and Settings) is the root; a topic's conversation, a delegation's,
/// New order and Settings are pushed over it. The list is read every 5 s while the page is on screen
/// and the app in front; the requests are OrdersStore's.
struct OrdersCover: View {
    @ObservedObject var model: AppModel
    @ObservedObject var store: OrdersStore

    var body: some View {
        NavigationStack(path: $store.path) {
            OrdersPage(store: store)
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) {
                        Button { model.hubPage = nil } label: { Image(systemName: "xmark") }
                            .accessibilityLabel(Text("Close"))
                    }
                }
        }
        .tint(Theme.accent)
        .modifier(OrdersReading(store: store))
    }
}

/// Reads the list every 5 s while the desk is on screen (any page of its stack, a topic opened by
/// a link included) and the app in front, and the team once; nothing runs otherwise.
struct OrdersReading: ViewModifier {
    @ObservedObject var store: OrdersStore
    @Environment(\.scenePhase) private var phase

    func body(content: Content) -> some View {
        content
            .task(id: phase == .active) {
                guard phase == .active else { return }
                await store.poll()
            }
            .task { await store.loadTeam() }
    }
}

struct OrdersPage: View {
    @ObservedObject var store: OrdersStore

    var body: some View {
        content
            .navigationTitle(Text("Orders"))
            .toolbar {
                ToolbarItemGroup(placement: .primaryAction) {
                    Button { store.open(.settings) } label: { Image(systemName: "gearshape") }
                        .accessibilityLabel(Text("Settings"))
                    Button { store.open(.newOrder) } label: { Image(systemName: "square.and.pencil") }
                        .accessibilityLabel(Text("New order"))
                }
            }
            .navigationDestination(for: OrdersStore.Route.self) { route in
                switch route {
                case .newOrder: OrdersNewView(store: store)
                case .topic(let id): OrdersTopicView(store: store, id: id)
                case .delegation(let t, let d): OrdersDelegationView(store: store, topicID: t, id: d)
                case .settings: OrdersSettingsView(store: store)
                }
            }
            .sheet(isPresented: $store.showHelp) { OrdersHelpSheet() }
    }

    @ViewBuilder private var content: some View {
        switch store.page {
        case .topics: OrdersListView(store: store, picker: viewPicker)
        case .board: OrdersBoardView(store: store, picker: viewPicker)
        case .scheduled: OrdersSchedulesView(store: store, picker: viewPicker)
        }
    }

    private var viewPicker: some View {
        Picker(selection: $store.page) {
            Label("Topics", systemImage: "text.bubble").tag(OrdersStore.Page.topics)
            Label("Board", systemImage: "square.grid.3x2").tag(OrdersStore.Page.board)
            Label("Scheduled", systemImage: "calendar").tag(OrdersStore.Page.scheduled)
        } label: { Text("Views") }
        .pickerStyle(.segmented)
        .listRowBackground(Color.clear)
        .listRowInsets(EdgeInsets(top: 4, leading: 0, bottom: 4, trailing: 0))
    }
}

/// The topics: under needs you, working, and ended (today, then earlier, folded past 8), each with
/// its glyph, title (bold when unread), time and second line, its running delegations under it.
struct OrdersListView<Views: View>: View {
    @ObservedObject var store: OrdersStore
    let picker: Views

    var body: some View {
        List {
            Section { picker }
            Section {
                Button { store.open(.newOrder) } label: {
                    Label("New order", systemImage: "plus").font(.body.weight(.semibold)).frame(maxWidth: .infinity)
                }
                .buttonStyle(.borderedProminent).controlSize(.large)
                .listRowBackground(Color.clear)
                .listRowInsets(EdgeInsets())
            }
            if let error = store.error {
                Section {
                    Label { Text("Couldn't load this: \(error)") } icon: { Image(systemName: "exclamationmark.triangle").foregroundStyle(Theme.warning) }
                        .font(.footnote)
                    Button("Retry") { Task { await store.refresh() } }
                }
                .hubRows()
            } else if store.list == nil {
                Section { HStack(spacing: 10) { ProgressView(); Text("Loading…").foregroundStyle(.secondary) } }.hubRows()
            }
            if let list = store.list {
                if list.topics.isEmpty {
                    Section { Text(store.archived ? "No archived topics." : "No orders yet. Say one from a client, or type it below.").foregroundStyle(.secondary) }.hubRows()
                } else if store.shownTopics.isEmpty {
                    Section { Text("No topic matches.").foregroundStyle(.secondary) }.hubRows()
                }
                groups
            }
            Section {
                Picker(selection: $store.archived) {
                    Text("Open (topics)").tag(false)
                    Text("Archived").tag(true)
                } label: { EmptyView() }
                .pickerStyle(.segmented)
                .listRowBackground(Color.clear)
                .listRowInsets(EdgeInsets())
            } footer: {
                if let n = store.list?.sorting, n > 0 { Text("\(n) being sorted") }
            }
        }
        .searchable(text: $store.query, prompt: Text("Search topics"))
        .refreshable { await store.refresh() }
    }

    @ViewBuilder private var groups: some View {
        ForEach(OrdersRules.groups(store.shownTopics), id: \.group) { g in
            switch g.group {
            case .needs:
                Section { rows(g.topics) } header: { OrdersGroupHead(title: Text("Needs you (group)"), count: g.topics.count) }
            case .working:
                Section { rows(g.topics) } header: { OrdersGroupHead(title: Text("Working (topics)"), count: g.topics.count) }
            case .ended:
                let split = OrdersRules.endedSplit(g.topics)
                if !split.today.isEmpty {
                    Section { rows(split.today) } header: { OrdersGroupHead(title: Text("Today"), count: split.today.count) }
                }
                if !split.earlier.isEmpty {
                    let fold = split.earlier.count > OrdersRules.earlierFold && !store.showEarlier && store.query.isEmpty
                    Section {
                        rows(fold ? Array(split.earlier.prefix(OrdersRules.earlierFold)) : split.earlier)
                        if split.earlier.count > OrdersRules.earlierFold && store.query.isEmpty {
                            Button(fold ? "Show \(split.earlier.count - OrdersRules.earlierFold) more" : "Show fewer") { store.showEarlier.toggle() }
                                .font(.footnote)
                        }
                    } header: { OrdersGroupHead(title: Text("Earlier"), count: split.earlier.count) }
                }
            }
        }
        .hubRows()
    }

    @ViewBuilder private func rows(_ topics: [TopicView]) -> some View {
        ForEach(topics) { t in
            Button { store.open(.topic(t.id)) } label: { OrdersTopicRow(topic: t, unread: store.isUnread(t), members: store.members) }
                .buttonStyle(.plain)
            ForEach(OrdersRules.runningDelegations(t)) { d in
                Button { store.open(.delegation(topic: t.id, delegation: d.id)) } label: {
                    HStack(spacing: 8) {
                        OrdersGlyph(kind: OrdersRules.glyph(d.state), still: true).font(.caption)
                        Text(verbatim: OrdersRules.delegateLabel(Lang.current, store.members, d)).font(.subheadline)
                        if !d.to.machine.isEmpty { Text(verbatim: d.to.machine).font(.caption2).foregroundStyle(.secondary) }
                        Spacer(minLength: 4)
                        OrdersStateLabel(state: d.state).font(.caption2).foregroundStyle(.secondary)
                    }
                    .padding(.leading, 26)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            }
        }
    }
}

struct OrdersGroupHead: View {
    let title: Text
    let count: Int

    var body: some View {
        HStack(spacing: 6) {
            title
            Text(verbatim: "\(count)").foregroundStyle(.tertiary)
        }
    }
}

/// One topic in the list: its glyph, its title (bold when unread, with a dot), its time, and what
/// it asks, who works on it or how it ended; its lead when that is not the Director.
struct OrdersTopicRow: View {
    let topic: TopicView
    let unread: Bool
    let members: [OrdersMember]

    var body: some View {
        let lang = Lang.current
        let line = OrdersRules.topicLine(topic, lang: lang, members: members)
        let lead = OrdersRules.lead(of: topic)
        HStack(alignment: .top, spacing: 10) {
            OrdersGlyph(kind: OrdersRules.glyph(topic.state), still: true).padding(.top, 2)
            VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 6) {
                    Text(verbatim: topic.title).font(.body.weight(unread ? .semibold : .regular)).foregroundStyle(Theme.text).lineLimit(1)
                    if unread {
                        Circle().fill(Theme.link).frame(width: 7, height: 7).accessibilityLabel(Text("unread"))
                    }
                    Spacer(minLength: 4)
                    Text(verbatim: OrdersRules.shortAgo(topic.lastActiveAt, lang: lang)).font(.caption).foregroundStyle(.secondary)
                }
                HStack(spacing: 6) {
                    if lead.agent != OrdersRules.directorAgent {
                        OrdersAvatar(name: lead.name(lang), size: 16)
                        Text(verbatim: lead.name(lang)).font(.caption.weight(.medium)).foregroundStyle(.secondary)
                    }
                    Group {
                        if line.text.isEmpty { Text(topic.state == .failed ? "Failed" : "Done") } else { Text(verbatim: line.text) }
                    }
                    .font(.caption).foregroundStyle(line.kind == .asking ? Theme.warning : .secondary).lineLimit(2)
                    if let n = topic.orders, n > 1 { Text(verbatim: "×\(n)").font(.caption2).foregroundStyle(.tertiary) }
                }
            }
        }
        .padding(.vertical, 2)
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
    }
}

// MARK: Shared pieces

/// The page's one status glyph set: working, needs you, done, failed, idle.
struct OrdersGlyph: View {
    let kind: OrdersRules.Glyph
    /// A list row's glyph does not spin.
    var still = false

    var body: some View {
        switch kind {
        case .working:
            if still {
                Image(systemName: "circle.dotted").foregroundStyle(Theme.link)
            } else {
                ProgressView().controlSize(.mini)
            }
        case .needs: Image(systemName: "questionmark.circle.fill").foregroundStyle(Theme.warning)
        case .done: Image(systemName: "checkmark.circle.fill").foregroundStyle(Theme.success)
        case .failed: Image(systemName: "xmark.circle.fill").foregroundStyle(Theme.danger)
        case .idle: Image(systemName: "circle.fill").foregroundStyle(.tertiary).imageScale(.small)
        }
    }
}

/// A delegation's state in words.
struct OrdersStateLabel: View {
    let state: DelegationView.State

    var body: some View {
        switch state {
        case .running: Text("Working (delegation)")
        case .waiting: Text("Waiting for you")
        case .done: Text("Done")
        case .error: Text("Failed")
        case .stopped: Text("Stopped")
        case .timeout: Text("Timed out")
        case .interrupted: Text("Interrupted")
        }
    }
}

/// A topic's state in words.
struct OrdersTopicStateLabel: View {
    let state: TopicState

    var body: some View {
        switch state {
        case .working: Text("Working (topics)")
        case .needsYou: Text("Needs you")
        case .done: Text("Done")
        case .failed: Text("Failed")
        }
    }
}

/// A member's monogram on a disc of a colour of its own.
struct OrdersAvatar: View {
    let name: String
    var size: CGFloat = 24

    private static let colors: [Color] = [Theme.link, Color(hex: 0x0EA5E9), Color(hex: 0x10B981), Color(hex: 0xF59E0B), Color(hex: 0xEC4899), Color(hex: 0x8B5CF6)]

    var body: some View {
        let hue = name.unicodeScalars.reduce(0) { ($0 &* 31 &+ Int($1.value)) & 0xFFFF } % Self.colors.count
        Text(verbatim: OrdersRules.monogram(name))
            .font(.system(size: size * 0.5, weight: .semibold))
            .foregroundStyle(.white)
            .frame(width: size, height: size)
            .background(Self.colors[hue], in: Circle())
            .accessibilityHidden(true)
    }
}

/// The person's words, at the right; `from` names someone the words were given for (a brief), `note`
/// says how they fared (waiting, added while it worked).
struct OrdersPersonBubble: View {
    let text: String
    var from: String? = nil
    var note: String? = nil
    var faded = false

    var body: some View {
        HStack {
            Spacer(minLength: 40)
            VStack(alignment: .trailing, spacing: 4) {
                if let from { Text(verbatim: from).font(.caption2.weight(.semibold)).foregroundStyle(.secondary) }
                ChatBubble.rendered(text).foregroundStyle(Theme.text).textSelection(.enabled)
                if let note { Text(verbatim: note).font(.caption2).foregroundStyle(.secondary) }
            }
            .padding(.horizontal, 12).padding(.vertical, 8)
            .background(Theme.link.opacity(0.14), in: RoundedRectangle(cornerRadius: Theme.radiusSmall, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: Theme.radiusSmall, style: .continuous).strokeBorder(Theme.link.opacity(faded ? 0.4 : 0.2), style: StrokeStyle(lineWidth: 1, dash: faded ? [4, 3] : [])))
            .opacity(faded ? 0.75 : 1)
        }
    }
}

/// One line of a running turn followed from a card (the board, the rail): its latest step. The
/// following ends with the card.
struct OrdersLiveLine: View {
    @StateObject private var run: RunFollower
    let base: String
    let runID: String
    var onEnd: () -> Void = {}

    init(api: SpaceAPI, base: String, runID: String, onEnd: @escaping () -> Void = {}) {
        _run = StateObject(wrappedValue: RunFollower(api: api))
        self.base = base
        self.runID = runID
        self.onEnd = onEnd
    }

    var body: some View {
        let line = OrdersRules.stepLine(run.steps)
        Group {
            if !line.isEmpty { Text(verbatim: line).font(.caption.monospaced()).foregroundStyle(.secondary).lineLimit(1) }
        }
        .task(id: runID) { await run.follow(base: base, runID: runID, onEnd: onEnd) }
    }
}

/// What the box's `/` commands do; the keys of the web desk do not apply on a phone.
struct OrdersHelpSheet: View {
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            List {
                Section {
                    ForEach(OrdersRules.Command.allCases, id: \.self) { c in
                        HStack(alignment: .firstTextBaseline) {
                            Text(verbatim: "/" + c.rawValue).font(.body.monospaced()).frame(width: 96, alignment: .leading)
                            OrdersCommandText(command: c).foregroundStyle(.secondary)
                        }
                    }
                } footer: {
                    Text("Type / at the start of the box for commands, @ to choose who gets a new order.")
                }
            }
            .navigationTitle(Text("Commands"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } } }
        }
        .presentationDetents([.medium, .large])
    }
}

struct OrdersCommandText: View {
    let command: OrdersRules.Command

    var body: some View {
        switch command {
        case .new: Text("New order")
        case .plan: Text("Plan mode on or off")
        case .model: Text("Choose the model")
        case .effort: Text("Choose the effort")
        case .to: Text("Choose who gets it")
        case .stop: Text("Stop the running turn")
        case .queue: Text("Send as queued for the next turn")
        case .schedule: Text("Schedule it")
        case .rename: Text("Rename this topic")
        case .archive: Text("Archive this topic")
        case .board: Text("Open the board")
        case .settings: Text("Open settings")
        case .help: Text("Commands")
        }
    }
}
