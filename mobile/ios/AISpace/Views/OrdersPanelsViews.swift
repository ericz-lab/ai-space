import SwiftUI

// MARK: The rail

/// A topic's rail as a sheet from its head (src/web/orders/OrdersRail.tsx): Agents, its delegations (each
/// opens the delegate's conversation; a running one shows its latest step); Orders, how each came
/// and Move to a new topic, Send again, Delete; Topic, its lead, model, mode, effort and permission,
/// and Rename, Archive.
struct OrdersRailSheet: View {
    @ObservedObject var store: OrdersStore
    let topicID: Int
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            Group {
                if let t = store.topic(topicID) { content(t) } else { ProgressView() }
            }
            .navigationTitle(Text("Details"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } } }
        }
        .presentationDetents([.medium, .large])
    }

    private func content(_ t: TopicView) -> some View {
        let lang = Lang.current
        let lead = OrdersRules.lead(of: t)
        let delegations = OrdersRules.orderDelegations(store.delegations(of: t))
        let orders = store.topicData?.id == t.id ? store.topicData?.orders : nil
        return List {
            if let error = store.actError {
                Section { Text(verbatim: error).font(.footnote).foregroundStyle(Theme.danger) }
            }
            if !delegations.isEmpty {
                Section {
                    ForEach(delegations) { d in
                        Button {
                            dismiss()
                            store.open(.delegation(topic: t.id, delegation: d.id))
                        } label: { OrdersDelegationCard(store: store, delegation: d) }
                        .buttonStyle(.plain)
                    }
                } header: { OrdersGroupHead(title: Text("Agents (delegates)"), count: delegations.count) }
            }
            Section {
                if orders == nil { ProgressView() }
                ForEach(orders ?? []) { o in
                    VStack(alignment: .leading, spacing: 6) {
                        HStack(spacing: 6) {
                            Text(verbatim: o.label).font(.caption.weight(.semibold))
                            Text(verbatim: OrdersRules.shortAgo(o.createdAt, lang: lang))
                            if let via = o.via, let words = Self.via(via) { Text(verbatim: words) }
                            if o.queued == true { Text("queued").foregroundStyle(Theme.link) } else if o.waiting { Text("waiting").foregroundStyle(Theme.warning) }
                            if o.routedBy == "import" { Text("imported") }
                        }
                        .font(.caption2).foregroundStyle(.secondary)
                        Text(verbatim: o.text).font(.footnote).lineLimit(6)
                        if o.image != nil { Label("Screenshot sent with the order", systemImage: "photo").font(.caption2).foregroundStyle(.secondary) }
                        HStack(spacing: 8) {
                            if o.waiting && t.state == .failed {
                                Button("Send again") { Task { await store.act(t, "POST", "/api/orders/\(o.id)/resend") } }
                            }
                            Button("Move to a new topic") { Task { await store.move(o, in: t) } }
                            Spacer()
                            Menu {
                                Button("Delete", role: .destructive) { Task { await store.act(t, "DELETE", "/api/orders/\(o.id)") } }
                            } label: {
                                Text("Delete").foregroundStyle(Theme.danger)
                            }
                        }
                        .font(.caption).buttonStyle(.borderless)
                    }
                    .padding(.vertical, 2)
                }
            } header: { OrdersGroupHead(title: Text("Orders (records)"), count: orders?.count ?? 0) }
            Section {
                LabeledContent { HStack(spacing: 6) { OrdersAvatar(name: lead.name(lang), size: 18); Text(verbatim: lead.name(lang)) } } label: { Text("Lead") }
                LabeledContent {
                    Text(verbatim: (t.model.map { m in store.team?.options.first { $0.value == m }?.model ?? m } ?? String(localized: "Default")) + (t.runtime.map { " · " + $0 } ?? ""))
                } label: { Text("Model") }
                LabeledContent { Text(t.mode == "plan" ? "Plan" : "Default") } label: { Text("Mode") }
                LabeledContent { Text(verbatim: Self.effort(t.effort)) } label: { Text("Effort") }
                LabeledContent { Text(verbatim: Self.permission(lead.permission)) } label: { Text("Permission") }
                if lead.role.isEmpty {
                    Text("\(lead.agent) led this topic and has left the team; its turns run with Ask").font(.caption).foregroundStyle(.secondary)
                }
                if let renaming = store.renaming {
                    TextField(text: Binding(get: { renaming }, set: { store.renaming = $0 })) { Text("Rename") }
                        .textFieldStyle(.roundedBorder)
                        .submitLabel(.done)
                        .onSubmit { Task { await store.rename(t) } }
                    HStack {
                        Button("Cancel") { store.renaming = nil }
                        Spacer()
                        Button("Save") { Task { await store.rename(t) } }.buttonStyle(.borderedProminent)
                    }
                    .buttonStyle(.borderless)
                } else {
                    Button("Rename") { store.renaming = t.title }
                }
                Button(t.archived ? "Unarchive" : "Archive") {
                    Task {
                        await store.setArchived(t, !t.archived)
                        if store.actError == nil { dismiss() }
                    }
                }
            } header: { Text("Topic") }
        }
    }

    static func via(_ v: String) -> String? {
        switch v {
        case "voice": return String(localized: "spoken")
        case "type": return String(localized: "typed")
        case "screenshot": return String(localized: "with a screenshot")
        case "share": return String(localized: "shared")
        case "pick": return String(localized: "picked on screen")
        case "paste": return String(localized: "pasted")
        case "schedule": return String(localized: "scheduled")
        default: return nil
        }
    }

    static func effort(_ e: String?) -> String {
        switch e {
        case "low"?: return String(localized: "Low")
        case "medium"?: return String(localized: "Medium")
        case "high"?: return String(localized: "High")
        case "xhigh"?: return String(localized: "Extra high")
        case "max"?: return String(localized: "Max")
        default: return String(localized: "Default")
        }
    }

    static func permission(_ p: OrdersPermission) -> String {
        switch p {
        case .ask: return String(localized: "Ask (permission)")
        case .edit: return String(localized: "Edit (permission)")
        case .full: return String(localized: "Full")
        }
    }
}

/// One delegation as a card: who, where, its state, what it asks, one line of its work or its result.
struct OrdersDelegationCard: View {
    @ObservedObject var store: OrdersStore
    let delegation: DelegationView

    var body: some View {
        let d = delegation
        let name = OrdersRules.delegateLabel(Lang.current, store.members, d)
        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 6) {
                OrdersAvatar(name: name, size: 20)
                Text(verbatim: name).font(.subheadline.weight(.semibold))
                if !d.to.machine.isEmpty { Text("on \(d.to.machine) (machine)").font(.caption2).foregroundStyle(.secondary) }
                Text(verbatim: "#\(d.id)").font(.caption2.monospaced()).foregroundStyle(.tertiary)
                Spacer(minLength: 4)
                OrdersGlyph(kind: OrdersRules.glyph(d.state), still: true).font(.caption)
                OrdersStateLabel(state: d.state).font(.caption2).foregroundStyle(.secondary)
            }
            if d.state == .waiting, !d.asking.isEmpty {
                Text(verbatim: d.asking.map(OrdersRules.plainWords).joined(separator: "\n")).font(.caption).foregroundStyle(Theme.warning).lineLimit(3)
            }
            if !d.ended, let since = d.unreachableSince {
                Text("\(d.to.machine) unreachable since \(OrdersRules.shortAgo(since, lang: Lang.current)); this stays running and is settled when it answers again.")
                    .font(.caption2).foregroundStyle(.secondary)
            }
            if d.ended {
                let line = OrdersRules.resultLine(d)
                if !line.isEmpty { Text(verbatim: line).font(.caption).foregroundStyle(.secondary).lineLimit(2) }
            } else if let run = d.to.runId {
                OrdersLiveLine(api: store.api, base: OrdersRules.agentPath(d.to.agent, machine: d.to.machine), runID: run)
            }
        }
        .padding(.vertical, 2)
        .contentShape(Rectangle())
    }
}

// MARK: The board

/// The board (调度台, src/web/orders/OrdersBoard.tsx) in a phone layout: the team as a strip (each member
/// idle, working on n things or waiting for the person; a local one opens New order to it), the
/// counts, then Needs you, Working and Done (24 h) one under another, each card a topic's lead turn
/// or a delegation; a working card follows its run (at most 8 at once) and has Stop.
struct OrdersBoardView<Views: View>: View {
    @ObservedObject var store: OrdersStore
    let picker: Views

    var body: some View {
        let cards = OrdersRules.boardCards(store.topics)
        let live = OrdersRules.liveKeys(cards)
        let counts = (needs: cards[.needs]?.count ?? 0, working: cards[.working]?.count ?? 0, done: cards[.done]?.count ?? 0)
        List {
            Section { picker }
            Section {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 8) {
                        ForEach(store.members.filter(\.enabled)) { m in memberChip(m, cards) }
                    }
                    .padding(.vertical, 2)
                }
                .listRowBackground(Color.clear)
                .listRowInsets(EdgeInsets())
            } footer: {
                Text("\(counts.needs) waiting for you · \(counts.working) working · \(counts.done) done today")
            }
            if store.list == nil {
                Section { HubNotice(store: store) }.hubRows()
            } else if counts.needs + counts.working + counts.done == 0 {
                Section {
                    VStack(spacing: 10) {
                        Image(systemName: "square.grid.3x2").font(.largeTitle).foregroundStyle(.tertiary)
                        Text("No work in flight. Give an order and it shows up here.").foregroundStyle(.secondary).multilineTextAlignment(.center)
                        Button("New order") { store.newOrder(to: "director") }.buttonStyle(.borderedProminent)
                    }
                    .frame(maxWidth: .infinity).padding(.vertical, 12)
                }
                .hubRows()
            } else {
                column(.needs, cards, live)
                column(.working, cards, live)
                column(.done, cards, live)
            }
        }
        .refreshable { await store.refresh() }
    }

    private func memberChip(_ m: OrdersMember, _ cards: [OrdersRules.Column: [OrdersRules.Card]]) -> some View {
        let machine = OrdersRules.machine(of: m.agent)
        let name = m.name(Lang.current)
        let state = OrdersRules.memberState(m.agent, cards)
        let label: String
        let glyph: OrdersRules.Glyph
        switch state {
        case .needs: label = String(localized: "needs you"); glyph = .needs
        case .working(let n): label = String(localized: "working ×\(n)"); glyph = .working
        case .idle: label = String(localized: "Idle"); glyph = .idle
        }
        return Button { store.newOrder(to: m.role) } label: {
            HStack(spacing: 8) {
                OrdersAvatar(name: name, size: 28)
                VStack(alignment: .leading, spacing: 1) {
                    Text(verbatim: name).font(.footnote.weight(.semibold)).foregroundStyle(Theme.text)
                    Text(verbatim: machine.isEmpty ? label : "\(machine) · \(label)").font(.caption2).foregroundStyle(.secondary)
                }
                OrdersGlyph(kind: glyph, still: true).font(.caption)
            }
            .padding(.horizontal, 10).padding(.vertical, 7)
            .background(.regularMaterial, in: RoundedRectangle(cornerRadius: Theme.radiusSmall, style: .continuous))
        }
        .buttonStyle(.plain)
        .disabled(!machine.isEmpty)
        .accessibilityLabel(Text(verbatim: "\(name), \(label)"))
        .accessibilityHint(machine.isEmpty ? Text("New order to \(name)") : Text("on \(machine): give it via the Director"))
    }

    private func column(_ c: OrdersRules.Column, _ cards: [OrdersRules.Column: [OrdersRules.Card]], _ live: Set<String>) -> some View {
        let list = cards[c] ?? []
        return Section {
            if list.isEmpty {
                Group {
                    switch c {
                    case .needs: Text("Nothing waits for you.")
                    case .working: Text("Nobody is working.")
                    case .done: Text("Nothing finished in the last day.")
                    }
                }
                .font(.footnote).foregroundStyle(.secondary)
            }
            ForEach(list) { card in OrdersWorkCard(store: store, card: card, live: live.contains(card.key)) }
        } header: {
            HStack(spacing: 6) {
                OrdersGlyph(kind: c == .needs ? .needs : c == .working ? .working : .done, still: true)
                switch c {
                case .needs: Text("Needs you (board)")
                case .working: Text("Working (board)")
                case .done: Text("Done (24 h)")
                }
                Text(verbatim: "\(list.count)").foregroundStyle(.tertiary)
            }
        }
        .hubRows()
    }
}

/// One unit of work on the board: who, the topic, its state and time, one line of what it does,
/// asks or gave, Stop (asked twice) while it runs. A tap opens its topic or delegation.
struct OrdersWorkCard: View {
    @ObservedObject var store: OrdersStore
    let card: OrdersRules.Card
    let live: Bool

    var body: some View {
        let lang = Lang.current
        let t = card.topic
        let d = card.delegation
        let lead = OrdersRules.lead(of: t)
        let who = d.map { OrdersRules.delegateLabel(lang, store.members, $0) } ?? lead.name(lang)
        let runID = d?.to.runId ?? t.runId
        let base = d.map { OrdersRules.agentPath($0.to.agent, machine: $0.to.machine) } ?? OrdersRules.agentPath(lead.agent)
        let line: String = {
            switch card.column {
            case .needs: return OrdersRules.plainWords(d?.asking.first ?? t.asking?.first ?? OrdersRules.firstWords(t.summary))
            case .working: return ""
            case .done: return d.map(OrdersRules.resultLine) ?? OrdersRules.firstWords(OrdersRules.stripStatus(t.summary))
            }
        }()
        HStack(alignment: .top, spacing: 10) {
            Button {
                if let d { store.open(.delegation(topic: t.id, delegation: d.id)) } else { store.open(.topic(t.id)) }
            } label: {
                VStack(alignment: .leading, spacing: 3) {
                    HStack(spacing: 6) {
                        OrdersAvatar(name: who, size: 20)
                        Text(verbatim: who).font(.subheadline.weight(.semibold))
                        if let m = d?.to.machine, !m.isEmpty { Text(verbatim: m).font(.caption2).foregroundStyle(.secondary) }
                        Spacer(minLength: 4)
                        Text(verbatim: OrdersRules.shortAgo(card.at, lang: lang)).font(.caption2).foregroundStyle(.secondary)
                    }
                    Text(verbatim: t.title).font(.footnote).foregroundStyle(Theme.text).lineLimit(1)
                    HStack(spacing: 4) {
                        if let d {
                            OrdersGlyph(kind: OrdersRules.glyph(d.state), still: true)
                            OrdersStateLabel(state: d.state)
                        } else {
                            OrdersGlyph(kind: OrdersRules.glyph(t.state), still: true)
                            OrdersTopicStateLabel(state: t.state)
                        }
                    }
                    .font(.caption2).foregroundStyle(.secondary)
                    if !line.isEmpty {
                        Text(verbatim: line).font(.caption).foregroundStyle(card.column == .needs ? Theme.warning : .secondary).lineLimit(2)
                    } else if card.column == .working, live, let runID {
                        OrdersLiveLine(api: store.api, base: base, runID: runID) { Task { await store.refresh() } }
                    }
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            if card.column == .working, d != nil || runID != nil {
                Menu {
                    Button("Stop", role: .destructive) { Task { await store.stop(card: card) } }
                } label: {
                    Image(systemName: "stop.circle").font(.title3).foregroundStyle(Theme.danger)
                }
                .accessibilityLabel(Text("Stop"))
            }
        }
        .padding(.vertical, 2)
    }
}

// MARK: Scheduled orders

/// Scheduled orders (src/web/orders/OrdersSchedules.tsx, docs/time.md): the person's words read as a
/// schedule by the Space (a proposal to create or edit; a time it cannot read opens the form), the
/// form with the cadence presets in the phone's zone, and the list with each one's switch, cadence,
/// next and last run, Run now, Edit and Delete.
struct OrdersSchedulesView<Views: View>: View {
    @ObservedObject var store: OrdersStore
    let picker: Views

    private var zone: String { OrdersSchedules.deviceZone }

    var body: some View {
        let lang = Lang.current
        List {
            Section { picker }
            Section {
                HStack(spacing: 8) {
                    Image(systemName: "calendar").foregroundStyle(.secondary)
                    TextField(text: $store.scheduleWords, prompt: Text("Say it: every weekday at 9am, sum up yesterday's to-dos…"), axis: .vertical) {
                        Text("A scheduled order in your words")
                    }
                    .lineLimit(1...4)
                    .submitLabel(.go)
                    .onSubmit { Task { await store.propose(zone: zone) } }
                    Button { Task { await store.propose(zone: zone) } } label: {
                        if store.proposing { ProgressView() } else { Image(systemName: "arrow.up.circle.fill").font(.title2) }
                    }
                    .buttonStyle(.borderless)
                    .disabled(store.scheduleWords.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || store.proposing)
                    .accessibilityLabel(Text("Read the schedule"))
                }
                if let note = store.scheduleNote { Text(verbatim: note).font(.footnote).foregroundStyle(Theme.warning) }
                Button("Set it up by hand") {
                    store.draft = OrdersStore.ScheduleDraft(text: store.scheduleWords, zone: zone)
                    store.proposal = nil
                }
                .font(.footnote)
            } footer: {
                Text(store.proposing ? "Reading the time out of your words…" : "Times are read in \(zone).")
            }
            .hubRows()
            if let p = store.proposal, store.draft == nil { proposal(p, lang) }
            if store.draft != nil { OrdersScheduleForm(store: store) }
            if let error = store.scheduleError {
                Section { Text(verbatim: error).font(.footnote).foregroundStyle(Theme.danger) }.hubRows()
            }
            Section {
                if store.schedules == nil && store.scheduleError == nil { ProgressView() }
                if store.schedules?.isEmpty == true { Text("No scheduled orders yet. Say one above.").foregroundStyle(.secondary) }
                ForEach(store.schedules ?? []) { s in row(s, lang) }
            } header: {
                Text("Scheduled orders")
            } footer: {
                Text("Runs only while this Space's machine is on; a run missed while it was off happens once when it is back.")
            }
            .hubRows()
        }
        .refreshable { await store.loadSchedules() }
        .task { await store.loadSchedules() }
    }

    private func nameOf(_ role: String?) -> String {
        let r = role ?? "director"
        return store.members.first { $0.role == r }?.name(Lang.current) ?? (role ?? String(localized: "Director"))
    }

    private func proposal(_ p: ScheduleProposal, _ lang: String) -> some View {
        Section {
            VStack(alignment: .leading, spacing: 4) {
                Text(verbatim: p.title).font(.headline)
                Text(verbatim: p.text).font(.subheadline).foregroundStyle(.secondary)
            }
            LabeledContent { Text(verbatim: OrdersSchedules.words(p.schedule, lang: lang, zone: zone)) } label: { Text("When") }
            LabeledContent {
                Text(verbatim: OrdersSchedules.zonedDateTime(p.nextAt, lang: lang, zone: zone) + " · " + HubFormat.relative(ISO8601.parse(p.nextAt) ?? Date()))
            } label: { Text("First run") }
            Picker(selection: $store.proposalTo) {
                ForEach(store.members.filter { $0.enabled && OrdersRules.machine(of: $0.agent).isEmpty }) { m in Text(verbatim: m.name(lang)).tag(m.role) }
            } label: { Text("To") }
            Picker(selection: $store.proposalInto) {
                Text("opens a new topic").tag("new")
                Text("adds to one topic").tag("same")
            } label: { Text("Each run") }
            HStack {
                Button("Cancel") { store.proposal = nil }
                Spacer()
                Button("Edit") { store.editProposal(zone: zone) }
                Button("Create") { Task { await store.createProposal() } }.buttonStyle(.borderedProminent)
            }
            .buttonStyle(.borderless)
        } header: { Text("Proposed schedule") }
        .hubRows()
    }

    private func row(_ s: ScheduleView, _ lang: String) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(alignment: .firstTextBaseline) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(verbatim: s.title).font(.body.weight(.semibold)).foregroundStyle(s.enabled ? Theme.text : .secondary)
                    HStack(spacing: 4) {
                        OrdersAvatar(name: nameOf(s.to), size: 14)
                        Text(verbatim: nameOf(s.to))
                    }
                    .font(.caption).foregroundStyle(.secondary)
                }
                Spacer()
                Toggle(isOn: Binding(get: { s.enabled }, set: { on in Task { await store.setEnabled(s, on) } })) { Text("\(s.title) runs") }
                    .labelsHidden()
            }
            Text(verbatim: OrdersSchedules.words(s.schedule, lang: lang, zone: zone) + (s.into == "same" ? " · " + String(localized: "one topic") : ""))
                .font(.footnote)
            HStack(spacing: 8) {
                if let next = s.nextAt {
                    Text("next \(HubFormat.relative(ISO8601.parse(next) ?? Date()))")
                } else {
                    Text(s.enabled ? "no run left" : "Off")
                }
                if let last = s.lastAt {
                    Text("last ran \(HubFormat.relative(ISO8601.parse(last) ?? Date()))")
                    if let order = s.lastOrderId {
                        Button("open (run)") { Task { await store.openOrder(order) } }.buttonStyle(.borderless)
                    }
                }
            }
            .font(.caption).foregroundStyle(.secondary)
            HStack(spacing: 12) {
                Button("Run now") { Task { await store.runNow(s) } }
                Button("Edit") { store.edit(s, zone: zone) }
                Spacer()
                Menu {
                    Button("Delete", role: .destructive) { Task { await store.deleteSchedule(s) } }
                } label: { Text("Delete").foregroundStyle(Theme.danger) }
            }
            .font(.footnote).buttonStyle(.borderless)
        }
        .padding(.vertical, 2)
    }
}

/// The schedule form: title, instruction, To, model, a cadence preset (or the schedule the presets
/// cannot say, kept), the zone, where each run goes.
struct OrdersScheduleForm: View {
    @ObservedObject var store: OrdersStore

    var body: some View {
        if let d = store.draft {
            let lang = Lang.current
            let set: (OrdersStore.ScheduleDraft) -> Void = { store.draft = $0 }
            let schedule = OrdersStore.schedule(of: d)
            Section {
                TextField(text: Binding(get: { d.title }, set: { var x = d; x.title = $0; set(x) }), prompt: Text("Morning digest")) { Text("Title") }
                TextField(text: Binding(get: { d.text }, set: { var x = d; x.text = $0; set(x) }), prompt: Text("What to do each time, as you would say it"), axis: .vertical) { Text("Instruction") }
                    .lineLimit(2...6)
                Picker(selection: Binding(get: { d.to }, set: { var x = d; x.to = $0; set(x) })) {
                    ForEach(store.members.filter { $0.enabled && OrdersRules.machine(of: $0.agent).isEmpty }) { m in Text(verbatim: m.name(lang)).tag(m.role) }
                    if !store.members.contains(where: { $0.role == d.to }) { Text(verbatim: d.to == "director" ? String(localized: "Director") : d.to).tag(d.to) }
                } label: { Text("To") }
                Picker(selection: Binding(get: { d.model }, set: { var x = d; x.model = $0; set(x) })) {
                    Text("Default").tag("")
                    ForEach(store.team?.options ?? []) { o in
                        Text(verbatim: "\(o.runtime ?? "") · \(o.model ?? o.value)").tag(o.value)
                    }
                } label: { Text("Model") }
                Picker(selection: Binding(get: { d.custom == nil ? d.preset.kind.rawValue : "custom" }, set: { k in
                    guard let kind = OrdersSchedules.Preset.Kind(rawValue: k) else { return }
                    var x = d
                    x.custom = nil
                    x.preset = OrdersStore.preset(kind, from: d.preset, zone: d.zone)
                    set(x)
                })) {
                    if let custom = d.custom { Text(verbatim: OrdersSchedules.words(custom, lang: lang, zone: d.zone)).tag("custom") }
                    Text("Every day").tag("daily")
                    Text("Weekdays").tag("weekdays")
                    Text("Weekly").tag("weekly")
                    Text("Every few hours").tag("hours")
                    Text("Once").tag("once")
                } label: { Text("Repeat") }
                if d.custom == nil { presetFields(d, set) }
                Picker(selection: Binding(get: { d.zone }, set: { var x = d; x.zone = $0; set(x) })) {
                    ForEach(OrdersSchedules.zones(current: d.zone), id: \.self) { z in Text(verbatim: z).tag(z) }
                } label: { Text("Time zone") }
                Text(verbatim: Self.describe(schedule, lang: lang, zone: d.zone)).font(.footnote).foregroundStyle(.secondary)
                Picker(selection: Binding(get: { d.into }, set: { var x = d; x.into = $0; set(x) })) {
                    Text("opens a new topic").tag("new")
                    Text("adds to one topic").tag("same")
                } label: { Text("Each run") }
                HStack {
                    Button("Cancel") { store.draft = nil }
                    Spacer()
                    Button(d.id == nil ? "Create" : "Save") { Task { await store.saveDraft() } }
                        .buttonStyle(.borderedProminent)
                        .disabled(store.savingSchedule || d.title.trimmingCharacters(in: .whitespaces).isEmpty || d.text.trimmingCharacters(in: .whitespaces).isEmpty || (try? schedule.get()) == nil)
                }
                .buttonStyle(.borderless)
            } header: {
                Text(d.id == nil ? "New scheduled order" : "Edit scheduled order")
            }
            .hubRows()
        }
    }

    static func describe(_ r: Result<OrderSchedule, Error>, lang: String, zone: String) -> String {
        switch r {
        case .success(let s): return OrdersSchedules.words(s, lang: lang, zone: zone)
        case .failure(OrdersSchedules.Failure.invalid(let why)): return why
        case .failure(let e): return e.localizedDescription
        }
    }

    @ViewBuilder private func presetFields(_ d: OrdersStore.ScheduleDraft, _ set: @escaping (OrdersStore.ScheduleDraft) -> Void) -> some View {
        switch d.preset {
        case .daily(let time), .weekdays(let time):
            timePicker(time) { t in
                var x = d
                if case .daily = d.preset { x.preset = .daily(time: t) } else { x.preset = .weekdays(time: t) }
                set(x)
            }
        case .weekly(let day, let time):
            Picker(selection: Binding(get: { day }, set: { var x = d; x.preset = .weekly(day: $0, time: time); set(x) })) {
                ForEach([1, 2, 3, 4, 5, 6, 0], id: \.self) { n in Text(verbatim: OrdersSchedules.dayName(n, lang: Lang.current)).tag(n) }
            } label: { Text("Day") }
            timePicker(time) { t in var x = d; x.preset = .weekly(day: day, time: t); set(x) }
        case .hours(let n):
            Stepper(value: Binding(get: { n }, set: { var x = d; x.preset = .hours($0); set(x) }), in: 1...168) {
                LabeledContent { Text(verbatim: "\(n)") } label: { Text("Hours") }
            }
        case .once(let local):
            DatePicker(selection: Binding(get: { Self.date(local, zone: d.zone) }, set: { var x = d; x.preset = .once(local: Self.local($0, zone: d.zone)); set(x) }),
                       displayedComponents: [.date, .hourAndMinute]) { Text("At") }
                .environment(\.timeZone, TimeZone(identifier: d.zone) ?? .current)
        }
    }

    /// An `HH:MM` as a time picker; the date part is ignored.
    private func timePicker(_ time: String, _ change: @escaping (String) -> Void) -> some View {
        let utc = TimeZone(identifier: "UTC")!
        let parts = time.split(separator: ":").compactMap { Int($0) }
        var cal = Calendar(identifier: .gregorian)
        cal.timeZone = utc
        let date = cal.date(from: DateComponents(year: 2026, month: 1, day: 1, hour: parts.first ?? 9, minute: parts.count > 1 ? parts[1] : 0)) ?? Date()
        return DatePicker(selection: Binding(get: { date }, set: { v in
            let c = cal.dateComponents([.hour, .minute], from: v)
            change(String(format: "%02d:%02d", c.hour ?? 9, c.minute ?? 0))
        }), displayedComponents: .hourAndMinute) { Text("At") }
            .environment(\.timeZone, utc)
    }

    /// A local `YYYY-MM-DDTHH:MM` in a zone and back, for the Once picker.
    static func date(_ local: String, zone: String) -> Date {
        (try? OrdersSchedules.localToInstant(local, zone: zone)).flatMap(ISO8601.parse) ?? Date()
    }

    static func local(_ date: Date, zone: String) -> String {
        OrdersSchedules.instantToLocal(OrdersSchedules.isoString(date), zone: zone)
    }
}

// MARK: Settings and the team

/// The two settings and the team (src/web/orders/Orders.tsx `OrdersSettings`, `TeamSection`): both routes
/// are the owner's; a refusal shows them read-only, and a team that cannot be read is left out.
struct OrdersSettingsView: View {
    @ObservedObject var store: OrdersStore

    var body: some View {
        let settings = store.list?.settings
        let readOnly = store.settingsReadOnly
        List {
            Section {
                if let settings {
                    Picker(selection: Binding(get: { settings.topicDays }, set: { v in Task { await store.saveSettings(["topicDays": v]) } })) {
                        ForEach([1, 2, 3, 5, 7, 14, 30], id: \.self) { d in Text("\(d) days").tag(d) }
                    } label: { Text("Sort into topics active in the last") }
                    .disabled(readOnly)
                    Picker(selection: Binding(get: { settings.notify }, set: { v in Task { await store.saveSettings(["notify": v]) } })) {
                        Text("the default channel").tag("default")
                        ForEach((store.list?.channels ?? []).filter { $0 != "default" }, id: \.self) { c in Text(verbatim: c).tag(c) }
                        Text("nobody (Inbox only)").tag("off")
                    } label: { Text("When the Director needs you, notify") }
                    .disabled(readOnly)
                } else {
                    HubNotice(store: store)
                }
                if let error = store.settingsError { Text(verbatim: error).font(.footnote).foregroundStyle(Theme.danger) }
            } footer: {
                if readOnly { Text("Only the owner of this Space can change these.") }
            }
            .hubRows()
            if let team = store.team {
                Section {
                    ForEach(team.members) { m in OrdersMemberRow(store: store, member: m, team: team, readOnly: readOnly) }
                } header: {
                    Text("Team")
                } footer: {
                    Text("Who the Director can hand work to, and what each may do without asking you.")
                }
                .hubRows()
                if !readOnly { addSection(team) }
                Section {
                    if let error = store.teamSaveError { Text(verbatim: error).font(.footnote).foregroundStyle(Theme.danger) }
                    Text("The Director's own rules (ask first for the platform, several apps, deleting data, deploys, spending) are instructions in its prompt, not a barrier: a member on Full is not stopped by them.")
                    Text("The Director's model applies when a topic's conversation starts; after that a topic keeps its conversation's model, unless you pick one in its message box.")
                }
                .font(.caption).foregroundStyle(.secondary)
                .hubRows()
            } else if store.teamError != nil {
                Section { Text("The team is not shown: this Space did not let this phone read it.").font(.footnote).foregroundStyle(.secondary) }.hubRows()
            }
        }
        .navigationTitle(Text("Settings"))
        .navigationBarTitleDisplayMode(.inline)
        .refreshable { await store.refresh(); await store.loadTeam() }
        .task { await store.loadTeam() }
    }

    private func addSection(_ team: OrdersTeam) -> some View {
        let choices = team.agents.filter { $0.id != OrdersRules.directorAgent }
        let peers = Array(Set(choices.compactMap(\.peer))).sorted()
        return Section {
            Picker(selection: Binding(get: { store.addAgent }, set: { store.pickAgent($0) })) {
                Text("Choose an agent…").tag("")
                ForEach(choices.filter { $0.peer == nil }) { a in Text(verbatim: "\(a.title) · \(a.id)").tag(a.id) }
                ForEach(peers, id: \.self) { peer in
                    Section {
                        ForEach(choices.filter { $0.peer == peer }) { a in
                            Text(verbatim: "\(a.title) · \(a.id)" + (a.offline == true ? " (" + String(localized: "offline") + ")" : a.unavailable != nil ? " (" + String(localized: "not usable") + ")" : ""))
                                .tag(a.offline == true || a.unavailable != nil ? "" : a.id)
                        }
                    } header: { Text("On \(peer)") }
                }
            } label: { Text("Add a member") }
            if !store.addAgent.isEmpty {
                TextField(text: Binding(get: { store.addRole }, set: { store.addRole = $0.lowercased() }), prompt: Text(verbatim: "designer")) { Text("Role") }
                    .textInputAutocapitalization(.never).autocorrectionDisabled()
                Text("The short lowercase name the Director uses for it, like designer.").font(.caption).foregroundStyle(.secondary)
                TextField(text: $store.addTitle) { Text("Name") }
                TextField(text: $store.addSummary, prompt: Text("One or two lines the Director reads when it chooses whom to delegate to"), axis: .vertical) { Text("What to give this member") }
                    .lineLimit(2...4)
                HStack {
                    Button("Cancel") { store.pickAgent("") }
                    Spacer()
                    Button("Add to the team") { Task { await store.addMember() } }
                        .buttonStyle(.borderedProminent)
                        .disabled(store.addRole.trimmingCharacters(in: .whitespaces).isEmpty || store.addTitle.trimmingCharacters(in: .whitespaces).isEmpty)
                }
                .buttonStyle(.borderless)
            }
        }
        .hubRows()
    }
}

/// The words of one member being edited, kept until they are saved or the row goes.
@MainActor
final class OrdersMemberDraft: ObservableObject {
    @Published var title: String
    @Published var summary: String

    init(title: String, summary: String) {
        self.title = title
        self.summary = summary
    }
}

/// One member: its name (in the page's language), what it is given, its model, its permission and
/// whether the Director may use it; Remove for one the person added.
struct OrdersMemberRow: View {
    @ObservedObject var store: OrdersStore
    let member: OrdersMember
    let team: OrdersTeam
    let readOnly: Bool
    @StateObject private var draft: OrdersMemberDraft

    init(store: OrdersStore, member: OrdersMember, team: OrdersTeam, readOnly: Bool) {
        self.store = store
        self.member = member
        self.team = team
        self.readOnly = readOnly
        _draft = StateObject(wrappedValue: OrdersMemberDraft(title: member.name(Lang.current), summary: member.summary))
    }

    var body: some View {
        let m = member
        let machine = OrdersRules.machine(of: m.agent)
        let info = team.agents.first { $0.id == m.agent }
        let options = machine.isEmpty ? team.options : (info?.models ?? [])
        let permissions = team.permissions?.isEmpty == false ? team.permissions! : OrdersPermission.allCases
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                OrdersAvatar(name: m.name(Lang.current), size: 26)
                TextField(text: $draft.title) { Text("Name") }
                    .font(.body.weight(.semibold))
                    .submitLabel(.done)
                    .onSubmit { Task { await store.renameMember(m, to: draft.title) } }
                    .disabled(readOnly)
                Text(verbatim: m.role).font(.caption2.monospaced()).padding(.horizontal, 6).padding(.vertical, 2).background(Theme.text.opacity(0.06), in: Capsule())
                if m.builtin { Text("built in").font(.caption2).foregroundStyle(.secondary) }
            }
            Text(verbatim: Self.place(m, machine: machine, info: info))
            .font(.caption).foregroundStyle(.secondary)
            if !machine.isEmpty, let why = info?.unavailable { Text(verbatim: why).font(.caption).foregroundStyle(Theme.warning) }
            TextField(text: $draft.summary, prompt: Text("One or two lines the Director reads when it chooses whom to delegate to"), axis: .vertical) { Text("What to give this member") }
                .font(.footnote).lineLimit(1...4)
                .disabled(readOnly)
                .onSubmit { save() }
            if draft.summary.trimmingCharacters(in: .whitespacesAndNewlines) != m.summary.trimmingCharacters(in: .whitespacesAndNewlines)
                || draft.title.trimmingCharacters(in: .whitespaces) != m.name(Lang.current) {
                HStack {
                    Button("Cancel") { draft.title = m.name(Lang.current); draft.summary = m.summary }
                    Spacer()
                    Button("Save") { save() }.buttonStyle(.borderedProminent)
                }
                .buttonStyle(.borderless).controlSize(.small)
            }
            Picker(selection: Binding(get: { m.model ?? "" }, set: { v in Task { await store.putTeam(["members": [["role": m.role, "model": v.isEmpty ? NSNull() as Any : v]]]) } })) {
                Text("Space default").tag("")
                if let v = m.model, !options.contains(where: { $0.value == v }) { Text(verbatim: v).tag(v) }
                ForEach(options) { o in Text(verbatim: "\(o.value) · \(o.model ?? "")").tag(o.value) }
            } label: { Text("Model") }
            .disabled(readOnly)
            Picker(selection: Binding(get: { m.permission }, set: { p in Task { await store.putTeam(["members": [["role": m.role, "permission": p.rawValue]]]) } })) {
                ForEach(permissions, id: \.self) { p in Text(verbatim: OrdersRailSheet.permission(p)).tag(p) }
            } label: { Text("Permission") }
            .disabled(readOnly)
            if m.role == "director" {
                Text("The Director is always on.").font(.caption).foregroundStyle(.secondary)
            } else {
                Toggle(isOn: Binding(get: { m.enabled }, set: { on in Task { await store.putTeam(["members": [["role": m.role, "enabled": on]]]) } })) {
                    Text("The Director may delegate to it").font(.footnote)
                }
                .disabled(readOnly)
            }
            if m.permission == .full {
                Text("Full permission: \(m.name(Lang.current)) runs any command and changes any file on this machine without asking, deletions and deploys included; the members it delegates to run with Full too.")
                    .font(.caption).foregroundStyle(Theme.danger)
            }
            if !machine.isEmpty, m.permission != .ask {
                Text("\(m.name(Lang.current)) runs on \(machine) with this permission. \(machine) takes this Space's link as its owner, so this Space can run its agents with any permission set here, Full included: give a peer member Edit or Full only when you trust this Space as much as \(machine)'s own owner.")
                    .font(.caption).foregroundStyle(Theme.warning)
            }
            if !m.builtin && !readOnly {
                Menu {
                    Button("Remove", role: .destructive) { Task { await store.putTeam(["remove": [m.role]]) } }
                } label: { Text("Remove").font(.footnote).foregroundStyle(Theme.danger) }
            }
        }
        .padding(.vertical, 4)
    }

    /// Which agent a member is, and where it runs.
    static func place(_ m: OrdersMember, machine: String, info: TeamAgent?) -> String {
        var out = info.map { "\($0.title) · \(m.agent)" } ?? m.agent
        guard !machine.isEmpty else { return out }
        out += " · " + String(localized: "runs on \(machine)")
        if info?.offline == true { out += " · " + String(localized: "offline") }
        if info == nil { out += " · " + String(localized: "\(machine) no longer lists it") }
        return out
    }

    private func save() {
        Task {
            let m = member
            if draft.title.trimmingCharacters(in: .whitespaces) != m.name(Lang.current) { await store.renameMember(m, to: draft.title) }
            if draft.summary.trimmingCharacters(in: .whitespacesAndNewlines) != m.summary.trimmingCharacters(in: .whitespacesAndNewlines) {
                await store.putTeam(["members": [["role": m.role, "summary": draft.summary]]])
            }
        }
    }
}
