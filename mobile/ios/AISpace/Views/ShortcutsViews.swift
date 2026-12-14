import SwiftUI

/// The Shortcuts page (docs/shortcuts.md#user-experience, src/web/Shortcuts.tsx): the actions that
/// can run, with a search; an action's form and result, the same sheet universal search opens; and
/// the recent runs with their state, their result cards and Retry. A run keeps going on the Space
/// when the page closes, and is listed here when it opens again.
struct ShortcutsPage: View {
    @ObservedObject var model: AppModel
    let connection: Connection
    @StateObject private var store: ShortcutsStore
    @Environment(\.scenePhase) private var phase

    init(model: AppModel, connection: Connection, api: SpaceAPI) {
        self.model = model
        self.connection = connection
        _store = StateObject(wrappedValue: ShortcutsStore(api: api))
    }

    var body: some View {
        List {
            Group {
                Section {
                    Text("Actions the command box runs: calculate, convert, query apps, create, run tasks.")
                        .font(.subheadline).foregroundStyle(.secondary)
                    if store.error != nil || store.actions == nil { HubNotice(store: store) }
                }
                if store.actions != nil {
                    let shown = store.shown
                    Section {
                        if shown.isEmpty {
                            Text(store.query.trimmingCharacters(in: .whitespaces).isEmpty ? "No actions here yet. Apps add theirs when they are installed." : "No action matches.")
                                .foregroundStyle(.secondary)
                        }
                        ForEach(shown, id: \.key) { action in
                            Button { store.toggle(action.key) } label: { ActionRow(action: action) }
                                .buttonStyle(.plain)
                        }
                    } header: {
                        Text("Actions")
                    }
                    Section {
                        if store.runs.isEmpty { Text("Nothing run yet.").foregroundStyle(.secondary) }
                        ForEach(store.runs) { run in RecentRun(store: store, run: run, open: open, openTasks: openTasks) }
                    } header: {
                        Text("Recent runs")
                    }
                }
            }
            .hubRows()
        }
        .navigationTitle(Text("Shortcuts"))
        .searchable(text: $store.query, prompt: Text("Find an action"))
        .refreshable { await store.refresh() }
        .task {
            await store.refresh()
            #if DEBUG
            DebugLaunch.applyShortcuts(to: store)
            #endif
        }
        // The recent runs are followed while the page itself is on show: not under an action's form.
        .task(id: phase == .active && store.current == nil) {
            guard phase == .active, store.current == nil else { return }
            await store.follow()
        }
        .sheet(isPresented: Binding(get: { store.current != nil }, set: { if !$0 { store.selected = nil } })) {
            if let action = store.current {
                ShortcutActionSheet(api: store.api, action: action, args: [:], autoRun: false, open: open,
                                    openTasks: openTasks, onRun: { Task { await store.loadRuns() } })
            }
        }
        .navigationDestination(isPresented: $store.showingTasks) {
            TasksPage(api: store.api, icons: model.icons(for: connection))
        }
    }

    /// A result's link: the app's page over the Space, after the page's cover.
    private func open(_ link: String) {
        guard let url = URL(string: link, relativeTo: connection.url)?.absoluteURL, ["http", "https"].contains(url.scheme?.lowercased() ?? "") else { return }
        store.selected = nil
        model.hubPage = nil
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.45) {
            model.open(url, title: String(localized: "Result"), key: "shortcut:\(url.absoluteString)", in: connection)
        }
    }

    /// The link to Tasks, one level in.
    private func openTasks() {
        store.selected = nil
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.35) { store.showingTasks = true }
    }
}

/// One action of the catalogue: its title, where it comes from, what it does to the world.
private struct ActionRow: View {
    let action: ShortcutAction

    var body: some View {
        HStack(spacing: 12) {
            Image(systemName: action.effect == "write" ? "plus.circle" : action.effect == "run" ? "play.circle" : "bolt.circle")
                .font(.title3).foregroundStyle(Theme.accent).frame(width: 28)
            VStack(alignment: .leading, spacing: 3) {
                Text(verbatim: action.displayTitle).foregroundStyle(Theme.text)
                Text(verbatim: sub).font(.caption).foregroundStyle(.secondary).lineLimit(1)
                if let d = action.displayDescription, !d.isEmpty {
                    Text(verbatim: d).font(.caption).foregroundStyle(.secondary).lineLimit(2)
                }
            }
            Spacer(minLength: 0)
            Image(systemName: "chevron.right").font(.caption.weight(.semibold)).foregroundStyle(.tertiary)
        }
        .padding(.vertical, 2)
        .contentShape(Rectangle())
    }

    private var sub: String {
        var parts = [action.builtin == true ? String(localized: "Built in") : (action.app ?? "")]
        if let peer = action.peer { parts.append(peer) }
        if action.effect == "write" { parts.append(String(localized: "creates")) }
        if action.effect == "run" { parts.append(String(localized: "runs a task")) }
        return parts.filter { !$0.isEmpty }.joined(separator: " · ")
    }
}

/// A run of the recent list: its state, title, what it was run with and when; opened, its card.
private struct RecentRun: View {
    @ObservedObject var store: ShortcutsStore
    let run: ShortcutRun
    let open: (String) -> Void
    let openTasks: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Button { store.openRun = store.openRun == run.id ? nil : run.id } label: {
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    RunBadge(status: run.status)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(verbatim: store.title(run)).foregroundStyle(Theme.text).lineLimit(1)
                        let summary = ShortcutsRules.summary(run)
                        if !summary.isEmpty { Text(verbatim: summary).font(.caption).foregroundStyle(.secondary).lineLimit(1) }
                    }
                    Spacer(minLength: 6)
                    if let at = Times.parse(run.createdAt) {
                        Text(verbatim: Times.ago(at)).font(.caption).foregroundStyle(.secondary).lineLimit(1).layoutPriority(1)
                    }
                    Image(systemName: store.openRun == run.id ? "chevron.up" : "chevron.down").font(.caption2.weight(.semibold)).foregroundStyle(.tertiary)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            if store.openRun == run.id {
                VStack(alignment: .leading, spacing: 8) {
                    ShortcutExecutionView(execution: store.card(run), open: open, openTasks: openTasks)
                }
                .font(.subheadline)
                .buttonStyle(.borderless)
                .padding(.leading, 4)
            }
        }
        .padding(.vertical, 2)
    }
}
