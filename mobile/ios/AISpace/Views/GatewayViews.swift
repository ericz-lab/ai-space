import AVFoundation
import SwiftUI
import UIKit

/// Settings → Gateway (src/web/GatewaySettings.tsx, GatewayMedia.tsx, docs/model-gateway.md#settings):
/// the built-in model gateway end to end (providers, groups, tiers, speech, pictures, a runtime
/// through it) and magpie's row. Every change is the Space's; the cards are read again after it.
struct GatewayCards: View {
    @StateObject private var gateway: GatewayStore
    @StateObject private var speech: GatewaySpeechStore
    @StateObject private var magpie: MagpieStore

    init(api: SpaceAPI) {
        _gateway = StateObject(wrappedValue: GatewayStore(api: api))
        _speech = StateObject(wrappedValue: GatewaySpeechStore(api: api))
        _magpie = StateObject(wrappedValue: MagpieStore(api: api))
    }

    var body: some View {
        SectionCards {
            if let g = gateway.info {
                overview(g)
                if g.unavailable == nil { ProvidersCard(store: gateway, info: g) }
                if !g.providers.isEmpty {
                    GroupsCard(store: gateway, info: g).id("groups:\(GatewayViewsKey.groups(g.groups))")
                    TiersCard(store: gateway, info: g).id("tiers:\(GatewayViewsKey.tiers(g.tiers))")
                }
                if g.unavailable == nil {
                    SpeechCard(store: speech, editable: g.editable, onAdd: g.editable ? { gateway.adding = true } : nil)
                    ImageCard(store: gateway, info: g)
                }
                if !g.providers.isEmpty { runtimes(g) }
            } else {
                SettingsCard {
                    if let error = gateway.error {
                        Text("Couldn't load this: \(error)").font(.footnote).foregroundStyle(Theme.danger).settingsRow()
                    } else {
                        ProgressView().settingsRow()
                    }
                }
            }
            if let m = magpie.magpie { MagpieCard(store: magpie, magpie: m) }
        }
        .task {
            async let a: Void = gateway.refresh()
            async let b: Void = magpie.refresh()
            _ = await (a, b)
        }
        // The speech list follows the gateway's providers (one added, a base set).
        .task(id: gateway.info.map(GatewayViewsKey.speechStamp) ?? "") { await speech.refresh() }
    }

    private func overview(_ g: GatewayInfo) -> some View {
        SettingsCard {
            CardHead("Built-in model gateway")
            VStack(alignment: .leading, spacing: 8) {
                Text("One place for your model providers' keys. Apps call its models directly by name (ds/deepseek-chat, a picture model, a group), with no runtime; Claude Code can also run through it. A provider that runs out of credit or quota hands over to the next one in its group.")
                    .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                if let why = g.unavailable {
                    Text("The built-in model gateway cannot run on this space: \(why)").font(.footnote).foregroundStyle(Theme.danger)
                } else if !g.exists {
                    Text("No provider yet. Add one below; ai-space writes gateway.yaml for you and the gateway answers at once, no restart.").font(.footnote).foregroundStyle(.secondary)
                } else if g.answers {
                    StateLine(color: Theme.success, text: String(localized: "Answers with \(g.models.count) models and groups."))
                } else {
                    StateLine(color: Theme.warning, text: String(localized: "Does not answer: \(g.problem ?? "")"))
                }
                if let why = g.readOnly {
                    Text("gateway.yaml cannot be edited here (\(why)). It is shown as it is; change it by hand.").font(.footnote).foregroundStyle(Theme.danger)
                    if let text = g.text {
                        Text(verbatim: text).font(.caption.monospaced()).textSelection(.enabled)
                            .padding(8).frame(maxWidth: .infinity, alignment: .leading)
                            .background(Theme.codeBackground, in: RoundedRectangle(cornerRadius: Theme.radiusSmall))
                    }
                }
                Text("Saved in \(g.file); hand edits are kept.").font(.caption2).foregroundStyle(.secondary)
            }
            .settingsRow(vertical: 10)
        }
    }

    private func runtimes(_ g: GatewayInfo) -> some View {
        SettingsCard {
            CardHead("Runtimes through it")
            VStack(alignment: .leading, spacing: 8) {
                if g.runtimes.isEmpty {
                    Text("No runtime runs through it. Apps do not need one: they call its models directly.").font(.footnote).foregroundStyle(.secondary)
                } else {
                    let names = g.runtimes.map { $0.loaded == false ? "\($0.runtime) (\(String(localized: "Added. Restart ai-space to offer it.")))" : $0.runtime }
                    Text("Used by runtime \(names.joined(separator: ", ")).").font(.footnote)
                }
                if g.offer?.claude == true, !g.runtimes.contains(where: { $0.kind == "claude-code" }) {
                    Button("Add a Claude Code runtime") { Task { await gateway.addRuntime() } }
                        .disabled(gateway.busy || g.unavailable != nil)
                }
                Text(g.offer?.claude == true
                     ? "A runtime is an agent CLI. Claude Code can use this gateway's Messages API for chat, agent tasks and answers with tools: it is written to runtimes.yaml and answers at once. The gateway itself is not a runtime: an app's text, picture and speech calls name a gateway model and need no runtime."
                     : "A runtime is an agent CLI; install Claude Code to run chat and agent tasks through this gateway's Messages API. The gateway itself is not a runtime: an app's text, picture and speech calls name a gateway model and need no runtime.")
                    .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                GatewayMessages(store: gateway, card: .runtimes)
            }
            .settingsRow(vertical: 10)
        }
    }
}

/// Keys that change when a card's saved values do, so its draft starts again from them.
enum GatewayViewsKey {
    static func groups(_ g: [String: [String]]) -> String { g.keys.sorted().map { "\($0)=\(g[$0]!.joined(separator: ","))" }.joined(separator: ";") }
    static func tiers(_ t: [String: String]) -> String { t.keys.sorted().map { "\($0)=\(t[$0]!)" }.joined(separator: ";") }
    static func speechStamp(_ g: GatewayInfo) -> String {
        g.providers.map { p in [p.name, p.openai ?? "", "\(p.disabled ?? false)", p.off ?? "", p.models.joined(separator: ","), (p.kinds ?? [:]).keys.sorted().map { "\($0)=\(p.kinds![$0]!)" }.joined(separator: ",")].joined(separator: "|") }.joined(separator: "\n")
    }
}

/// A dot and a word, as the panel's status pills.
struct StateLine: View {
    let color: Color
    let text: String

    var body: some View {
        HStack(spacing: 6) {
            Circle().fill(color).frame(width: 8, height: 8)
            Text(verbatim: text).font(.footnote)
        }
    }
}

/// What the last change of a card said, shown on that card only.
private struct GatewayMessages: View {
    @ObservedObject var store: GatewayStore
    let card: GatewayStore.Card

    var body: some View {
        if store.card == card {
            if let s = store.status { Text(verbatim: s).font(.footnote).foregroundStyle(.secondary) }
            if let e = store.failure { Text(verbatim: e).font(.footnote).foregroundStyle(Theme.danger) }
        }
    }
}

/// A small bordered button, as the panel's `btn2`.
private struct SmallButton: View {
    let title: Text
    var role: ButtonRole?
    let action: () -> Void

    init(_ title: LocalizedStringKey, role: ButtonRole? = nil, action: @escaping () -> Void) {
        self.title = Text(title)
        self.role = role
        self.action = action
    }

    init(verbatim title: String, role: ButtonRole? = nil, action: @escaping () -> Void) {
        self.title = Text(verbatim: title)
        self.role = role
        self.action = action
    }

    var body: some View {
        Button(role: role, action: action) { title.font(.caption.weight(.medium)) }
            .buttonStyle(.bordered).controlSize(.small)
    }
}

/// A labelled text field of a form, as the panel's `gw-field`.
private struct FormField: View {
    let label: LocalizedStringKey
    @Binding var text: String
    var placeholder: String = ""
    var secure = false

    var body: some View {
        VStack(alignment: .leading, spacing: 3) {
            Text(label).font(.caption).foregroundStyle(.secondary)
            Group {
                if secure {
                    // Typed, sent once, never shown or kept again.
                    SecureField(placeholder, text: $text).textContentType(.oneTimeCode)
                } else {
                    TextField(placeholder, text: $text)
                }
            }
            .font(.subheadline)
            .textInputAutocapitalization(.never).autocorrectionDisabled()
            .padding(.horizontal, 8).padding(.vertical, 6)
            .background(Theme.glass, in: RoundedRectangle(cornerRadius: Theme.radiusSmall))
            .overlay(RoundedRectangle(cornerRadius: Theme.radiusSmall).strokeBorder(Theme.hairline))
        }
    }
}

// MARK: Providers

private struct ProvidersCard: View {
    @ObservedObject var store: GatewayStore
    let info: GatewayInfo

    var body: some View {
        SettingsCard {
            CardHead("Providers")
            if info.providers.isEmpty {
                Text("No provider yet.").font(.footnote).foregroundStyle(.secondary).settingsRow(vertical: 8)
            }
            ForEach(info.providers) { p in
                CardDivider()
                ProviderRow(store: store, p: p, preset: info.preset(p.preset), editable: info.editable).settingsRow(vertical: 10)
            }
            if let w = info.pricing?.modelWatch { CardDivider(); watch(w).settingsRow(vertical: 8) }
            if info.editable {
                CardDivider()
                if store.adding {
                    AddProviderForm(store: store, presets: info.presets, taken: info.providers.map(\.name)).settingsRow(vertical: 10)
                } else {
                    HStack {
                        Spacer()
                        SmallButton("Add provider") { store.adding = true }.disabled(store.busy)
                    }
                    .settingsRow(vertical: 8)
                }
            }
            VStack(alignment: .leading) { GatewayMessages(store: store, card: .providers) }.padding(.horizontal, 14).padding(.bottom, 8)
        }
    }

    private func watch(_ w: GatewayInfo.Watch) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            if let at = w.syncedAt {
                Text("Model Watch prices synced \(GatewayFormat.utc(at)).").font(.caption2).foregroundStyle(.secondary)
            } else {
                Text("No Model Watch prices in this version.").font(.caption2).foregroundStyle(.secondary)
            }
            if let r = w.rate { Text("CNY prices at 1 CNY = \(String(r.usdPerCny)) USD (from \(r.from)).").font(.caption2).foregroundStyle(.secondary) }
            if let e = w.rateError { Text(verbatim: e).font(.caption2).foregroundStyle(Theme.warning) }
            if w.needsRate == true {
                Text("CNY prices need a rate: set \("SPACE_GATEWAY_USD_PER_CNY") to the USD of one CNY (such as 0.14). Until then their calls go uncosted.").font(.caption2).foregroundStyle(Theme.warning)
            }
        }
    }
}

enum GatewayFormat {
    /// A stored time as the page shows it: minutes, UTC.
    static func utc(_ iso: String) -> String { "\(iso.prefix(16).replacingOccurrences(of: "T", with: " ")) UTC" }

    /// When a resting provider is back.
    static func until(_ iso: String) -> String {
        guard let date = ISO8601.parse(iso) else { return iso }
        return Calendar.current.isDateInToday(date) ? date.formatted(date: .omitted, time: .shortened) : date.formatted(date: .abbreviated, time: .shortened)
    }
}

/// What one provider row has open: nothing, Edit, Replace key or Remove; the forms' fields.
@MainActor
private final class ProviderRowState: ObservableObject {
    enum Open { case none, edit, key, remove }
    @Published var open = Open.none
    /// The new key, held only until it is sent.
    @Published var key = ""
    @Published var deleteKey = false
    @Published var edit: GatewayEditDraft?
    @Published var choice = GatewayModelChoice(selected: [], kinds: [:])
    @Published var typed = ""
    @Published var loadingList = false
    @Published var listError: String?

    func close() {
        open = .none
        key = ""
    }
}

private struct ProviderRow: View {
    @ObservedObject var store: GatewayStore
    let p: GatewayProvider
    let preset: GatewayPreset?
    let editable: Bool
    @StateObject private var state = ProviderRowState()

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 6) {
                Text(verbatim: p.name).font(.subheadline.weight(.semibold))
                if let l = p.label { Text(verbatim: l).font(.caption).foregroundStyle(.secondary) }
                Spacer(minLength: 4)
                StateLine(color: tone, text: GatewayRules.state(p, until: GatewayFormat.until))
            }
            let bases = GatewayRules.bases(p)
            if !bases.isEmpty { Text(verbatim: bases).font(.caption2).foregroundStyle(.secondary).lineLimit(2) }
            Text(verbatim: GatewayRules.keyText(p)).font(.caption2).foregroundStyle(.secondary)
            Text(verbatim: GatewayRules.modelsLine(p)).font(.caption2).foregroundStyle(.secondary)
            if p.serves != nil { serves }
            if editable, state.open != .edit, let preset, let offer = preset.openaiOffer, preset.openai == nil, p.openai == nil {
                OfferView(preset: preset.name, offer: offer, site: GatewayRules.siteOf(preset.sites, p.messages), current: "", busy: store.busy) { base in
                    Task { await store.useOffer(p, base: base) }
                }
            }
            ForEach(GatewayRules.priceLines(p), id: \.self) { Text(verbatim: $0).font(.caption2).foregroundStyle(.secondary) }
            actions
            if let tests = store.tests[p.name] {
                ForEach(tests) { r in
                    (Text(verbatim: r.base).bold() + Text(verbatim: " ") + Text(r.ok ? String(localized: "OK in \(Int(host: r.ms, .towardZero)) ms (\(r.detail ?? ""))") : String(localized: "Failed after \(Int(host: r.ms, .towardZero)) ms: \(r.error ?? "")")))
                        .font(.caption).foregroundStyle(r.ok ? Theme.success : Theme.danger)
                }
            } else if p.messages != nil {
                Text("Test sends one tiny request per API: a 1-token answer on messages (a few tokens billed), the free model list on openai.").font(.caption2).foregroundStyle(.tertiary)
            }
            switch state.open {
            case .edit: editForm
            case .key: keyForm
            case .remove: removeForm
            case .none: EmptyView()
            }
        }
    }

    private var tone: Color {
        switch GatewayRules.tone(p) {
        case .ok: return Theme.success
        case .paused: return Theme.warning
        case .neutral: return Color.secondary
        }
    }

    private var serves: some View {
        HStack(spacing: 6) {
            Text("Serves:").font(.caption2).foregroundStyle(.secondary)
            ForEach(GatewayKind.allCases, id: \.self) { k in
                let s = p.serves(k)
                Text(verbatim: "\(s?.ok == true ? "✓" : "✕") \(k.label)").font(.caption2)
                    .foregroundStyle(s?.ok == true ? Theme.success : Color.secondary)
                    .accessibilityLabel(Text(verbatim: s?.ok == true ? k.label : "\(k.label): \(s?.reason ?? "")"))
            }
        }
        .lineLimit(1).minimumScaleFactor(0.8)
    }

    private var actions: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 6) {
                SmallButton(verbatim: store.testing == p.name ? String(localized: "Testing…") : String(localized: "Test")) { Task { await store.test(p) } }
                    .disabled(store.busy || store.testing != nil)
                if editable {
                    SmallButton("Edit") { toggle(.edit) }.disabled(store.busy)
                    SmallButton("Replace key") { toggle(.key) }.disabled(store.busy || p.key.state == "environment")
                    SmallButton(verbatim: p.disabled == true ? String(localized: "Turn on") : String(localized: "Turn off")) {
                        Task { await store.setDisabled(p, p.disabled != true) }
                    }
                    .disabled(store.busy)
                    SmallButton("Remove", role: .destructive) { toggle(.remove) }.disabled(store.busy)
                }
            }
            .padding(.vertical, 4)
        }
    }

    private func toggle(_ o: ProviderRowState.Open) {
        if state.open == o { return state.close() }
        state.key = ""
        state.open = o
        if o == .edit {
            let d = GatewayEditDraft(p)
            state.edit = d
            state.choice = GatewayModelChoice(selected: d.models, kinds: d.kinds)
            state.listError = nil
        }
        if o == .remove { state.deleteKey = p.key.state == "workspace" && p.key.page == true }
    }

    private var editForm: some View {
        VStack(alignment: .leading, spacing: 8) {
            ModelChooserView(choice: $state.choice, typed: $state.typed, loading: state.loadingList, error: state.listError, busy: store.busy) {
                await loadList()
            }
            Text("Each ticked model shows what it is for: the vendor's list or documentation says so where it can, the rest are text. Click a kind to change it.").font(.caption2).foregroundStyle(.secondary)
            if let sites = preset?.sites {
                SiteSwitch(sites: sites, current: GatewayRules.siteOf(sites, state.edit?.messages)) { site in state.edit?.messages = sites[site]?.messages ?? "" }
            }
            FormField(label: "Messages base", text: Binding(get: { state.edit?.messages ?? "" }, set: { state.edit?.messages = $0 }))
            FormField(label: "OpenAI-style base", text: Binding(get: { state.edit?.openai ?? "" }, set: { state.edit?.openai = $0 }))
            if let preset, let offer = preset.openaiOffer, preset.openai == nil, p.openai == nil {
                OfferView(preset: preset.name, offer: offer, site: GatewayRules.siteOf(preset.sites, state.edit?.messages.isEmpty == false ? state.edit?.messages : preset.messages),
                          current: state.edit?.openai ?? "", busy: store.busy) { base in state.edit?.openai = base }
            }
            if p.preset != nil { Text("Empty a base to use the preset's.").font(.caption2).foregroundStyle(.secondary) }
            HStack {
                Spacer()
                SmallButton("Cancel") { state.close() }.disabled(store.busy)
                SmallButton("Save") {
                    guard var d = state.edit else { return }
                    d.models = state.choice.selected
                    d.kinds = state.choice.kinds
                    Task { if await store.edit(p, d) { state.close() } }
                }
                .disabled(store.busy)
            }
        }
        .padding(10).background(Theme.glass, in: RoundedRectangle(cornerRadius: Theme.radiusSmall))
    }

    private func loadList() async {
        state.loadingList = true
        state.listError = nil
        defer { state.loadingList = false }
        do { state.choice.take(try await store.models(["provider": p.name])) } catch { state.listError = HubStore.message(error) }
    }

    private var keyForm: some View {
        VStack(alignment: .leading, spacing: 8) {
            FormField(label: "New key", text: $state.key, secure: true)
            HStack {
                Spacer()
                SmallButton("Save") {
                    let key = state.key
                    state.key = ""
                    Task { if await store.replaceKey(p, key: key) { state.close() } }
                }
                .disabled(store.busy || state.key.trimmingCharacters(in: .whitespaces).isEmpty)
            }
        }
        .padding(10).background(Theme.glass, in: RoundedRectangle(cornerRadius: Theme.radiusSmall))
    }

    private var removeForm: some View {
        VStack(alignment: .leading, spacing: 8) {
            if let used = p.usedBy, !used.groups.isEmpty || !used.tiers.isEmpty {
                Text("It is used by groups \(used.groups.isEmpty ? "—" : used.groups.joined(separator: ", ")) and tiers \(used.tiers.isEmpty ? "—" : used.tiers.joined(separator: ", ")): its members leave those groups (a group left empty goes), and those tiers are cleared.")
                    .font(.caption).foregroundStyle(Theme.danger)
            }
            if p.key.state == "workspace" {
                Toggle(isOn: $state.deleteKey) { Text("Also delete its stored key (\(p.key.variable ?? "")) from .env").font(.caption) }
            } else if p.key.state == "environment" {
                Text("Its key comes from the environment (\(p.key.variable ?? "")) and is left alone.").font(.caption).foregroundStyle(.secondary)
            }
            HStack {
                Spacer()
                SmallButton("Cancel") { state.close() }.disabled(store.busy)
                SmallButton(verbatim: String(localized: "Remove \(p.name)"), role: .destructive) {
                    let delete = state.deleteKey
                    Task { if await store.remove(p, deleteKey: delete) { state.close() } }
                }
                .disabled(store.busy)
            }
        }
        .padding(10).background(Theme.glass, in: RoundedRectangle(cornerRadius: Theme.radiusSmall))
    }
}

/// International / China: one account works on one site only, so the key decides which.
private struct SiteSwitch: View {
    let sites: [String: GatewayPreset.Site]
    let current: String?
    let pick: (String) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 3) {
            Text("Site").font(.caption).foregroundStyle(.secondary)
            HStack(spacing: 6) {
                ForEach(["intl", "cn"], id: \.self) { k in
                    Button { pick(k) } label: { Text(k == "intl" ? "International" : "China").font(.caption.weight(.medium)) }
                        .buttonStyle(.bordered).controlSize(.small)
                        .tint(current == k ? Theme.accent : Color.secondary)
                        .accessibilityAddTraits(current == k ? .isSelected : [])
                }
            }
            Text("A key works only on the site it was made on.").font(.caption2).foregroundStyle(.secondary)
        }
    }
}

/// A vendor's OpenAI-style base the preset leaves out: offered, never added by itself.
private struct OfferView: View {
    let preset: String
    let offer: GatewayPreset.Offer
    let site: String?
    let current: String
    let busy: Bool
    let use: (String) -> Void

    var body: some View {
        if let o = GatewayRules.offerBase(offer, site: site, current: current) {
            VStack(alignment: .leading, spacing: 4) {
                Text("This vendor also has an OpenAI-style base for \(GatewayRules.offerNote(preset, offer.note)).").font(.caption2)
                HStack(spacing: 4) {
                    Text("Its documentation does not say this key works there too; the provider's Test tells you.").font(.caption2).foregroundStyle(.secondary)
                    if let url = URL(string: offer.source) { Link(destination: url) { Text("Vendor page").font(.caption2) } }
                }
                if o.elsewhere { Text("This base is on the vendor's other site; a key works on one site only.").font(.caption2).foregroundStyle(Theme.danger) }
                SmallButton(verbatim: String(localized: "Use \(o.base)")) { use(o.base) }.disabled(busy)
            }
            .padding(8).background(Theme.glass, in: RoundedRectangle(cornerRadius: Theme.radiusSmall))
        }
    }
}

/// Which models a provider exposes: the vendor's list (or its documented ids), each ticked or not,
/// with its kind, and ids typed by hand.
private struct ModelChooserView: View {
    @Binding var choice: GatewayModelChoice
    @Binding var typed: String
    let loading: Bool
    let error: String?
    let busy: Bool
    let load: () async -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                Text("Models it offers").font(.caption).foregroundStyle(.secondary)
                Spacer()
                SmallButton(verbatim: loading ? String(localized: "Loading…") : choice.list != nil ? String(localized: "Refresh") : String(localized: "Load the vendor's list")) {
                    Task { await load() }
                }
                .disabled(busy || loading)
            }
            if let note = choice.note { Text(verbatim: note).font(.caption2).foregroundStyle(choice.list?.error != nil ? Theme.warning : Color.secondary) }
            if let error { Text(verbatim: error).font(.caption2).foregroundStyle(Theme.danger) }
            ForEach(choice.all, id: \.self) { m in
                HStack(spacing: 6) {
                    Button { choice.toggle(m) } label: {
                        Label { Text(verbatim: m).font(.caption).lineLimit(1) } icon: {
                            Image(systemName: choice.selected.contains(m) ? "checkmark.square.fill" : "square").foregroundStyle(Theme.accent)
                        }
                    }
                    .buttonStyle(.plain).disabled(busy)
                    .accessibilityAddTraits(choice.selected.contains(m) ? .isSelected : [])
                    Spacer(minLength: 4)
                    if choice.selected.contains(m) {
                        let k = choice.kind(m)
                        Button { choice.cycleKind(m) } label: { Text(verbatim: k.label).font(.caption2) }
                            .buttonStyle(.bordered).controlSize(.mini).disabled(busy)
                            .accessibilityLabel(Text("\(m) is \(k.label); click to make it \(k.next.label)"))
                    }
                }
            }
            HStack(spacing: 6) {
                TextField(String(localized: "Model ids, typed by hand"), text: $typed)
                    .font(.caption).textInputAutocapitalization(.never).autocorrectionDisabled()
                    .padding(.horizontal, 8).padding(.vertical, 5)
                    .background(Theme.glass, in: RoundedRectangle(cornerRadius: Theme.radiusSmall))
                    .onSubmit { add() }
                SmallButton("Add") { add() }.disabled(busy || typed.trimmingCharacters(in: .whitespaces).isEmpty)
            }
        }
    }

    private func add() {
        choice.addTyped(typed)
        typed = ""
    }
}

@MainActor
private final class AddProviderState: ObservableObject {
    @Published var draft: GatewayProviderDraft
    @Published var advanced = false
    @Published var choice: GatewayModelChoice
    @Published var typed = ""
    @Published var loading = false
    @Published var listError: String?

    init(presets: [GatewayPreset], taken: [String]) {
        let d = GatewayProviderDraft(presets: presets, taken: taken)
        draft = d
        choice = GatewayModelChoice(selected: d.models, kinds: [:])
    }
}

/// Add a provider: a preset (just the key) or a custom base; then its models.
private struct AddProviderForm: View {
    @ObservedObject var store: GatewayStore
    let presets: [GatewayPreset]
    let taken: [String]
    @StateObject private var state: AddProviderState

    init(store: GatewayStore, presets: [GatewayPreset], taken: [String]) {
        self.store = store
        self.presets = presets
        self.taken = taken
        _state = StateObject(wrappedValue: AddProviderState(presets: presets, taken: taken))
    }

    private var preset: GatewayPreset? { presets.first { $0.name == state.draft.preset } }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            LabeledContent {
                Picker("Vendor", selection: Binding(get: { state.draft.preset }, set: { pick($0) })) {
                    ForEach(presets) { Text(verbatim: $0.label).tag($0.name) }
                    Text("Custom (any base URL)").tag("")
                }
                .labelsHidden()
            } label: { Text("Vendor").font(.caption).foregroundStyle(.secondary) }
            FormField(label: "Name", text: Binding(get: { state.draft.name }, set: { state.draft.name = $0.lowercased() }))
            FormField(label: "API key", text: $state.draft.key, placeholder: state.draft.isCustom ? String(localized: "Optional for a local server") : "", secure: true)
            if let p = preset, let sites = p.sites {
                let typedBase = state.draft.messages.trimmingCharacters(in: .whitespaces)
                SiteSwitch(sites: sites, current: GatewayRules.siteOf(sites, typedBase.isEmpty ? p.messages : typedBase)) { state.draft.pickSite($0, preset: p) }
            }
            if state.draft.isCustom || state.advanced {
                FormField(label: "Messages base", text: $state.draft.messages, placeholder: preset?.messages ?? "https://…/anthropic")
                FormField(label: "OpenAI-style base", text: $state.draft.openai, placeholder: preset?.openai ?? "https://…/v1")
                if state.draft.isCustom {
                    LabeledContent {
                        Picker("Key header", selection: $state.draft.auth) {
                            Text(verbatim: "Authorization: Bearer").tag("bearer")
                            Text(verbatim: "x-api-key").tag("x-api-key")
                        }
                        .labelsHidden()
                    } label: { Text("Key header").font(.caption).foregroundStyle(.secondary) }
                }
            } else if let p = preset {
                let typedBase = state.draft.messages.trimmingCharacters(in: .whitespaces)
                let bases = [(typedBase.isEmpty ? p.messages : typedBase).map { "messages \($0)" }, p.openai.map { "openai \($0)" }].compactMap { $0 }.joined(separator: " · ")
                VStack(alignment: .leading, spacing: 2) {
                    Text(verbatim: bases).font(.caption2).foregroundStyle(.secondary)
                    Button("Use another address") { state.advanced = true }.font(.caption2)
                }
            }
            ModelChooserView(choice: $state.choice, typed: $state.typed, loading: state.loading, error: state.listError, busy: store.busy) { await loadList() }
            if let p = preset, let offer = p.openaiOffer, p.openai == nil {
                let typedBase = state.draft.messages.trimmingCharacters(in: .whitespaces)
                OfferView(preset: p.name, offer: offer, site: GatewayRules.siteOf(p.sites, typedBase.isEmpty ? p.messages : typedBase), current: state.draft.openai, busy: store.busy) { base in
                    state.draft.openai = base
                    state.advanced = true
                }
            }
            Text("The key is saved to the workspace .env (only readable by you), never shown again and never sent to apps; gateway.yaml names its variable.").font(.caption2).foregroundStyle(.secondary)
            HStack {
                Spacer()
                SmallButton("Cancel") { done() }.disabled(store.busy)
                Button {
                    var d = state.draft
                    d.models = state.choice.selected
                    d.kinds = state.choice.kinds
                    state.draft.key = ""
                    Task { if await store.add(d) { done() } else { state.draft.key = "" } }
                } label: { Text("Add").font(.caption.weight(.semibold)) }
                .buttonStyle(.borderedProminent).controlSize(.small)
                .disabled(store.busy || !state.draft.ready(taken: taken))
            }
        }
        .padding(10).background(Theme.glass, in: RoundedRectangle(cornerRadius: Theme.radiusSmall))
    }

    private func pick(_ name: String) {
        state.draft.pick(name, presets: presets, taken: taken)
        state.choice = GatewayModelChoice(selected: state.draft.models, kinds: [:])
        state.listError = nil
    }

    private func done() {
        state.draft.key = ""
        store.adding = false
    }

    private func loadList() async {
        state.loading = true
        state.listError = nil
        defer { state.loading = false }
        do { state.choice.take(try await store.models(state.draft.connection)) } catch { state.listError = HubStore.message(error) }
    }
}

// MARK: Groups and tiers

@MainActor
private final class GroupsState: ObservableObject {
    @Published var draft: GatewayGroupsDraft
    @Published var newName = ""
    init(_ g: [String: [String]]) { draft = GatewayGroupsDraft(g) }
}

/// Groups: a name and its members in order (tried in that order), reordered with ↑ ↓.
private struct GroupsCard: View {
    @ObservedObject var store: GatewayStore
    let info: GatewayInfo
    @StateObject private var state: GroupsState

    init(store: GatewayStore, info: GatewayInfo) {
        self.store = store
        self.info = info
        _state = StateObject(wrappedValue: GroupsState(info.groups))
    }

    var body: some View {
        let editable = info.editable
        let pool = info.models.filter { info.groups[$0] == nil }
        SettingsCard {
            CardHead("Groups")
            VStack(alignment: .leading, spacing: 10) {
                Text("A group is a list of models tried in order: when one fails on credit, quota, rate or connection before answering, the next one answers. Name a group in a tier like a model.")
                    .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                if state.draft.order.isEmpty { Text("No group yet.").font(.footnote).foregroundStyle(.secondary) }
                ForEach(state.draft.order, id: \.self) { name in group(name, editable: editable, pool: pool) }
                if editable {
                    HStack(spacing: 6) {
                        TextField(String(localized: "New group name"), text: Binding(get: { state.newName }, set: { state.newName = $0.lowercased() }))
                            .font(.caption).textInputAutocapitalization(.never).autocorrectionDisabled()
                            .padding(.horizontal, 8).padding(.vertical, 5)
                            .background(Theme.glass, in: RoundedRectangle(cornerRadius: Theme.radiusSmall))
                        SmallButton("New group") {
                            state.draft.add(state.newName)
                            state.newName = ""
                        }
                        .disabled(store.busy || !state.draft.canAdd(state.newName))
                        Spacer(minLength: 4)
                        SmallButton("Save") { Task { await store.saveGroups(state.draft.groups) } }
                            .disabled(store.busy || !state.draft.changed(from: info.groups) || state.draft.hasEmpty)
                    }
                }
                if state.draft.hasEmpty { Text("A group needs at least one model before it can be saved.").font(.caption2).foregroundStyle(.secondary) }
                GatewayMessages(store: store, card: .groups)
            }
            .settingsRow(vertical: 10)
        }
    }

    private func group(_ name: String, editable: Bool, pool: [String]) -> some View {
        let members = state.draft.groups[name] ?? []
        let used = GatewayGroupsDraft.inUse(name, tiers: info.tiers)
        return VStack(alignment: .leading, spacing: 4) {
            HStack {
                Text(verbatim: name).font(.subheadline.weight(.semibold))
                Spacer()
                if editable {
                    SmallButton("Remove", role: .destructive) { state.draft.drop(name) }.disabled(store.busy || used)
                }
            }
            if used, editable { Text("A tier uses this group; pick another model for that tier first.").font(.caption2).foregroundStyle(.secondary) }
            ForEach(Array(members.enumerated()), id: \.element) { i, m in
                HStack(spacing: 6) {
                    Text(verbatim: "\(i + 1). \(m)").font(.caption).lineLimit(1)
                    Spacer(minLength: 4)
                    if editable {
                        Button { state.draft.move(name, i, by: -1) } label: { Image(systemName: "arrow.up") }
                            .disabled(store.busy || i == 0).accessibilityLabel(Text("Move up"))
                        Button { state.draft.move(name, i, by: 1) } label: { Image(systemName: "arrow.down") }
                            .disabled(store.busy || i == members.count - 1).accessibilityLabel(Text("Move down"))
                        Button { state.draft.removeMember(name, m) } label: { Image(systemName: "xmark") }
                            .disabled(store.busy).accessibilityLabel(Text("Remove from the group"))
                    }
                }
                .buttonStyle(.borderless).font(.caption)
            }
            if editable {
                let more = pool.filter { !members.contains($0) }
                if !more.isEmpty {
                    Menu {
                        ForEach(more, id: \.self) { m in Button(m) { state.draft.addMember(name, m) } }
                    } label: { Label("Add a model…", systemImage: "plus").font(.caption) }
                    .disabled(store.busy)
                }
            }
        }
        .padding(8).background(Theme.glass, in: RoundedRectangle(cornerRadius: Theme.radiusSmall))
    }
}

@MainActor
private final class TierState: ObservableObject {
    @Published var draft: GatewayTierDraft
    init(_ start: [String: String]) { draft = GatewayTierDraft(start) }
}

/// One picker per tier over a gateway's list (MachineClis.tsx `TierPickers`): its routing groups first,
/// then its models, a saved value it no longer lists kept and warned; `typed` adds "Type an id…".
private struct TierPickerRows: View {
    @Binding var draft: GatewayTierDraft
    let models: [String]
    let groups: [String]
    let running: Bool
    let typed: Bool
    let empty: String
    let stale: String
    let busy: Bool

    private static let typeID = "_type"

    var body: some View {
        let groupIDs = models.filter { groups.contains($0) }
        let plain = models.filter { !groups.contains($0) }
        VStack(alignment: .leading, spacing: 6) {
            ForEach(GatewayRules.tiers, id: \.self) { tier in
                let value = draft.value(tier)
                VStack(alignment: .leading, spacing: 2) {
                    LabeledContent {
                        if draft.typing.contains(tier) {
                            TextField("provider/model", text: Binding(get: { draft.value(tier) }, set: { draft.set(tier, $0) }))
                                .font(.caption).multilineTextAlignment(.trailing)
                                .textInputAutocapitalization(.never).autocorrectionDisabled()
                                .accessibilityLabel(Text("Type an id…"))
                        } else {
                            Picker(GatewayRules.tierLabel(tier), selection: Binding(get: { value }, set: { v in
                                if v == Self.typeID { draft.typing.insert(tier) } else { draft.set(tier, v) }
                            })) {
                                Text(verbatim: empty).tag("")
                                if !value.isEmpty, !models.contains(value) {
                                    Text(verbatim: running ? String(localized: "\(value) (no longer listed)") : value).tag(value)
                                }
                                if !groupIDs.isEmpty {
                                    Section(String(localized: "Routing groups")) {
                                        ForEach(groupIDs, id: \.self) { Text(verbatim: String(localized: "\($0) (routing group)")).tag($0) }
                                    }
                                }
                                if !plain.isEmpty {
                                    Section(String(localized: "Models")) {
                                        ForEach(plain, id: \.self) { Text(verbatim: $0).tag($0) }
                                    }
                                }
                                if typed { Text("Type an id…").tag(Self.typeID) }
                            }
                            .labelsHidden()
                            .disabled(busy || !running)
                        }
                    } label: { Text(verbatim: GatewayRules.tierLabel(tier)) }
                    if GatewayTierDraft.stale(value, offered: models, running: running), !draft.typing.contains(tier) {
                        Text(verbatim: stale).font(.caption2).foregroundStyle(Theme.danger)
                    }
                }
            }
        }
    }
}

private struct TiersCard: View {
    @ObservedObject var store: GatewayStore
    let info: GatewayInfo
    @StateObject private var state: TierState

    init(store: GatewayStore, info: GatewayInfo) {
        self.store = store
        self.info = info
        _state = StateObject(wrappedValue: TierState(info.tiers))
    }

    var body: some View {
        SettingsCard {
            CardHead("Tiers")
            VStack(alignment: .leading, spacing: 8) {
                Text("What answers each tier for Claude Code through this gateway (a runtime's own models: pin in runtimes.yaml wins). Any vendor per tier, or a group. An app that names a gateway model needs no tier.")
                    .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                TierPickerRows(draft: $state.draft, models: info.textModels, groups: info.groupNames.filter { info.textModels.contains($0) }, running: info.answers,
                               typed: info.editable, empty: String(localized: "Not set"),
                               stale: String(localized: "The gateway does not list this model now; calls on this tier may fail. Pick another one."),
                               busy: store.busy || !info.editable)
                HStack {
                    Spacer()
                    SmallButton("Save") { Task { await store.saveTiers(state.draft) } }
                        .disabled(store.busy || !info.editable || !state.draft.changed(from: info.tiers))
                }
                GatewayMessages(store: store, card: .tiers)
            }
            .settingsRow(vertical: 10)
        }
    }
}

// MARK: Speech

/// Plays a TTS test clip.
@MainActor
private final class ClipPlayer: ObservableObject {
    private var player: AVAudioPlayer?
    @Published private(set) var playing = false

    func play(base64: String) {
        guard let data = Data(base64Encoded: base64) else { return }
        #if !targetEnvironment(macCatalyst)
        try? AVAudioSession.sharedInstance().setCategory(.playback)
        #endif
        player = try? AVAudioPlayer(data: data)
        playing = player?.play() == true
    }
}

private struct SpeechCard: View {
    @ObservedObject var store: GatewaySpeechStore
    let editable: Bool
    let onAdd: (() -> Void)?
    @StateObject private var player = ClipPlayer()

    var body: some View {
        SettingsCard {
            CardHead("Speech")
            VStack(alignment: .leading, spacing: 10) {
                Text("Every provider that can recognise speech (ASR) or speak (TTS), in one list. For each, the first in its order answers; the others are tried after it when it fails.")
                    .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                if let info = store.info {
                    content(info)
                } else if let e = store.error {
                    Text("Couldn't load this: \(e)").font(.footnote).foregroundStyle(Theme.danger)
                } else {
                    ProgressView()
                }
            }
            .settingsRow(vertical: 10)
        }
    }

    @ViewBuilder private func content(_ info: GatewaySpeechInfo) -> some View {
        let lock = !editable || info.readOnly != nil || store.busy
        if let why = info.readOnly { Text("providers.yaml cannot be edited here: \(why)").font(.caption).foregroundStyle(Theme.danger) }
        if let p = info.problem { Text(verbatim: p).font(.caption).foregroundStyle(Theme.danger) }
        if info.nothing {
            HStack(spacing: 4) {
                Text("Nothing answers speech yet.").font(.footnote).foregroundStyle(.secondary)
                if let onAdd { Button("Add a provider that can do this", action: onAdd).font(.footnote) }
            }
        } else {
            ForEach(info.custom) { c in
                VStack(alignment: .leading, spacing: 3) {
                    HStack(spacing: 6) {
                        Text(verbatim: c.name).font(.subheadline.weight(.semibold))
                        chip(String(localized: "custom"))
                        chips(asr: c.serves.asr, tts: c.serves.tts, live: c.serves.live)
                    }
                    let note = [c.whereText, c.off].compactMap { $0 }.joined(separator: " · ")
                    if !note.isEmpty { Text(verbatim: note).font(.caption2).foregroundStyle(c.located == false || c.off != nil ? Theme.warning : Color.secondary) }
                    if c.testable == true { tests(asr: c.serves.asr, tts: c.serves.tts, custom: c.name, gateway: nil) }
                }
            }
            ForEach(info.speechProviders) { p in
                VStack(alignment: .leading, spacing: 3) {
                    HStack(spacing: 6) {
                        Text(verbatim: p.name).font(.subheadline.weight(.semibold))
                        if let l = p.label, l != p.name { Text(verbatim: l).font(.caption2).foregroundStyle(.secondary) }
                        chip(String(localized: "via the gateway"))
                        chips(asr: p.can(.asr), tts: p.can(.tts), live: nil)
                    }
                    tests(asr: p.can(.asr), tts: p.can(.tts), custom: nil, gateway: p.name)
                }
            }
            if let onAdd { Button("Add a provider that can do this", action: onAdd).font(.caption) }
        }
        ForEach(SpeechRole.allCases, id: \.self) { role in order(role, info: info, lock: lock) }
        if let live = info.live {
            Text(verbatim: "\(String(localized: "Live")): \(live.isEmpty ? String(localized: "nothing") : live.joined(separator: " → ")) · \(String(localized: "live conversation never goes through the gateway and is not changed here"))")
                .font(.caption2).foregroundStyle(.secondary)
        }
        if let after = store.after {
            VStack(alignment: .leading, spacing: 2) {
                Text("After saving").font(.caption2).foregroundStyle(.secondary)
                Text(verbatim: "ASR: \(after.asr.isEmpty ? String(localized: "nothing") : after.asr.joined(separator: " → "))").font(.caption2)
                Text(verbatim: "TTS: \(after.tts.isEmpty ? String(localized: "nothing") : after.tts.joined(separator: " → "))").font(.caption2)
            }
        }
        if editable, info.readOnly == nil {
            HStack {
                Spacer()
                SmallButton("Cancel") { store.cancel() }.disabled(store.busy || !store.changed)
                SmallButton("Save") { Task { await store.save() } }.disabled(store.busy || !store.changed || !store.draft.complete)
            }
        }
        if let s = store.status { Text(verbatim: s).font(.footnote).foregroundStyle(.secondary) }
        if let e = store.failure { Text(verbatim: e).font(.footnote).foregroundStyle(Theme.danger) }
        if !info.nothing { Text("Each test calls the provider once; a cloud vendor charges a little for it.").font(.caption2).foregroundStyle(.tertiary) }
        if let clip = store.clip {
            HStack(spacing: 8) {
                Button { player.play(base64: clip.audio) } label: { Label("Play", systemImage: "play.circle") }.font(.caption)
                Text("Spoken by \(clip.by) in \(Int(host: clip.ms, .towardZero)) ms.").font(.caption2).foregroundStyle(.secondary)
            }
        }
        if let h = store.heard { Text(verbatim: h).font(.footnote) }
        if let e = store.testError { Text(verbatim: e).font(.footnote).foregroundStyle(Theme.danger) }
        if info.exists == true { Text("Saved in \(info.file)").font(.caption2).foregroundStyle(.tertiary) }
    }

    private func chip(_ text: String) -> some View {
        Text(verbatim: text).font(.caption2).padding(.horizontal, 5).padding(.vertical, 1)
            .background(Theme.glass, in: Capsule())
    }

    private func chips(asr: Bool, tts: Bool, live: Bool?) -> some View {
        HStack(spacing: 4) {
            Text(verbatim: "\(asr ? "✓" : "✕") ASR").foregroundStyle(asr ? Theme.success : Color.secondary)
            Text(verbatim: "\(tts ? "✓" : "✕") TTS").foregroundStyle(tts ? Theme.success : Color.secondary)
            if let live { Text(verbatim: "\(live ? "✓" : "✕") \(String(localized: "Live"))").foregroundStyle(live ? Theme.success : Color.secondary) }
        }
        .font(.caption2)
    }

    private func tests(asr: Bool, tts: Bool, custom: String?, gateway: String?) -> some View {
        let name = custom ?? gateway ?? ""
        return HStack(spacing: 6) {
            if tts {
                SmallButton(verbatim: store.testing == "tts:\(name)" ? String(localized: "Testing…") : String(localized: "Test TTS")) {
                    Task {
                        await store.test(.tts, custom: custom, gateway: gateway)
                        if let c = store.clip, c.by == name { player.play(base64: c.audio) }
                    }
                }
                .disabled(store.testing != nil)
            }
            if asr {
                SmallButton(verbatim: store.testing == "asr:\(name)" ? String(localized: "Testing…") : String(localized: "Transcribe the clip")) {
                    Task { await store.test(.asr, custom: custom, gateway: gateway) }
                }
                .disabled(store.testing != nil || store.clip == nil)
            }
        }
        .overlay(alignment: .bottomLeading) { EmptyView() }
        .accessibilityHint(asr && store.clip == nil ? Text("Run a TTS test first: its clip is what gets transcribed.") : Text(verbatim: ""))
    }

    private func order(_ role: SpeechRole, info: GatewaySpeechInfo, lock: Bool) -> some View {
        let list = store.draft[role]
        let more = info.addable(role, to: store.draft)
        return VStack(alignment: .leading, spacing: 6) {
            Text(role == .asr ? "Speech to text (ASR)" : "Text to speech (TTS)").font(.caption.weight(.semibold))
            if list.isEmpty { Text("Nothing in this order: nothing answers it.").font(.caption2).foregroundStyle(.secondary) }
            ForEach(Array(list.enumerated()), id: \.element.key) { i, item in
                VStack(alignment: .leading, spacing: 4) {
                    HStack(spacing: 6) {
                        Text(verbatim: item.name).font(.caption.weight(.semibold))
                        Text(verbatim: [i == 0 ? String(localized: "answers first") : String(localized: "then"),
                                        { if case .gateway = item { return String(localized: "via the gateway") } else { return info.custom.contains { $0.name == item.name } ? String(localized: "custom") : nil } }()]
                            .compactMap { $0 }.joined(separator: " · "))
                            .font(.caption2).foregroundStyle(.secondary)
                        Spacer(minLength: 4)
                        if !lock {
                            Button { store.draft.move(role, i, by: -1) } label: { Image(systemName: "arrow.up") }.disabled(i == 0).accessibilityLabel(Text("Move up"))
                            Button { store.draft.move(role, i, by: 1) } label: { Image(systemName: "arrow.down") }.disabled(i == list.count - 1).accessibilityLabel(Text("Move down"))
                            Button { store.draft.remove(role, at: i) } label: { Image(systemName: "xmark") }.accessibilityLabel(Text("Take \(item.name) out of this order"))
                        }
                    }
                    .buttonStyle(.borderless).font(.caption)
                    if case .gateway(let gname, let model, let voice) = item {
                        if let p = info.gateway(gname) {
                            fields(role, i, p: p, model: model, voice: voice, lock: lock)
                        } else {
                            Text("This provider is no longer in the gateway; take it out of the order.").font(.caption2).foregroundStyle(Theme.warning)
                        }
                    }
                }
                .padding(6).background(Theme.glass, in: RoundedRectangle(cornerRadius: Theme.radiusSmall))
            }
            if !lock, !more.isEmpty {
                Menu {
                    ForEach(more, id: \.key) { m in Button(m.label) { store.draft[role].append(m.item) } }
                } label: { Label("Add a provider…", systemImage: "plus").font(.caption) }
            }
        }
    }

    @ViewBuilder private func fields(_ role: SpeechRole, _ i: Int, p: GatewayMediaProvider, model: String, voice: String?, lock: Bool) -> some View {
        let models = p.models(role)
        LabeledContent {
            if models.isEmpty {
                TextField(String(localized: "model id"), text: Binding(get: { model }, set: { store.draft.patch(role, i, model: $0.trimmingCharacters(in: .whitespaces), voices: p.voices) }))
                    .font(.caption).multilineTextAlignment(.trailing).textInputAutocapitalization(.never).autocorrectionDisabled().disabled(lock)
            } else {
                Picker("Model", selection: Binding(get: { model }, set: { store.draft.patch(role, i, model: $0, voices: p.voices) })) {
                    if !models.contains(model) { Text(verbatim: model).tag(model) }
                    ForEach(models, id: \.self) { Text(verbatim: $0).tag($0) }
                }
                .labelsHidden().disabled(lock)
            }
        } label: { Text("Model").font(.caption2).foregroundStyle(.secondary) }
        if role == .tts {
            let voices = p.voices[model] ?? []
            LabeledContent {
                if !voices.isEmpty, p.voicesOpen != true {
                    Picker("Default voice", selection: Binding(get: { voice ?? "" }, set: { store.draft.patch(role, i, voice: $0) })) {
                        if !(voices.contains(voice ?? "")) { Text(verbatim: voice ?? "").tag(voice ?? "") }
                        ForEach(voices, id: \.self) { Text(verbatim: $0).tag($0) }
                    }
                    .labelsHidden().disabled(lock)
                } else {
                    HStack(spacing: 4) {
                        TextField(String(localized: "voice name (optional)"), text: Binding(get: { voice ?? "" }, set: { store.draft.patch(role, i, voice: $0.trimmingCharacters(in: .whitespaces)) }))
                            .font(.caption).multilineTextAlignment(.trailing).textInputAutocapitalization(.never).autocorrectionDisabled().disabled(lock)
                        if !voices.isEmpty {
                            // The vendor's documented voices to pick from; any other id it has can be typed.
                            Menu {
                                ForEach(voices, id: \.self) { v in Button(v) { store.draft.patch(role, i, voice: v) } }
                            } label: { Image(systemName: "chevron.up.chevron.down") }.disabled(lock)
                        }
                    }
                }
            } label: { Text("Default voice").font(.caption2).foregroundStyle(.secondary) }
        }
    }
}

// MARK: Pictures

@MainActor
private final class ImageState: ObservableObject {
    @Published var model = ""
    /// A picture model id typed per provider.
    @Published var typed: [String: String] = [:]
}

/// The Pictures group: which providers can draw, their picture models (and adding one), and a test picture.
private struct ImageCard: View {
    @ObservedObject var store: GatewayStore
    let info: GatewayInfo
    @StateObject private var state = ImageState()

    var body: some View {
        let editable = info.editable
        let model = info.imageModels.contains(state.model) ? state.model : (info.imageModels.first ?? "")
        SettingsCard {
            CardHead("Pictures")
            VStack(alignment: .leading, spacing: 8) {
                Text("The picture models apps can name in a picture call (provider/model, or a group). Only a provider with an OpenAI-style base whose vendor has images/generations can draw.")
                    .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                ForEach(info.providers) { p in
                    VStack(alignment: .leading, spacing: 4) {
                        HStack(spacing: 6) {
                            Text(verbatim: p.name).font(.caption.weight(.semibold))
                            if p.serves(.image)?.ok == true {
                                Text("can draw (\(p.models.filter { p.kind(of: $0) == .image }.count) picture models)").font(.caption2).foregroundStyle(Theme.success)
                            } else {
                                Text(verbatim: p.serves(.image)?.reason ?? "").font(.caption2).foregroundStyle(.secondary)
                            }
                        }
                        if editable, p.serves(.image)?.ok == true {
                            ScrollView(.horizontal, showsIndicators: false) {
                                HStack(spacing: 6) {
                                    ForEach(p.imageOffer ?? [], id: \.self) { m in
                                        SmallButton(verbatim: "+ \(m)") { Task { await store.addImageModel(p, m) } }.disabled(store.busy)
                                    }
                                }
                            }
                            HStack(spacing: 6) {
                                let typed = (state.typed[p.name] ?? "").trimmingCharacters(in: .whitespaces)
                                TextField(String(localized: "Picture model id from the vendor's console"), text: Binding(get: { state.typed[p.name] ?? "" }, set: { state.typed[p.name] = $0 }))
                                    .font(.caption).textInputAutocapitalization(.never).autocorrectionDisabled()
                                    .padding(.horizontal, 8).padding(.vertical, 5)
                                    .background(Theme.glass, in: RoundedRectangle(cornerRadius: Theme.radiusSmall))
                                SmallButton("Add") {
                                    state.typed[p.name] = ""
                                    Task { await store.addImageModel(p, typed) }
                                }
                                .disabled(store.busy || typed.isEmpty || p.models.contains(typed))
                            }
                        }
                    }
                }
                if info.imageModels.isEmpty {
                    HStack(spacing: 4) {
                        Text("No picture model yet: add one to a provider that can draw above, or add a provider that can draw.").font(.caption2).foregroundStyle(.secondary)
                    }
                    if editable { Button("Add a provider that can do this") { store.adding = true }.font(.caption) }
                }
                if let old = info.tiers["image"] {
                    Text("gateway.yaml still has a picture tier (\(old)). It is ignored: an app's picture call names its picture model.").font(.caption2).foregroundStyle(Theme.warning)
                }
                GatewayMessages(store: store, card: .image)
                if !info.imageModels.isEmpty {
                    LabeledContent {
                        Picker("Test with", selection: Binding(get: { model }, set: { state.model = $0 })) {
                            ForEach(info.imageModels, id: \.self) { m in
                                Text(verbatim: info.groups[m] != nil ? String(localized: "\(m) (routing group)") : m).tag(m)
                            }
                        }
                        .labelsHidden().disabled(store.drawing)
                    } label: { Text("Test with").font(.caption) }
                    HStack {
                        Spacer()
                        SmallButton(verbatim: store.drawing ? String(localized: "Testing…") : String(localized: "Make a test picture")) { Task { await store.testImage(model) } }
                            .disabled(store.drawing || model.isEmpty)
                    }
                }
                Text("Makes one small picture at the vendor, which costs a little there.").font(.caption2).foregroundStyle(.tertiary)
                if let pic = store.picture, let image = UIImage(data: pic.data) {
                    Image(uiImage: image).resizable().scaledToFit().frame(maxHeight: 180)
                        .clipShape(RoundedRectangle(cornerRadius: Theme.radiusSmall))
                        .accessibilityLabel(Text("Test picture"))
                    Text("Made by \(pic.served ?? model) in \(Int(host: pic.ms, .towardZero)) ms.").font(.caption2).foregroundStyle(.secondary)
                }
                if let e = store.pictureError { Text(verbatim: e).font(.footnote).foregroundStyle(Theme.danger) }
                Text("A vendor that answers with a link instead of the picture: ai-space fetches it only over https from a public address, at most 20 MB within 30 s, and only if it is an image.")
                    .font(.caption2).foregroundStyle(.tertiary).fixedSize(horizontal: false, vertical: true)
            }
            .settingsRow(vertical: 10)
        }
    }
}

// MARK: magpie

private struct MagpieCard: View {
    @ObservedObject var store: MagpieStore
    let magpie: MagpieInfo

    var body: some View {
        SettingsCard {
            CardHead(verbatim: "magpie")
            VStack(alignment: .leading, spacing: 8) {
                Text(verbatim: magpie.line).font(.footnote).foregroundStyle(magpie.state == .up || (magpie.state == .used && magpie.running) ? Theme.text : Color.secondary)
                if magpie.state == .used {
                    ForEach(magpie.pins) { pins in
                        MagpiePickers(store: store, magpie: magpie, pins: pins).id("\(pins.runtime):\(GatewayViewsKey.tiers(pins.models))")
                    }
                } else if magpie.state == .up {
                    MagpiePickers(store: store, magpie: magpie, pins: nil)
                    Text(magpie.adds == "claude-code"
                         ? "Claude Code runs through magpie: chat, agent tasks and answers, with tools. A tier left on Claude Code's default uses the CLI's own model for it."
                         : "Without Claude Code here, magpie answers apps' calls only (no chat or agent tasks). Install Claude Code for those.")
                        .font(.caption2).foregroundStyle(.secondary)
                }
                if let s = store.status { Text(verbatim: s).font(.footnote).foregroundStyle(.secondary) }
                if let e = store.saveError { Text(verbatim: e).font(.footnote).foregroundStyle(Theme.danger) }
            }
            .settingsRow(vertical: 10)
        }
    }
}

/// magpie's pickers: a runtime's saved pins, or what adding magpie writes, starting from the suggested groups.
private struct MagpiePickers: View {
    @ObservedObject var store: MagpieStore
    let magpie: MagpieInfo
    let pins: GatewayPins?
    @StateObject private var state: TierState

    init(store: MagpieStore, magpie: MagpieInfo, pins: GatewayPins?) {
        self.store = store
        self.magpie = magpie
        self.pins = pins
        _state = StateObject(wrappedValue: TierState(pins?.models ?? magpie.suggested))
    }

    var body: some View {
        let claude = (pins?.kind ?? magpie.adds) == "claude-code"
        let start = pins?.models ?? magpie.suggested
        VStack(alignment: .leading, spacing: 6) {
            if let pins {
                Text(verbatim: String(localized: "Runtime \(pins.runtime)") + (pins.loaded == false ? " · " + String(localized: "Added. Restart ai-space to offer it.") : ""))
                    .font(.caption.weight(.semibold))
            }
            TierPickerRows(draft: $state.draft, models: magpie.models, groups: magpie.groups, running: magpie.running, typed: false,
                           empty: claude ? String(localized: "Claude Code's default") : String(localized: "Not set"),
                           stale: String(localized: "magpie no longer lists this model; calls on this tier may fail. Pick another one."), busy: store.busy)
            HStack {
                Spacer()
                if let pins {
                    SmallButton("Save") { Task { await store.save(pins.runtime, state.draft) } }
                        .disabled(store.busy || !magpie.running || !state.draft.changed(from: start) || (!claude && state.draft.none))
                } else {
                    SmallButton("Add as a runtime") { Task { await store.add(state.draft) } }
                        .disabled(store.busy || !magpie.running || (!claude && state.draft.none))
                }
            }
        }
    }
}
