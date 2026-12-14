import PhotosUI
import SwiftUI

/// The Orders message box (src/web/orders/OrdersComposer.tsx), one for New order and inside a topic: the
/// queued orders as chips (Send now, remove), the `/` commands and `@` members listed as they are
/// typed, a picture, the words, and a row of pills (To, Mode, Model, Effort, Permission) with
/// Queue, attach and Send. While the lead's turn runs Send adds the words to it unless its runtime
/// cannot take a message, Queue holds them for the next turn, and an empty box's Send is Stop.
struct OrdersComposer: View {
    @ObservedObject var store: OrdersStore
    @ObservedObject var run: RunFollower
    let topic: TopicView?
    @StateObject private var pick = OrdersPicturePick()
    @StateObject private var voice = OmniboxVoice()

    struct Choice: Identifiable {
        var id: String
        var label: String
        var hint: String = ""
        var disabled = false
        var selected = false
        var action: () -> Void
    }

    private var lang: String { Lang.current }
    private var text: String { store.text(topic) }
    private var binding: Binding<String> { Binding(get: { store.text(topic) }, set: { store.setText($0, topic) }) }
    private var running: Bool { topic != nil && run.live && run.runID == topic?.runId }
    private var features: ChatFeatures { store.features(topic) }

    private var leadName: String {
        if let topic { return OrdersRules.lead(of: topic).name(lang) }
        return store.newMember?.name(lang) ?? String(localized: "Director")
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            if let topic { queuedChips(topic) }
            suggestions
            if let image = store.image {
                ChatImageThumb(image: image)
                    .overlay(alignment: .topTrailing) {
                        Button { store.image = nil } label: {
                            Image(systemName: "xmark.circle.fill").font(.system(size: 18))
                                .symbolRenderingMode(.palette).foregroundStyle(.white, .black.opacity(0.6))
                        }
                        .buttonStyle(.plain).padding(3)
                        .accessibilityLabel(Text("Remove the screenshot"))
                    }
            }
            VStack(alignment: .leading, spacing: 8) {
                TextField(text: binding, prompt: Text(verbatim: placeholder), axis: .vertical) { Text(topic == nil ? "New order" : "Follow-up in this topic") }
                    .lineLimit(1...8)
                pills
            }
            .padding(.horizontal, 12).padding(.vertical, 10)
            .background(Theme.glass, in: RoundedRectangle(cornerRadius: Theme.radiusMedium, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: Theme.radiusMedium, style: .continuous).strokeBorder(store.queueNext ? Theme.link.opacity(0.6) : Theme.glassBorder))
            if running {
                Text(features.steer ? "Send adds it to the running turn · Queue holds it for the next" : "This agent cannot take messages while it works: Send queues it for the next turn")
                    .font(.caption2).foregroundStyle(.secondary)
            }
            if let error = store.boxError ?? pick.error {
                Text(verbatim: error).font(.caption).foregroundStyle(Theme.danger).fixedSize(horizontal: false, vertical: true)
            }
        }
        .padding(.horizontal, 12).padding(.top, 8).padding(.bottom, 8)
        .background(.bar)
        .onChange(of: pick.items) { _, items in
            guard !items.isEmpty else { return }
            pick.items = []
            Task { if let image = await pick.read(items) { store.image = image } }
        }
        .sheet(item: $store.pill) { pill in pillSheet(pill) }
    }

    private var placeholder: String {
        if topic != nil {
            if store.queueNext { return String(localized: "Write the next order; it waits for this turn to end…") }
            if running { return features.steer ? String(localized: "Send adds to the running turn…") : String(localized: "Write the next order; it waits for this turn to end…") }
            return String(localized: "Message \(leadName)…")
        }
        let director = store.newMember == nil || store.newMember?.agent == OrdersRules.directorAgent
        return director ? String(localized: "Give an order…") : String(localized: "Give \(leadName) an order…")
    }

    // MARK: Queued orders

    @ViewBuilder private func queuedChips(_ t: TopicView) -> some View {
        let queued = store.queued(t)
        if !queued.isEmpty {
            Text("Queued for the next turn").font(.caption2.weight(.semibold)).foregroundStyle(.secondary)
            ForEach(queued) { o in
                HStack(spacing: 8) {
                    Image(systemName: "text.line.first.and.arrowtriangle.forward").font(.caption).foregroundStyle(Theme.link)
                    Text(verbatim: o.text).font(.footnote).lineLimit(1)
                    Spacer(minLength: 4)
                    Button("Send now") { Task { await store.sendNow(o, in: t) } }.font(.caption.weight(.semibold))
                    Button { Task { await store.unqueue(o, in: t) } } label: { Image(systemName: "xmark").font(.caption2) }
                        .accessibilityLabel(Text("Remove from the queue"))
                }
                .buttonStyle(.borderless)
                .padding(.horizontal, 10).padding(.vertical, 6)
                .background(Theme.link.opacity(0.08), in: Capsule())
            }
        }
    }

    // MARK: `/` and `@`

    @ViewBuilder private var suggestions: some View {
        let slash = store.dismissed == text ? nil : OrdersRules.slashQuery(text)
        let at = store.dismissed == text || topic != nil ? nil : OrdersRules.atQuery(text)
        let commands = slash.map { OrdersRules.slashMatches($0, inTopic: topic != nil, running: running, effort: features.effort) } ?? []
        let people = at.map { OrdersRules.atMatches(store.members, $0) } ?? []
        if !commands.isEmpty || !people.isEmpty {
            VStack(alignment: .leading, spacing: 0) {
                HStack {
                    Text(commands.isEmpty ? "To" : "Commands").font(.caption2.weight(.semibold)).foregroundStyle(.secondary)
                    Spacer()
                    Button { store.dismissed = text } label: { Image(systemName: "xmark").font(.caption2) }.buttonStyle(.borderless)
                        .accessibilityLabel(Text("Close"))
                }
                .padding(.horizontal, 10).padding(.top, 6)
                ForEach(commands, id: \.self) { c in
                    Button { Task { await store.command(c, topic) } } label: {
                        HStack(alignment: .firstTextBaseline) {
                            Text(verbatim: "/" + c.rawValue).font(.subheadline.monospaced())
                            OrdersCommandText(command: c).font(.caption).foregroundStyle(.secondary)
                            Spacer()
                        }
                        .padding(.horizontal, 10).padding(.vertical, 7).contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                }
                ForEach(people) { m in
                    Button { store.newTo = m.role; store.setText("", topic) } label: {
                        HStack(spacing: 8) {
                            OrdersAvatar(name: m.name(lang), size: 20)
                            Text(verbatim: m.name(lang)).font(.subheadline)
                            Text(verbatim: m.role).font(.caption).foregroundStyle(.secondary)
                            Spacer()
                        }
                        .padding(.horizontal, 10).padding(.vertical, 7).contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                }
            }
            .background(Theme.glass, in: RoundedRectangle(cornerRadius: Theme.radiusSmall, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: Theme.radiusSmall, style: .continuous).strokeBorder(Theme.glassBorder))
        }
    }

    // MARK: The pills

    private var pills: some View {
        HStack(spacing: 6) {
            PhotosPicker(selection: $pick.items, maxSelectionCount: 1, matching: .images) {
                Image(systemName: "paperclip").font(.system(size: 15)).frame(width: 28, height: 28).foregroundStyle(.secondary)
            }
            .disabled(store.image != nil || pick.reading)
            .accessibilityLabel(Text("Attach a screenshot"))
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 6) {
                    toPill
                    pill(.mode, icon: "list.bullet.clipboard", value: modeValue, active: modeValue != nil)
                    if store.team != nil { pill(.model, icon: "cpu", value: modelValue, active: modelValue != nil) }
                    if features.effort { pill(.effort, icon: "gauge.with.dots.needle.50percent", value: effortValue, active: effortValue != nil) }
                    if permissionMember != nil || topic != nil { pill(.permission, icon: "lock.shield", value: permissionText(permissionValue), active: permissionValue == .full) }
                    if running {
                        Button { store.queueNext.toggle() } label: {
                            Label("Queue", systemImage: "text.line.first.and.arrowtriangle.forward").font(.caption)
                                .padding(.horizontal, 8).padding(.vertical, 5)
                                .background(store.queueNext ? Theme.link.opacity(0.18) : Theme.text.opacity(0.06), in: Capsule())
                        }
                        .buttonStyle(.plain)
                        .accessibilityAddTraits(store.queueNext ? .isSelected : [])
                    }
                }
            }
            VoiceMic(voice: voice, api: store.api, text: binding, size: 15)
            sendButton
        }
    }

    @ViewBuilder private var sendButton: some View {
        if running && text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, let topic {
            Button { Task { await store.stopLead(topic) } } label: {
                Image(systemName: "stop.fill").font(.system(size: 13, weight: .bold)).foregroundStyle(.white)
                    .frame(width: 32, height: 32).background(Theme.danger, in: Circle())
            }
            .buttonStyle(.plain)
            .disabled(store.stopping)
            .accessibilityLabel(store.stopping ? Text("Stopping") : Text("Stop"))
        } else {
            ChatSendButton(enabled: !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && !store.sending && !pick.reading) {
                Task { await store.sendOrder(topic, when: store.sendWhen(topic)) }
            }
        }
    }

    @ViewBuilder private var toPill: some View {
        if let topic {
            let lead = OrdersRules.lead(of: topic)
            HStack(spacing: 4) {
                OrdersAvatar(name: lead.name(lang), size: 16)
                Text(verbatim: lead.name(lang)).font(.caption)
            }
            .padding(.horizontal, 8).padding(.vertical, 5)
            .background(Theme.text.opacity(0.06), in: Capsule())
            .accessibilityLabel(Text("To: \(lead.name(lang))"))
        } else if !store.members.isEmpty {
            let name = store.newMember?.name(lang) ?? String(localized: "Director")
            Menu {
                menuItems(choices(.to), foot: String(localized: "A member other than the Director leads a topic of its own, without sorting."))
            } label: {
                HStack(spacing: 4) {
                    OrdersAvatar(name: name, size: 16)
                    Text(verbatim: name).font(.caption)
                    Image(systemName: "chevron.down").font(.system(size: 8, weight: .semibold))
                }
                .padding(.horizontal, 8).padding(.vertical, 5)
                .background(Theme.text.opacity(0.06), in: Capsule())
            }
            .accessibilityLabel(Text("To: \(name)"))
        }
    }

    private func pill(_ p: OrdersStore.Pill, icon: String, value: String?, active: Bool) -> some View {
        ComposerPill(name: pillName(p), icon: icon, value: value ?? defaultLabel(p), active: active, danger: p == .permission,
                     choices: choices(p).map { ComposerPill.Choice(id: $0.id, label: $0.label, hint: $0.hint, disabled: $0.disabled, selected: $0.selected, action: $0.action) },
                     foot: foot(p))
    }

    @ViewBuilder private func menuItems(_ items: [Choice], foot: String?) -> some View {
        Section {
            ForEach(items) { c in
                Button(action: c.action) {
                    if c.selected {
                        Label { Text(verbatim: c.hint.isEmpty ? c.label : "\(c.label) — \(c.hint)") } icon: { Image(systemName: "checkmark") }
                    } else {
                        Text(verbatim: c.hint.isEmpty ? c.label : "\(c.label) — \(c.hint)")
                    }
                }
                .disabled(c.disabled)
            }
        } footer: {
            if let foot { Text(verbatim: foot) }
        }
    }

    /// `/model`, `/effort`, `/to`: the same choices as a sheet.
    private func pillSheet(_ p: OrdersStore.Pill) -> some View {
        NavigationStack {
            List {
                Section {
                    ForEach(choices(p)) { c in
                        Button {
                            c.action()
                            store.pill = nil
                        } label: {
                            HStack {
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(verbatim: c.label).foregroundStyle(c.disabled ? .secondary : Theme.text)
                                    if !c.hint.isEmpty { Text(verbatim: c.hint).font(.caption).foregroundStyle(.secondary) }
                                }
                                Spacer()
                                if c.selected { Image(systemName: "checkmark").foregroundStyle(Theme.accent) }
                            }
                        }
                        .disabled(c.disabled)
                    }
                } footer: {
                    if let f = foot(p) { Text(verbatim: f) }
                }
            }
            .navigationTitle(Text(verbatim: pillName(p)))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { store.pill = nil } } }
        }
        .presentationDetents([.medium, .large])
    }

    // MARK: What each pill holds

    private func pillName(_ p: OrdersStore.Pill) -> String {
        switch p {
        case .to: return String(localized: "To")
        case .mode: return String(localized: "Mode")
        case .model: return String(localized: "Model")
        case .effort: return String(localized: "Effort")
        case .permission: return String(localized: "Permission")
        }
    }

    private func defaultLabel(_ p: OrdersStore.Pill) -> String {
        switch p {
        case .mode: return String(localized: "Default mode")
        case .model: return String(localized: "Default model")
        case .effort: return String(localized: "Default effort")
        default: return ""
        }
    }

    private var modeValue: String? {
        let v = topic.map { $0.mode } ?? store.newMode
        return v == "plan" && features.plan ? String(localized: "Plan mode") : nil
    }

    private var modelValue: String? {
        guard let v = topic.map({ $0.model }) ?? store.chosenNewModel else { return nil }
        return store.team?.options.first { $0.value == v }?.model ?? v
    }

    private var effortValue: String? {
        guard let v = topic.map({ $0.effort }) ?? store.newEffort else { return nil }
        return String(localized: "\(effortText(v)) effort")
    }

    private var permissionMember: OrdersMember? {
        if let topic { return store.member(OrdersRules.lead(of: topic).role) }
        return store.newMember
    }

    private var permissionValue: OrdersPermission {
        if let topic { return OrdersRules.lead(of: topic).permission }
        return permissionMember?.permission ?? .ask
    }

    private func effortText(_ e: String) -> String {
        switch e {
        case "low": return String(localized: "Low")
        case "medium": return String(localized: "Medium")
        case "high": return String(localized: "High")
        case "xhigh": return String(localized: "Extra high")
        case "max": return String(localized: "Max")
        default: return e
        }
    }

    private func permissionText(_ p: OrdersPermission) -> String {
        switch p {
        case .ask: return String(localized: "Ask (permission)")
        case .edit: return String(localized: "Edit (permission)")
        case .full: return String(localized: "Full")
        }
    }

    private func foot(_ p: OrdersStore.Pill) -> String? {
        switch p {
        case .to: return String(localized: "A member other than the Director leads a topic of its own, without sorting.")
        case .mode: return topic == nil ? String(localized: "Goes with the order to its topic.") : String(localized: "Applies from the next turn")
        case .model:
            if topic == nil { return String(localized: "Becomes the model of the topic the order goes to.") }
            if let r = topic?.runtime { return String(localized: "Applies from the next turn") + "\n" + String(localized: "This conversation runs on \(r), so only its models are offered; a new order can use another.") }
            return String(localized: "Applies from the next turn")
        case .effort: return topic == nil ? nil : String(localized: "Applies from the next turn")
        case .permission:
            guard permissionMember != nil else { return nil }
            return String(localized: "This is \(leadName)'s setting on the team: it applies everywhere \(leadName) works, chats and delegations too.")
        }
    }

    func choices(_ p: OrdersStore.Pill) -> [Choice] {
        switch p {
        case .to:
            let current = store.newMember?.role ?? "director"
            return store.members.map { m in
                let machine = OrdersRules.machine(of: m.agent)
                let director = m.agent == OrdersRules.directorAgent
                let hint = director ? String(localized: "sorts it and delegates") : !machine.isEmpty ? String(localized: "on \(machine): give it via the Director")
                    : !m.enabled ? String(localized: "disabled on the team") : String(localized: "leads its own topic")
                return Choice(id: m.role, label: m.name(lang), hint: hint, disabled: !director && (!machine.isEmpty || !m.enabled),
                              selected: m.role == current) { store.newTo = m.role }
            }
        case .mode:
            let value = topic.map { $0.mode } ?? store.newMode
            let can = features.plan
            let set: (String?) -> Void = { v in
                if let topic { Task { await store.patch(topic, ["mode": v ?? NSNull()]) } } else { store.newMode = v }
            }
            return [
                Choice(id: "default", label: String(localized: "Default"), hint: String(localized: "acts within its permission"), selected: value != "plan") { set(nil) },
                Choice(id: "plan", label: String(localized: "Plan"), hint: can ? String(localized: "read-only until you approve a plan") : String(localized: "This agent's runtime has no plan mode"),
                       disabled: !can, selected: value == "plan" && can) { set("plan") },
            ]
        case .model:
            let value = topic.map { $0.model } ?? store.newModel
            let options = store.modelOptions(topic)
            let set: (String?) -> Void = { v in
                if let topic { Task { await store.patch(topic, ["model": v ?? NSNull()]) } } else { store.newModel = v }
            }
            var out = [Choice(id: "", label: String(localized: "Default"), hint: store.modelDefault(topic), selected: value == nil) { set(nil) }]
            out += options.map { o in
                let reason = ModelChoiceText.reason(o.unavailable)
                let hint = [o.runtime, o.tier, reason].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · ")
                return Choice(id: o.value, label: o.model ?? o.value, hint: hint, disabled: !o.isAvailable, selected: o.value == value) { set(o.value) }
            }
            if let value, !options.contains(where: { $0.value == value }) {
                out.append(Choice(id: "missing:" + value, label: value, hint: String(localized: "saved, no longer offered"), disabled: true, selected: true) {})
            }
            return out
        case .effort:
            let value = topic.map { $0.effort } ?? store.newEffort
            let set: (String?) -> Void = { v in
                if let topic { Task { await store.patch(topic, ["effort": v ?? NSNull()]) } } else { store.newEffort = v }
            }
            return [Choice(id: "", label: String(localized: "Default"), hint: String(localized: "the runtime's own"), selected: value == nil) { set(nil) }]
                + OrdersRules.efforts.map { e in Choice(id: e, label: effortText(e), selected: e == value) { set(e) } }
        case .permission:
            let m = permissionMember
            let hints: [OrdersPermission: String] = [.ask: String(localized: "Ask before acting"), .edit: String(localized: "Edit files, ask for commands"), .full: String(localized: "any command, no approval")]
            return OrdersPermission.allCases.map { p in
                Choice(id: p.rawValue, label: permissionText(p), hint: hints[p] ?? "", disabled: m == nil, selected: p == permissionValue) {
                    if let m { Task { await store.setPermission(m.role, p) } }
                }
            }
        }
    }
}

/// The picture chosen for the next order: read, re-encoded when it is not a format the Space takes,
/// and refused past 4 MB.
@MainActor
final class OrdersPicturePick: ObservableObject {
    @Published var items: [PhotosPickerItem] = []
    @Published private(set) var reading = false
    @Published private(set) var error: String?

    func read(_ items: [PhotosPickerItem]) async -> ChatImage? {
        reading = true
        defer { reading = false }
        guard let item = items.first, let data = try? await item.loadTransferable(type: Data.self),
              let image = ChatPage.chatImage(data, number: 1), image.bytes.count <= 4 * 1024 * 1024 else {
            error = String(localized: "A PNG, JPEG, WebP or GIF up to 4 MB")
            return nil
        }
        error = nil
        return image
    }
}

/// A composer's pill (src/web/orders/OrdersComposer.tsx, and the chat's model and permission): a capsule
/// naming the choice made, the menu of choices under it, a choice that cannot be picked greyed
/// with why. Active pills are tinted; a permission that gives everything is tinted as a warning.
struct ComposerPill: View {
    struct Choice: Identifiable {
        var id: String
        var label: String
        var hint: String = ""
        var disabled = false
        var selected = false
        /// A heading the choice opens a group under (a runtime).
        var section: String? = nil
        var action: () -> Void
    }

    let name: String
    let icon: String
    let value: String
    var active = false
    var danger = false
    let choices: [Choice]
    var foot: String? = nil
    var disabled = false

    var body: some View {
        Menu {
            let sections = choices.reduce(into: [String?]()) { if !$0.contains($1.section) { $0.append($1.section) } }
            ForEach(Array(sections.enumerated()), id: \.offset) { i, section in
                Section {
                    ForEach(choices.filter { $0.section == section }) { c in
                        Button(action: c.action) {
                            if c.selected {
                                Label { Text(verbatim: c.hint.isEmpty ? c.label : "\(c.label) — \(c.hint)") } icon: { Image(systemName: "checkmark") }
                            } else {
                                Text(verbatim: c.hint.isEmpty ? c.label : "\(c.label) — \(c.hint)")
                            }
                        }
                        .disabled(c.disabled)
                    }
                } header: {
                    if let section { Text(verbatim: section) }
                } footer: {
                    if i == sections.count - 1, let foot { Text(verbatim: foot) }
                }
            }
        } label: {
            HStack(spacing: 4) {
                Image(systemName: icon).font(.system(size: 11))
                Text(verbatim: value).font(.caption).lineLimit(1)
            }
            .padding(.horizontal, 8).padding(.vertical, 5)
            .foregroundStyle(active ? (danger ? Theme.danger : Theme.link) : Color.secondary)
            .background(active ? (danger ? Theme.danger : Theme.link).opacity(0.14) : Theme.text.opacity(0.06), in: Capsule())
        }
        .disabled(disabled)
        .accessibilityLabel(Text(verbatim: name + ": " + value))
    }
}
