import SwiftUI

/// A topic's conversation (src/web/orders/OrdersConversation.tsx `TopicCentre`): what it asks, the imported
/// room, the lead's conversation with the orders added while a turn ran, the running turn followed
/// (steps, approvals and questions answered here, Stop), and the orders not handed to the lead yet;
/// never blank. The box is at the bottom, the rail is a sheet from the head.
struct OrdersTopicView: View {
    @ObservedObject var store: OrdersStore
    @ObservedObject var run: RunFollower
    let id: Int
    @Environment(\.scenePhase) private var phase

    init(store: OrdersStore, id: Int) {
        self.store = store
        run = store.leadRun
        self.id = id
    }

    var body: some View {
        if let t = store.topic(id) {
            conversation(t)
        } else {
            VStack(spacing: 10) {
                if store.list == nil { ProgressView() } else { Text("This topic is not in the list any more.").foregroundStyle(.secondary) }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
    }

    private func conversation(_ t: TopicView) -> some View {
        let lang = Lang.current
        let lead = OrdersRules.lead(of: t)
        let leadName = lead.name(lang).isEmpty ? lead.agent : lead.name(lang)
        let data = store.topicData?.id == t.id ? store.topicData : nil
        let live = run.live && run.runID == t.runId
        let messages = data?.messages
        let history = live ? OrdersRules.historyBeforeRun(messages ?? [], message: run.message) : messages ?? []
        let orders = data?.orders ?? []
        let steered = OrdersRules.steeredOrders(history, orders, live: live ? (t.runId, run.message) : nil)
        let waiting = orders.filter { $0.waiting && $0.queued != true }
        let fallback = messages != nil && history.isEmpty && !live && data?.imported == nil && orders.contains { !$0.waiting }
        let waits = live && run.steps.contains { $0.kind == .approval && $0.state == .waiting }
        let known = store.delegations(of: t)
        let open: (Int) -> Void = { d in store.open(.delegation(topic: t.id, delegation: d)) }
        return ScrollView {
            LazyVStack(alignment: .leading, spacing: 12) {
                if let error = data?.error ?? run.error {
                    Text("Unavailable: \(error)").font(.footnote).foregroundStyle(Theme.danger)
                }
                if let asking = t.asking, !asking.isEmpty, !waits {
                    OrdersAsking(lines: asking)
                }
                if data == nil || (messages == nil && data?.orders == nil) { ProgressView().frame(maxWidth: .infinity) }
                if let imported = data?.imported { OrdersImported(transcript: imported) }
                ForEach(Array(history.enumerated()), id: \.offset) { i, m in
                    OrdersHistoryMessage(message: m, known: known, open: open)
                    ForEach(steered.after[i] ?? []) { o in OrdersPersonBubble(text: o.text, note: String(localized: "added while it worked")) }
                }
                if fallback {
                    ForEach(orders.filter { !$0.waiting }) { o in OrdersPersonBubble(text: o.text) }
                    if !t.summary.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { ChatMarkdownText(text: OrdersRules.stripStatus(t.summary)) }
                    Text("The full conversation is not available on this machine; these are the orders and the last reply.").font(.footnote).foregroundStyle(.secondary)
                }
                if live {
                    if let message = run.message { OrdersUserLine(text: message) }
                    ForEach(steered.live) { o in OrdersPersonBubble(text: o.text, note: String(localized: "added while it worked")) }
                    VStack(alignment: .leading, spacing: 10) {
                        ChatStepList(steps: run.steps, asks: run.asks, answer: { rid, allow, answers in await run.answer(rid, allow: allow, answers: answers) },
                                     words: OrdersRules.liveWords, delegations: known, openDelegation: open)
                        OrdersLiveFoot(name: leadName, waits: waits, step: waits ? "" : OrdersRules.stepLine(run.steps), stopping: store.stopping) {
                            Task { await store.stopLead(t) }
                        }
                    }
                } else if t.state == .working {
                    HStack(spacing: 8) {
                        OrdersGlyph(kind: .working)
                        Text("\(leadName) is working").font(.footnote).foregroundStyle(.secondary)
                    }
                }
                ForEach(waiting) { o in OrdersPersonBubble(text: o.text, note: String(localized: "waiting for \(leadName)"), faded: true) }
                Color.clear.frame(height: 1)
            }
            .padding(.horizontal, 14).padding(.vertical, 12)
        }
        .defaultScrollAnchor(.bottom)
        .scrollDismissesKeyboard(.interactively)
        .safeAreaInset(edge: .bottom) { OrdersComposer(store: store, run: run, topic: t) }
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .principal) { OrdersTopicHead(topic: t, run: live ? run : nil) }
            ToolbarItem(placement: .primaryAction) {
                Button { store.showRail = true } label: { Image(systemName: "sidebar.right") }
                    .accessibilityLabel(Text("Details"))
            }
        }
        .sheet(isPresented: $store.showRail) { OrdersRailSheet(store: store, topicID: t.id) }
        .task(id: "\(t.id)|\(t.lastActiveAt)|\(t.state.rawValue)|\(t.sessionId ?? "")|\(t.queued ?? 0)") { await store.loadTopic(t) }
        .task(id: "\(t.id)|\(t.runId ?? "")|\(OrdersStore.watching(t))|\(phase == .active)") {
            guard phase == .active else { return }
            await store.followLead(t)
        }
        .task(id: t.lastActiveAt) { store.markSeen(t) }
    }
}

/// The head of a topic: its title, its state, its lead, plan mode, the running turn's time.
struct OrdersTopicHead: View {
    let topic: TopicView
    let run: RunFollower?

    var body: some View {
        let lead = OrdersRules.lead(of: topic)
        VStack(spacing: 1) {
            Text(verbatim: topic.title).font(.subheadline.weight(.semibold)).lineLimit(1)
            HStack(spacing: 5) {
                if topic.state != .working { OrdersGlyph(kind: OrdersRules.glyph(topic.state)).imageScale(.small) }
                OrdersTopicStateLabel(state: topic.state)
                Text(verbatim: "·")
                Text(verbatim: lead.name(Lang.current))
                if lead.permission == .full { Text("Full").foregroundStyle(Theme.danger) }
                if topic.mode == "plan" { Text(verbatim: "·"); Text("Plan") }
                if let started = run?.startedAt {
                    Text(verbatim: "·")
                    TimelineView(.periodic(from: .now, by: 1)) { ctx in
                        Text(verbatim: OrdersRules.elapsed(since: started, now: ctx.date)).monospacedDigit()
                    }
                }
            }
            .font(.caption2).foregroundStyle(.secondary).lineLimit(1)
        }
        .accessibilityElement(children: .combine)
    }
}

/// What a topic or a delegation asks the person, above its conversation.
struct OrdersAsking: View {
    let lines: [String]

    var body: some View {
        HStack(alignment: .top, spacing: 8) {
            OrdersGlyph(kind: .needs)
            VStack(alignment: .leading, spacing: 4) {
                ForEach(Array(lines.enumerated()), id: \.offset) { _, a in ChatMarkdownText(text: a) }
            }
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .chatWork(tint: Theme.warning, fill: 0.10, edge: 0.40)
    }
}

/// The running turn's foot: who works or waits, its latest step, Stop.
struct OrdersLiveFoot: View {
    let name: String
    let waits: Bool
    let step: String
    let stopping: Bool
    let stop: () -> Void

    var body: some View {
        HStack(spacing: 8) {
            OrdersGlyph(kind: waits ? .needs : .working)
            VStack(alignment: .leading, spacing: 1) {
                Text(waits ? "\(name) waits for your answer above" : "\(name) is working").font(.footnote).foregroundStyle(.secondary)
                if !step.isEmpty { Text(verbatim: step).font(.caption.monospaced()).foregroundStyle(.tertiary).lineLimit(1) }
            }
            Spacer(minLength: 6)
            Button(action: stop) {
                Label { Text(stopping ? "Stopping" : "Stop") } icon: { Image(systemName: "stop.fill") }.font(.caption)
            }
            .buttonStyle(.bordered).buttonBorderShape(.capsule).controlSize(.small)
            .disabled(stopping)
        }
    }
}

/// A person's message of a conversation: the stop mark, a delivered result, or the words.
struct OrdersUserLine: View {
    let text: String
    var briefFrom: String? = nil

    var body: some View {
        if OrdersRules.isInterruptMark(text) {
            Text("Stopped here.").font(.footnote).foregroundStyle(.secondary)
        } else if let h = OrdersRules.resultHeader(text) {
            OrdersResult(id: h.id, who: h.role, text: OrdersRules.resultBody(text))
        } else if let briefFrom, let b = OrdersRules.parseBrief(text) {
            OrdersPersonBubble(text: b.text, from: String(localized: "Brief from \(briefFrom)"))
        } else {
            OrdersPersonBubble(text: OrdersRules.personWords(text))
        }
    }
}

/// A delegation's result delivered into the lead's conversation.
struct OrdersResult: View {
    let id: Int
    let who: String
    let text: String

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 6) {
                ChatWorkIcon(symbol: "arrow.turn.down.left", tint: Theme.success)
                Text("Result of delegation #\(id) · \(who)").font(.footnote.weight(.semibold))
            }
            ChatMarkdownText(text: text)
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .chatWork(tint: nil, fill: 0, edge: 0)
    }
}

/// A restored message: the person's words, a delivered result, or the lead's steps.
struct OrdersHistoryMessage: View {
    let message: ChatStored
    let known: [DelegationView]
    let open: ((Int) -> Void)?
    var briefFrom: String? = nil

    var body: some View {
        if message.role == "user" {
            OrdersUserLine(text: message.text ?? "", briefFrom: briefFrom)
        } else if message.steps?.isEmpty == false {
            VStack(alignment: .leading, spacing: 10) {
                ChatStepList(steps: ChatRows.steps(of: message), asks: [:], historic: true, answer: nil,
                             words: OrdersRules.stripStatus, delegations: known, openDelegation: open)
            }
        } else {
            let text = OrdersRules.stripStatus(message.text ?? "")
            if !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { ChatMarkdownText(text: text) }
        }
    }
}

/// An imported room's conversation (hive): read-only, folded.
struct OrdersImported: View {
    let transcript: ImportedTranscript

    var body: some View {
        DisclosureGroup {
            VStack(alignment: .leading, spacing: 8) {
                Text(transcript.given ? "The conversation there, read-only. The first new turn here was given it, trimmed."
                     : "The conversation there, read-only. Its session is not continued: the first new order here starts a new one, which is given this conversation trimmed.")
                    .font(.caption).foregroundStyle(.secondary)
                ForEach(Array(transcript.lines.enumerated()), id: \.offset) { _, l in
                    VStack(alignment: .leading, spacing: 2) {
                        Text(verbatim: (l.who == "person" ? String(localized: "You") : l.who) + " · " + OrdersRules.shortAgo(l.at, lang: Lang.current))
                            .font(.caption2).foregroundStyle(.secondary)
                        Text(verbatim: l.text).font(.footnote)
                    }
                }
            }
        } label: {
            Text("Imported from \(transcript.source): \(transcript.lines.count) messages").font(.footnote)
        }
        .padding(12)
        .chatWork(tint: nil, fill: 0, edge: 0)
    }
}

/// A delegation as the delegate's conversation (src/web/orders/OrdersConversation.tsx): what the
/// delegate read and answered, the messages added for it and how they fared, its live turn with
/// Stop while it works, the stop and the held result after. The Orders page and the chat's
/// delegation page draw it alike.
struct DelegationConversation: View {
    let d: DelegationView
    let name: String
    let delegator: String
    /// The delegate's transcript; nil while it is read.
    let messages: [ChatStored]?
    let unread: Bool
    @ObservedObject var run: RunFollower
    let error: String?
    let stopping: Bool
    let stop: () -> Void

    var body: some View {
        let lang = Lang.current
        let live = run.live && run.runID == d.to.runId
        let history = live ? OrdersRules.historyBeforeRun(messages ?? [], message: run.message) : messages ?? []
        let all = d.notes.filter { $0.kind == "say" }
        let steers = live ? run.steps.filter { $0.kind == .steer }.map(\.text) : []
        let says = OrdersRules.missingSays(all, history.filter { $0.role == "user" }.map { $0.text ?? "" } + steers + (live ? [run.message ?? ""] : []))
        let fallback = messages != nil && history.isEmpty && !live
        let sayAt = live ? -1 : history.last?.role == "ai" ? history.count - 1 : history.count
        let waits = live && run.steps.contains { $0.kind == .approval && $0.state == .waiting }
        let brief = d.notes.first { $0.kind == "brief" }
        let stopNote = d.notes.first { $0.kind == "stop" }
        let result = d.notes.last { $0.kind == "result" }
        let added = ForEach(says, id: \.seq) { n in
            OrdersPersonBubble(text: n.text, note: String(localized: "added by \(delegator) · ") + OrdersDelegationView.fate(n))
        }
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 12) {
                if let error = error ?? run.error { Text(verbatim: error).font(.footnote).foregroundStyle(Theme.danger) }
                if !d.asking.isEmpty, !waits { OrdersAsking(lines: d.asking) }
                if !d.ended, let since = d.unreachableSince {
                    Text("\(d.to.machine) unreachable since \(OrdersRules.shortAgo(since, lang: lang)); this stays running and is settled when it answers again.")
                        .font(.footnote).foregroundStyle(.secondary)
                }
                if messages == nil { ProgressView().frame(maxWidth: .infinity) }
                ForEach(Array(history.enumerated()), id: \.offset) { i, m in
                    if i == sayAt { added }
                    OrdersHistoryMessage(message: m, known: [], open: nil, briefFrom: delegator)
                }
                if messages != nil, !fallback, sayAt == history.count { added }
                if fallback {
                    if let brief { OrdersPersonBubble(text: brief.text, from: String(localized: "Brief from \(delegator)")) }
                    added
                    if let result { ChatMarkdownText(text: result.text) }
                    if unread {
                        Text("The delegate's conversation cannot be read here; these are the brief and the result.").font(.footnote).foregroundStyle(.secondary)
                    }
                }
                if live {
                    if let message = run.message { OrdersUserLine(text: message, briefFrom: delegator) }
                    added
                    VStack(alignment: .leading, spacing: 10) {
                        ChatStepList(steps: run.steps, asks: run.asks, answer: { rid, allow, answers in await run.answer(rid, allow: allow, answers: answers) },
                                     steerBy: { text in all.contains { $0.text.trimmingCharacters(in: .whitespacesAndNewlines) == text.trimmingCharacters(in: .whitespacesAndNewlines) } ? delegator : nil })
                        OrdersLiveFoot(name: name, waits: waits, step: waits ? "" : OrdersRules.stepLine(run.steps), stopping: stopping, stop: stop)
                    }
                } else if !d.ended {
                    OrdersLiveFoot(name: name, waits: d.state == .waiting, step: "", stopping: stopping, stop: stop)
                }
                if let stopNote {
                    let why = stopNote.reason == "person" ? String(localized: "Stopped by you") : stopNote.reason == "delegator" ? String(localized: "Stopped by the delegator") : String(localized: "Stopped")
                    Text(verbatim: stopNote.text.isEmpty ? why : why + " · " + stopNote.text).font(.footnote).foregroundStyle(.secondary)
                }
                if d.delivered == "held" {
                    Text("The result is held: too many results in a row without a word from you.").font(.footnote).foregroundStyle(.secondary)
                }
                Color.clear.frame(height: 1)
            }
            .padding(.horizontal, 14).padding(.vertical, 12)
        }
        .defaultScrollAnchor(.bottom)
        .scrollDismissesKeyboard(.interactively)
    }
}

/// One delegation drawn as the delegate's own conversation (src/web/orders/OrdersConversation.tsx
/// `DelegationCentre`): its session, the brief as the delegator's message, its running turn followed
/// (approvals and questions answered on the delegate's run, Stop stopping the delegation), what the
/// transcript lacks (messages added and how they fared, the stop, a held result, an unreachable
/// machine); while it runs, a line can be added to its run.
struct OrdersDelegationView: View {
    @ObservedObject var store: OrdersStore
    @ObservedObject var run: RunFollower
    let topicID: Int
    let id: Int
    @Environment(\.scenePhase) private var phase

    init(store: OrdersStore, topicID: Int, id: Int) {
        self.store = store
        run = store.delegateRun
        self.topicID = topicID
        self.id = id
    }

    var body: some View {
        if let t = store.topic(topicID), let d = store.delegations(of: t).first(where: { $0.id == id }) {
            conversation(t, d)
        } else {
            ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
        }
    }

    private func conversation(_ t: TopicView, _ d: DelegationView) -> some View {
        let lang = Lang.current
        let name = OrdersRules.delegateLabel(lang, store.members, d)
        let lead = OrdersRules.lead(of: t)
        let delegator = d.from.agent == lead.agent ? lead.name(lang)
            : d.from.agent == OrdersRules.directorAgent ? String(localized: "Director") : d.from.agent
        let data = store.delegateData?.id == d.id ? store.delegateData : nil
        return DelegationConversation(d: d, name: name, delegator: delegator, messages: data?.messages, unread: data?.unread == true,
                                      run: run, error: store.delegationError, stopping: store.stoppingDelegation == d.id) {
            Task { await store.stopDelegation(d.id) }
        }
        .safeAreaInset(edge: .bottom) { foot(t, d) }
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .principal) {
                VStack(spacing: 1) {
                    HStack(spacing: 6) {
                        OrdersAvatar(name: name, size: 18)
                        Text(verbatim: name).font(.subheadline.weight(.semibold))
                        Text(verbatim: "#\(d.id)").font(.caption2.monospaced()).foregroundStyle(.secondary)
                    }
                    HStack(spacing: 4) {
                        OrdersStateLabel(state: d.state)
                        Text(verbatim: "· " + t.title)
                        if !d.to.machine.isEmpty { Text(verbatim: "· " + d.to.machine) }
                    }
                    .font(.caption2).foregroundStyle(.secondary).lineLimit(1)
                }
                .accessibilityElement(children: .combine)
            }
        }
        .task(id: "\(d.id)|\(d.state.rawValue)|\(d.to.runId ?? "")|\(d.to.session ?? "")") { await store.loadDelegate(d) }
        .task(id: "\(d.id)|\(d.to.runId ?? "")|\(d.ended)|\(phase == .active)") {
            guard phase == .active else { return }
            await store.followDelegate(d)
        }
    }

    /// How an added message fared: read when, taken, or why not.
    static func fate(_ n: DelegationNote) -> String {
        if let read = n.readAt { return String(localized: "read \(OrdersRules.shortAgo(read, lang: Lang.current))") }
        if n.taken == true { return String(localized: "taken, not read yet") }
        switch n.reason {
        case "ended": return String(localized: "not taken: the delegate's turn had ended")
        case "unsupported": return String(localized: "not taken: this runtime cannot take a message while it works")
        case "unreachable": return String(localized: "not taken: the delegate's machine did not answer")
        default: return String(localized: "not taken")
        }
    }

    @ViewBuilder private func foot(_ t: TopicView, _ d: DelegationView) -> some View {
        if d.ended {
            HStack {
                Text("This delegation has ended; further work goes through the Director.").font(.footnote).foregroundStyle(.secondary)
                Spacer(minLength: 8)
                Button("Back to topic") { store.path = [.topic(t.id)] }.buttonStyle(.bordered).controlSize(.small)
            }
            .padding(.horizontal, 14).padding(.vertical, 10)
            .background(.bar)
        } else if d.to.runId != nil {
            VStack(alignment: .leading, spacing: 4) {
                HStack(spacing: 8) {
                    TextField(text: $store.say, prompt: Text("Add a line for it…")) { Text("Add a line for it…") }
                        .padding(.horizontal, 12).padding(.vertical, 8)
                        .background(Theme.glass, in: RoundedRectangle(cornerRadius: Theme.radiusSmall, style: .continuous))
                        .overlay(RoundedRectangle(cornerRadius: Theme.radiusSmall, style: .continuous).strokeBorder(Theme.glassBorder))
                        .onSubmit { Task { await store.sendSay(d) } }
                    ChatSendButton(enabled: !store.say.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && !store.saying) {
                        Task { await store.sendSay(d) }
                    }
                }
                if let error = store.sayError { Text(verbatim: error).font(.caption).foregroundStyle(Theme.danger) }
            }
            .padding(.horizontal, 14).padding(.vertical, 10)
            .background(.bar)
        }
    }
}

/// New order: the headline, a sentence, the box, the team as quick To chips and example orders.
struct OrdersNewView: View {
    @ObservedObject var store: OrdersStore

    private static let examples: [LocalizedStringResource] = [
        "Research the three best note-taking apps for a small team and compare their prices",
        "Turn the meeting notes in Downloads into a one-page summary with action items",
        "Add a dark mode switch to my to-do app",
        "Every weekday at 9am, sum up yesterday's to-dos and what is due today",
    ]
    private static let symbols = ["globe", "doc.text", "chevron.left.forwardslash.chevron.right", "calendar"]

    var body: some View {
        let quick = store.members.filter { $0.enabled && OrdersRules.machine(of: $0.agent).isEmpty }
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                Text("What should get done?").font(.title2.weight(.bold))
                Text(store.archived && store.topics.isEmpty ? "No archived topics." : "Say it in a sentence. The Director sorts it and hands it on, or give it straight to a member of your team.")
                    .font(.subheadline).foregroundStyle(.secondary)
                if quick.count > 1 {
                    Text("Give it to").font(.caption.weight(.semibold)).foregroundStyle(.secondary)
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 8) {
                            ForEach(quick) { m in
                                let on = m.role == (store.newMember?.role ?? "director")
                                Button { store.newTo = m.role } label: {
                                    HStack(spacing: 6) {
                                        OrdersAvatar(name: m.name(Lang.current), size: 20)
                                        Text(verbatim: m.name(Lang.current)).font(.subheadline)
                                    }
                                    .padding(.horizontal, 10).padding(.vertical, 6)
                                    .background(on ? Theme.accent.opacity(0.16) : Theme.glass, in: Capsule())
                                    .overlay(Capsule().strokeBorder(on ? Theme.accent.opacity(0.5) : Theme.glassBorder))
                                }
                                .buttonStyle(.plain)
                                .accessibilityAddTraits(on ? .isSelected : [])
                            }
                        }
                    }
                }
                Text("Examples").font(.caption.weight(.semibold)).foregroundStyle(.secondary).padding(.top, 6)
                ForEach(Array(Self.examples.enumerated()), id: \.offset) { i, example in
                    Button {
                        let text = String(localized: example)
                        if i == Self.examples.count - 1 {
                            store.scheduleWords = text
                            store.proposal = nil
                            store.page = .scheduled
                            store.path = []
                        } else {
                            store.setText(text, nil)
                        }
                    } label: {
                        Label { Text(example).multilineTextAlignment(.leading) } icon: { Image(systemName: Self.symbols[i]) }
                            .font(.subheadline)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(12)
                            .background(Theme.glass, in: RoundedRectangle(cornerRadius: Theme.radiusSmall, style: .continuous))
                            .overlay(RoundedRectangle(cornerRadius: Theme.radiusSmall, style: .continuous).strokeBorder(Theme.glassBorder))
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(16)
        }
        .scrollDismissesKeyboard(.interactively)
        .safeAreaInset(edge: .bottom) { OrdersComposer(store: store, run: store.leadRun, topic: nil) }
        .navigationTitle(Text("New order"))
        .navigationBarTitleDisplayMode(.inline)
    }
}
