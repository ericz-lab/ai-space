import SwiftUI

/// Native command results. Catalogue matching is immediate; structured commands use the shared resolver.
struct OmniboxView: View {
    @ObservedObject var model: AppModel
    @Binding var query: String
    let connection: Connection
    @ObservedObject var loader: CatalogueLoader
    @ObservedObject var store: OmniboxStore
    let submit: Int
    @State private var selection: ShortcutForm?
    @State private var chatError: String?
    @State private var pendingLink: String?
    /// Set for a moment after a result was copied, so its row can say so.
    @State private var copied: UUID?

    private var resolution: ShortcutResolution? { store.resolvedText == query ? store.resolution : nil }
    /// The model's guess for this text, unless an agent row above already names the same intent.
    private var guess: ShortcutInterpretation? {
        guard store.guessedText == query, let g = store.guess, g.shown(beside: resolution?.agentIntents ?? []) else { return nil }
        return g
    }
    /// A calculation or conversion is the box's own answer: no "reading with a model" line beside it.
    private var showsGuessing: Bool {
        store.guessing && !(resolution?.intents.first.map { $0.kind == "calc" || $0.kind == "convert" } ?? false)
    }
    private var entries: [CatalogueEntry] {
        guard let c = loader.catalogue else { return [] }
        return Array(OmniboxRules.rank(query, (c.entries + c.builtinTiles + builtinEntries)).prefix(6))
    }
    private var builtinPages: [(String, String, String, HubPage)] {
        // Orders, Inbox, Terminal, Remote Desktop, the App Store and Shortcuts are the built-in tiles (Catalogue.builtinTiles).
        [("tasks", "Tasks", "任务", .tasks),
         ("model-usage", "Model Usage", "模型用量", .modelUsage), ("app-usage", "App Usage", "应用使用情况", .appUsage),
         ("app-models", "App Models", "应用模型", .appModels), ("events", "Events", "事件", .events),
         ("packages", "Packages", "应用包", .packages)]
    }
    private var builtinEntries: [CatalogueEntry] {
        builtinPages.map { id, title, zh, _ in
            CatalogueEntry(kind: .app, ref: "builtin/" + id, title: title, i18n: ["zh": LocalizedText(title: zh)], reach: .link)
        }
    }
    private func openEntry(_ entry: CatalogueEntry) {
        if let id = entry.builtinID, Screens.drawnBuiltins.contains(id) { model.openBuiltin(id) }
        else if let builtin = builtinPages.first(where: { "builtin/" + $0.0 == entry.ref }) { model.hubPage = builtin.3 }
        else { model.open(entry) }
        query = ""
    }
    private var strong: [ShortcutIntent] { resolution?.intents.filter { $0.kind != "action" || $0.strong == true } ?? [] }
    private var loose: [ShortcutIntent] { Array((resolution?.intents.filter { $0.kind == "action" && $0.strong != true } ?? []).prefix(3)) }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            if !query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                if resolution?.ambiguous == true { Text("Choose an action").font(.subheadline).foregroundStyle(Theme.text.opacity(0.7)) }
                // The server returns mutually exclusive agent/action candidates.
                ForEach(resolution?.agentIntents ?? []) { intent in
                    Button { ask(intent) } label: {
                        row(intent.title, detail: intent.reason, icon: "sparkles")
                    }.disabled(!intent.available)
                }
                ForEach(strong) { intent in actionRow(intent) }
                if resolution?.agentIntents.isEmpty != false {
                    ForEach(entries) { entry in
                        Button { openEntry(entry) } label: {
                            row(entry.displayTitle(), detail: entry.peer, icon: entry.kind == .agent ? "person.crop.circle" : "square.grid.2x2")
                        }
                    }
                }
                ForEach(loose) { intent in actionRow(intent) }
                // The model's reading comes last, above the question, and never takes Return.
                if showsGuessing {
                    HStack(spacing: 10) {
                        ProgressView().controlSize(.small)
                        Text("Reading the sentence with a model…").font(.footnote).foregroundStyle(Theme.text.opacity(0.7))
                    }
                    .padding(.horizontal, 12).padding(.vertical, 4)
                }
                if let guess { guessRow(guess) }
                Button { ask(nil) } label: { Label("Ask Space Assistant", systemImage: "sparkles").frame(maxWidth: .infinity, alignment: .leading) }
                    .padding(12).background(Theme.solid, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
                if let error = store.error { Text(verbatim: error).foregroundStyle(Theme.danger).font(.footnote).padding(.horizontal, 12) }
                if let chatError { Text(verbatim: chatError).foregroundStyle(Theme.danger).font(.footnote).padding(.horizontal, 12) }
            }
        }
        .buttonStyle(.plain)
        .task(id: query) { await store.resolve(query) }
        .task(id: query) { await store.interpret(query) }
        .onChange(of: submit) { _, _ in activateDefault() }
        .sheet(item: $selection, onDismiss: openPendingLink) { form in
            ShortcutActionSheet(api: store.api, action: form.action, args: form.args, autoRun: form.autoRun, open: open,
                                openTasks: { model.hubPage = .tasks })
        }
    }

    /// An arithmetic result's icon: a calculator, as on the panel.
    private static let calculator = "plus.forwardslash.minus"

    private func row(_ title: String, detail: String?, icon: String) -> some View {
        HStack(spacing: 12) {
            Image(systemName: icon).foregroundStyle(Theme.accent)
            VStack(alignment: .leading, spacing: 4) {
                Text(verbatim: title)
                if let detail, !detail.isEmpty { Text(verbatim: detail).font(.caption).foregroundStyle(Theme.text.opacity(0.7)) }
            }
            Spacer(minLength: 0)
        }.padding(12).frame(maxWidth: .infinity, alignment: .leading).background(Theme.solid, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
    }
    /// The model's suggestion: an action's form filled in (even a complete read waits for its
    /// button), or an agent asked with the sentence as typed.
    @ViewBuilder private func guessRow(_ guess: ShortcutInterpretation) -> some View {
        switch guess {
        case .action(let key, let action, let args):
            Button { selection = ShortcutForm(id: key, action: action, args: args, autoRun: false) } label: {
                row(action.displayTitle, detail: String(localized: "Model suggestion · fills the form"), icon: "wand.and.stars")
            }.disabled(!action.available)
        case .agent(let intent):
            Button { ask(intent) } label: {
                row(intent.title, detail: String(localized: "Model suggestion · ask agent"), icon: "wand.and.stars")
            }.disabled(!intent.available)
        }
    }
    private func form(_ intent: ShortcutIntent) -> ShortcutForm? {
        intent.action.map { ShortcutForm(id: intent.key, action: $0, args: intent.args ?? [:], autoRun: true) }
    }
    @ViewBuilder private func actionRow(_ intent: ShortcutIntent) -> some View {
        Button {
            if intent.kind == "calc" { copy(store.preview?.text) }
            else { selection = form(intent) }
        } label: {
            if (intent.kind == "calc" || intent.kind == "convert"), let preview = store.preview {
                HStack(alignment: .top, spacing: 12) {
                    if intent.kind == "calc" { Image(systemName: Self.calculator).foregroundStyle(Theme.accent).padding(.top, 3) }
                    ShortcutResultView(result: preview, open: open)
                    if intent.kind == "calc", copied != nil {
                        Label("Copied", systemImage: "checkmark").font(.caption.weight(.semibold)).foregroundStyle(Theme.accent)
                            .padding(.top, 3).transition(.opacity)
                    }
                }
                .padding(12).background(Theme.solid, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
            } else {
                row(intent.action?.displayTitle ?? intent.expression ?? "", detail: intent.action?.reason ?? intent.action?.peer,
                    icon: intent.kind == "calc" ? Self.calculator : intent.action?.effect == "write" ? "plus.circle" : "bolt.circle")
            }
        }.disabled(intent.action?.available == false)
    }
    private func activateDefault() {
        guard !query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
        guard resolution != nil else {
            if !store.resolving, OmniboxRules.opensByDefault(query, entries.first), let entry = entries.first { openEntry(entry) }
            return
        }
        guard resolution?.ambiguous != true else { return }
        if let agent = resolution?.agentIntents.first { if agent.available { ask(agent) }; return }
        if let intent = strong.first {
            if intent.action?.available == false { return }
            if intent.kind == "calc" { copy(store.preview?.text) }
            else { selection = form(intent) }
        } else if OmniboxRules.opensByDefault(query, entries.first), let entry = entries.first { openEntry(entry) }
        else { ask(nil) }
    }
    /// Copies a result and says so in its row for a moment.
    private func copy(_ value: String?) {
        guard let value, !value.isEmpty else { return }
        UIPasteboard.general.string = value
        let mark = UUID()
        withAnimation { copied = mark }
        Task { @MainActor in
            try? await Task.sleep(for: .seconds(1.5))
            if copied == mark { withAnimation { copied = nil } }
        }
    }
    private func ask(_ intent: ShortcutAgentIntent?) {
        let agent = intent?.agent ?? "space/assistant"
        guard let base = ChatRoute.base(ref: agent, peer: nil) else { return }
        let chat = model.chat(for: connection, base: base)
        guard !chat.isRunning else { chatError = String(localized: "This agent is still replying. Open its chat to continue."); return }
        chat.newChat()
        // The question goes as it is: what is being written in that chat, and its pictures, stay.
        chat.send(text: query, intentID: intent?.id, timezone: TimeZone.current.identifier)
        model.hubPage = .chat(agent: "agent:\(agent)")
        query = ""
    }
    private func openPendingLink() {
        guard let link = pendingLink else { return }
        pendingLink = nil
        open(link)
    }
    private func open(_ link: String) {
        if selection != nil {
            pendingLink = link
            selection = nil
            return
        }
        guard let url = URL(string: link, relativeTo: connection.url)?.absoluteURL, ["http", "https"].contains(url.scheme?.lowercased() ?? "") else { return }
        model.open(url, title: String(localized: "Result"), key: "shortcut:\(url.absoluteString)", in: connection)
    }
}

/// An action's form opened from a row: the action, what the sentence (or the model) filled, and
/// whether a complete read runs at once.
struct ShortcutForm: Identifiable {
    var id: String
    var action: ShortcutAction
    var args: [String: JSONValue]
    var autoRun: Bool
}

/// One action's form, its run and its result, shared by universal search and the Shortcuts page
/// (src/web/ActionRunner.tsx): a read runs on its button, a write on Create, a task on Run.
struct ShortcutActionSheet: View {
    @StateObject private var execution: ShortcutExecution
    @Environment(\.dismiss) private var dismiss
    let open: (String) -> Void
    let autoRun: Bool
    let openTasks: (() -> Void)?
    /// Told when a run starts and when it ends, so a list of runs beside the form can catch up.
    let onRun: (() -> Void)?
    init(api: SpaceAPI, action: ShortcutAction, args: [String: JSONValue], autoRun: Bool = true, open: @escaping (String) -> Void,
         openTasks: (() -> Void)? = nil, onRun: (() -> Void)? = nil) {
        _execution = StateObject(wrappedValue: ShortcutExecution(api: api, action: action, args: args))
        self.open = open
        self.autoRun = autoRun
        self.openTasks = openTasks
        self.onRun = onRun
    }
    var body: some View {
        NavigationStack {
            Form {
                if let action = execution.action {
                    if let description = action.displayDescription, !description.isEmpty {
                        Text(verbatim: description).font(.subheadline).foregroundStyle(.secondary)
                    }
                    if !action.available {
                        Text("Not available: \(action.reason ?? "")").foregroundStyle(.secondary)
                    }
                    if !action.inputs.isEmpty {
                        Section {
                            ForEach(action.inputs) { input in field(input, action: action) }
                        } footer: {
                            if let meta = meta(action) { Text(verbatim: meta) }
                        }.disabled(execution.busy || execution.hasSubmitted)
                    } else if let meta = meta(action) {
                        Text(verbatim: meta).font(.footnote).foregroundStyle(.secondary)
                    }
                    if execution.run == nil {
                        Button(LocalizedStringKey(execution.hasSubmitted ? "Retry" : action.effect == "write" ? "Create" : action.effect == "run" ? "Run" : "Show Result")) { execution.submit() }
                            .disabled(!execution.canSubmit)
                    } else if execution.run?.status != "running", !execution.busy {
                        // A write or a task that went through is not offered again from the same form: New starts over.
                        Button("New") { execution.reset() }
                    }
                    ShortcutExecutionView(execution: execution, open: open, openTasks: openTasks.map { go in { dismiss(); go() } })
                }
            }
            .navigationTitle(execution.action?.displayTitle ?? "")
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } } }
            .task {
                if autoRun, execution.action?.effect == "read", execution.canSubmit { execution.submit() }
            }
            .onChange(of: "\(execution.run?.id ?? -1)/\(execution.run?.status ?? "")") { _, _ in onRun?() }
        }
    }
    /// Where a write goes and the zone relative dates read in, before anything is submitted.
    private func meta(_ action: ShortcutAction) -> String? {
        var parts: [String] = []
        if action.effect == "write", let app = action.app {
            parts.append(String(localized: "Goes to \(action.peer.map { "\(app) · \($0)" } ?? app)"))
        }
        if action.inputs.contains(where: { ["date", "time", "period"].contains($0.type) }) {
            parts.append(String(localized: "Time zone \(execution.timezone)"))
        }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }
    private func binding(_ name: String) -> Binding<String> {
        Binding(get: { execution.values[name] ?? "" }, set: { execution.values[name] = $0 })
    }
    @ViewBuilder private func field(_ input: ShortcutAction.Input, action: ShortcutAction) -> some View {
        let label = action.label(input)
        if input.type == "choice" || input.type == "task" {
            Picker(selection: binding(input.name)) {
                Text("Choose…").tag("")
                ForEach(input.options ?? [], id: \.value) { option in
                    Text(verbatim: action.translation?.options?[option.value] ?? option.label).tag(option.value)
                }
            } label: { Text(verbatim: label) }
        } else if input.type == "date" || input.type == "time" {
            VStack(alignment: .leading) {
                TextField(label, text: binding(input.name)).autocorrectionDisabled().textInputAutocapitalization(.never)
                DatePicker(selection: calendarBinding(input), displayedComponents: input.type == "date" ? [.date] : [.hourAndMinute]) {
                    Text(LocalizedStringKey(input.type == "date" ? "Choose Date" : "Choose Time"))
                }.environment(\.timeZone, TimeZone(identifier: execution.timezone) ?? .current)
            }
        } else {
            TextField(label, text: binding(input.name), axis: input.type == "text" ? .vertical : .horizontal)
                .keyboardType(input.type == "number" ? .numbersAndPunctuation : .default)
                .autocorrectionDisabled(input.type != "text")
            if input.type == "period" { Text("Use today, this-week, or YYYY-MM-DD..YYYY-MM-DD").font(.caption).foregroundStyle(.secondary) }
        }
    }
    private func calendarBinding(_ input: ShortcutAction.Input) -> Binding<Date> {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.calendar = Calendar(identifier: .gregorian)
        formatter.timeZone = TimeZone(identifier: execution.timezone)
        formatter.dateFormat = input.type == "date" ? "yyyy-MM-dd" : "HH:mm"
        return Binding(get: {
            let value = execution.values[input.name] ?? ""
            if input.type == "date", ["today", "tomorrow", "yesterday"].contains(value) {
                var calendar = Calendar(identifier: .gregorian); calendar.timeZone = formatter.timeZone
                return calendar.date(byAdding: .day, value: value == "tomorrow" ? 1 : value == "yesterday" ? -1 : 0, to: Date()) ?? Date()
            }
            return formatter.date(from: value) ?? Date()
        }, set: { execution.values[input.name] = formatter.string(from: $0) })
    }
}

/// A run's card (src/web/ActionRunner.tsx `RunCard`): its state, its result, why it failed and,
/// where it may be sent again, Retry.
struct ShortcutExecutionView: View {
    @ObservedObject var execution: ShortcutExecution
    let open: (String) -> Void
    var openTasks: (() -> Void)? = nil
    var body: some View {
        if execution.busy || execution.run?.status == "running" { ProgressView() }
        if let run = execution.run {
            Text(LocalizedStringKey(run.status == "ok" ? "Completed" : run.status == "running" ? "Running…" : run.status == "unknown" ? "Outcome unknown; check the app before trying again." : "Failed"))
            if let result = run.result { ShortcutResultView(result: result, open: open, copyable: true, openTasks: openTasks, timezone: run.timezone) }
            if run.status == "unknown" {
                let app = execution.action?.app ?? run.action?.split(separator: "/").first.map(String.init) ?? ""
                VStack(alignment: .leading, spacing: 4) {
                    Text("The answer was lost, so \(app) may have created it.").foregroundStyle(Theme.danger)
                    if execution.action?.idempotent == true {
                        Text("It recognises a repeated request, so retrying will not create a second one.").font(.footnote).foregroundStyle(.secondary)
                    }
                }
            }
            if let error = run.error, !(run.result?.kind == "task" && run.result?.error != nil) {
                Text(verbatim: error).foregroundStyle(run.status == "unknown" ? Color.secondary : Theme.danger).font(run.status == "unknown" ? .caption : .body)
            }
            if execution.canRetry { Button("Retry") { execution.retry() } }
        }
        if let error = execution.error { Text(verbatim: error).foregroundStyle(Theme.danger) }
    }
}

/// A result card: a value, a creation receipt, a list, or a task's run (src/web/ActionRunner.tsx `Result`).
struct ShortcutResultView: View {
    let result: ShortcutResult
    let open: (String) -> Void
    /// A value card offers Copy; the search's live preview is copied by its own row instead.
    var copyable = false
    var openTasks: (() -> Void)? = nil
    /// The zone the run was read in: times show in it.
    var timezone: String? = nil
    @StateObject private var copied = CopiedMark()

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            switch result.kind {
            case "value":
                HStack(alignment: .firstTextBaseline) {
                    Text(verbatim: result.text ?? result.value?.compact ?? "").font(.title3).textSelection(.enabled)
                    Spacer(minLength: 8)
                    if copyable {
                        Button(copied.on ? "Copied" : "Copy") { copied.copy(result.value?.compact ?? result.text ?? "") }
                            .buttonStyle(.borderless).font(.subheadline)
                    }
                }
                if let detail = result.detail { Text(verbatim: detail).font(.subheadline) }
                let meta = [result.source.map { String(localized: "Source: \($0)") }, result.asOf.flatMap(Times.parse).map { String(localized: "as of \(when($0))") },
                            result.stale == true ? String(localized: "cached quote, the provider could not refresh it") : nil].compactMap { $0 }
                if !meta.isEmpty { Text(verbatim: meta.joined(separator: " · ")).font(.caption).foregroundStyle(.secondary) }
            case "receipt":
                Text("Created").font(.headline)
                ForEach(Array((result.items ?? []).enumerated()), id: \.offset) { _, item in
                    VStack(alignment: .leading, spacing: 2) {
                        title(item)
                        Text(verbatim: ["#\(item.id ?? "")", item.detail].compactMap { $0 }.joined(separator: " · ")).font(.caption).foregroundStyle(.secondary)
                    }
                }
            case "task":
                HStack(spacing: 8) {
                    Text(verbatim: result.task ?? "").font(.headline)
                    if let status = result.status { RunBadge(status: status) }
                }
                let meta = [result.startedAt.flatMap(Times.parse).map(when), result.runId.map { String(localized: "run #\($0)") }].compactMap { $0 }
                if !meta.isEmpty { Text(verbatim: meta.joined(separator: " · ")).font(.caption).foregroundStyle(.secondary) }
                if let openTasks { Button("Open Tasks", action: openTasks).buttonStyle(.borderless) }
                if let error = result.error { Text(verbatim: error).foregroundStyle(Theme.danger) }
                if let output = result.output, !output.isEmpty {
                    Text(verbatim: output).font(.caption.monospaced()).textSelection(.enabled).lineLimit(30)
                }
            default:
                if result.kind == "list", (result.items ?? []).isEmpty { Text("Nothing found.").foregroundStyle(.secondary) }
                ForEach(Array((result.items ?? []).enumerated()), id: \.offset) { _, item in
                    VStack(alignment: .leading, spacing: 3) {
                        // A wall clock from another zone says which; an all-day date has none.
                        let at = item.at.flatMap(Times.parse).map(when)
                            ?? [item.date, item.time, item.time != nil && item.timezone != zone ? item.timezone : nil].compactMap { $0 }.joined(separator: " ")
                        if !at.isEmpty { Text(verbatim: at).font(.caption).foregroundStyle(.secondary) }
                        title(item)
                        let meta = [item.tag, item.source].compactMap { $0 }.joined(separator: " · ")
                        if !meta.isEmpty { Text(verbatim: meta).font(.caption).foregroundStyle(.secondary) }
                        if let detail = item.detail { Text(verbatim: detail).font(.subheadline) }
                    }
                }
                if let at = result.asOf.flatMap(Times.parse) { Text("as of \(when(at))").font(.caption).foregroundStyle(.secondary) }
            }
        }.frame(maxWidth: .infinity, alignment: .leading)
    }

    private var zone: String { timezone ?? TimeZone.current.identifier }

    private func when(_ date: Date) -> String {
        var style = Date.FormatStyle(date: .abbreviated, time: .shortened)
        style.timeZone = TimeZone(identifier: zone) ?? .current
        return date.formatted(style)
    }

    @ViewBuilder private func title(_ item: ShortcutResult.Item) -> some View {
        if let url = item.url { Button { open(url) } label: { Text(verbatim: item.title).multilineTextAlignment(.leading) }.buttonStyle(.borderless) }
        else { Text(verbatim: item.title) }
    }
}

/// "Copied" for a moment after Copy.
@MainActor
final class CopiedMark: ObservableObject {
    @Published private(set) var on = false
    private var mark = 0

    func copy(_ text: String) {
        UIPasteboard.general.string = text
        mark += 1
        let m = mark
        on = true
        Task { @MainActor in
            try? await Task.sleep(nanoseconds: 1_200_000_000)
            if m == mark { on = false }
        }
    }
}

/// A run's state as a small label: Running, Done, Failed, Unknown.
struct RunBadge: View {
    let status: String

    var body: some View {
        Text(LocalizedStringKey(text)).font(.caption2.weight(.semibold)).foregroundStyle(color)
            .padding(.horizontal, 7).padding(.vertical, 2)
            .background(color.opacity(0.14), in: Capsule())
    }

    private var text: String {
        switch status {
        case "running": return "run.running"
        case "ok": return "run.ok"
        case "error": return "run.error"
        default: return "run.unknown"
        }
    }

    private var color: Color {
        switch status {
        case "running": return Theme.accent
        case "ok": return Theme.success
        case "error": return Theme.danger
        default: return Theme.warning
        }
    }
}
