import SwiftUI

/// The launcher, in the two parts the panel has (docs/panel.md#screens). Without a screen it is
/// the Home page: the library of every app, agent and widget of the Space, with one search.
/// With one it is that screen, a page of its own between Home and Settings. Panel 1 has
/// the command box at its top: a swipe moves between the pages and a long press on the screen brings up its actions.
/// The screens are this phone's (ScreenStore): copied from the panel once, then changed here
/// without touching the Space.
struct HomeView: View {
    @ObservedObject var model: AppModel
    let connection: Connection
    @ObservedObject var loader: CatalogueLoader
    let icons: IconStore
    @ObservedObject var store: ScreenStore
    /// The screen to show, by id; nil for the library.
    var screenID: String?
    @FocusState private var searchFocused: Bool
    @State private var commandText = ""
    @State private var searchSubmit = 0
    @State private var searchVoiceBusy = false

    private var screens: [PanelScreen] { store.screens(connection.id) }

    var body: some View {
        Group {
            if let screenID {
                page(longPress: { model.showingScreenMenu = true }) { layout in
                    if screenID == screens.first?.id {
                        OmniboxField(query: $commandText, api: loader.api, store: model.omnibox(for: connection), voiceBusy: $searchVoiceBusy, focused: $searchFocused, submit: { searchSubmit += 1 })
                            .anchorPreference(key: OmniboxFieldBounds.self, value: .bounds) { $0 }
                    }
                    // A Space with no catalog app on it: the App Store, one tap away (the panel's first-use card).
                    if screenID == screens.first?.id, loader.catalogue != nil {
                        StoreWelcomeCard(welcome: model.storeWelcome(for: connection)) { model.openBuiltin("store") }
                    }
                    if let catalogue = loader.catalogue, let screen = screens.first(where: { $0.id == screenID }) {
                        self.screen(screen, catalogue, layout)
                    }
                }
                .background {
                    AgentRingPoller(model: model, pager: model.pager, rings: model.agentRings(for: connection), screenID: screenID,
                                    wanted: AgentRings.wanted(screens.first { $0.id == screenID }?.items ?? [], catalogue: loader.catalogue))
                }
            } else {
                page(spacing: 12) { layout in
                    if let catalogue = loader.catalogue { library(catalogue, layout) }
                }
                .safeAreaInset(edge: .top, spacing: 0) {
                    SearchField(model: model, focused: $searchFocused)
                        .padding(.vertical, 12)
                }
            }
        }
        .onReceive(model.pager.$id.removeDuplicates().dropFirst()) { _ in searchFocused = false }
        .onChange(of: model.page?.id) { _, _ in searchFocused = false }
        .onChange(of: model.hubPage) { _, _ in searchFocused = false }
        .onChange(of: model.showingWebPanel) { _, _ in searchFocused = false }
        .onChange(of: connection.id) { _, _ in commandText = "" }
        // The first-use card's catalog read, here because the card draws nothing until it has an answer.
        .task(id: "\(connection.id)|\(screenID ?? "")|\(loader.catalogue != nil)") {
            guard let screenID, screenID == screens.first?.id, loader.catalogue != nil else { return }
            await model.storeWelcome(for: connection).check()
        }
        #if DEBUG
        .onAppear { if let text = DebugLaunch.command, screenID != nil, screenID == screens.first?.id, commandText.isEmpty { commandText = text } }
        #endif
        .onDisappear { searchFocused = false }
    }

    // MARK: Pages

    private func page<Content: View>(spacing: CGFloat = 22, longPress: (() -> Void)? = nil, @ViewBuilder _ content: @escaping (TileLayout) -> Content) -> some View {
        GeometryReader { geo in
            let content = content(TileLayout(width: geo.size.width - 32, stackSpacing: spacing))
            ScrollView {
                LazyVStack(alignment: .leading, spacing: spacing) {
                    StatusCard(model: model, connection: connection, loader: loader)
                    content
                }
                .padding(.horizontal, 16)
                .padding(.top, 12)
                .padding(.bottom, 24)
                // Universal search results float under the field over everything else on the page,
                // so they neither push the tiles down nor sit beneath them.
                .overlayPreferenceValue(OmniboxFieldBounds.self) { field in
                    GeometryReader { proxy in
                        if let field {
                            let bounds = proxy[field]
                            omniboxResults
                                .frame(width: bounds.width)
                                .offset(x: bounds.minX, y: bounds.maxY + 8)
                        }
                    }
                }
                .frame(minHeight: geo.size.height, alignment: .top)
                .background {
                    // The empty part of a screen takes the long press; a tile or a card keeps its own.
                    // The tap before it is what lets the scroll view keep scrolling under the gesture.
                    if let longPress {
                        Color.clear.contentShape(Rectangle())
                            .onTapGesture { searchFocused = false }
                            .onLongPressGesture(minimumDuration: 0.45, perform: longPress)
                    } else {
                        Color.clear.contentShape(Rectangle()).onTapGesture { searchFocused = false }
                    }
                }
            }
            .scrollClipDisabled()
            .scrollDismissesKeyboard(.immediately)
            .contentShape(Rectangle())
            .refreshable { await loader.refresh() }
        }
    }

    private var omniboxResults: some View {
        let showing = !commandText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        return OmniboxView(model: model, query: $commandText, connection: connection, loader: loader, store: model.omnibox(for: connection), submit: searchSubmit)
            .id(connection.id)
            .disabled(searchVoiceBusy)
            .foregroundStyle(Theme.text)
            .padding(showing ? 8 : 0)
            .background {
                // The frame is see-through; each result carries its own solid surface, so the
                // tiles show around the results without washing out their text.
                if showing {
                    RoundedRectangle(cornerRadius: 24, style: .continuous)
                        .fill(.ultraThinMaterial)
                        .shadow(color: .black.opacity(0.18), radius: 16, y: 8)
                }
            }
            // The field carries 8 pt of its own on each side; line the results up with its capsule.
            .padding(.horizontal, 8)
    }

    /// One screen: its tiles in one grid, its widget cards below, in the screen's order. A key
    /// whose entry is gone is skipped and kept, so it comes back with the entry.
    @ViewBuilder private func screen(_ screen: PanelScreen, _ catalogue: Catalogue, _ layout: TileLayout) -> some View {
        let tiles = screen.items.compactMap { catalogue.tile($0) }.filter { $0.kind != .widget }
        // Settings can leave the widget cards off the screens; they stay pinned and stay in the library.
        let widgets = model.showsWidgets ? screen.items.compactMap { key in catalogue.widgets.first { "widget:\($0.id)" == key } } : []
        if !tiles.isEmpty { grid(tiles, catalogue, layout, on: screen.id) }
        widgetCards(widgets, layout, on: screen.id)
        if tiles.isEmpty && widgets.isEmpty {
            ContentUnavailableView {
                Label("Nothing on this screen yet", systemImage: "square.grid.2x2")
            } description: {
                Text("Touch and hold an app, agent or widget on Home and choose Add to Panel. Touch and hold here for the screen's own actions.")
            } actions: {
                Button("Open Home") { withAnimation { model.tab = .home } }.buttonStyle(.borderedProminent)
            }
            .padding(.top, 40)
        }
    }

    /// Everything the Space has, pinned or not. The titles, grids and cards are the page's own
    /// rows, not stacks of their own, so a widget card is made when it is scrolled to: all of
    /// them made at once is what the page then carries on every frame of a scroll.
    @ViewBuilder private func library(_ catalogue: Catalogue, _ layout: TileLayout) -> some View {
        let query = model.query
        // The panel's built-in tiles follow the apps in their section (src/web/Library.tsx).
        let allApps = CatalogueSearch.filter(catalogue.apps + catalogue.builtinTiles, query: query)
        let allAgents = CatalogueSearch.filter(catalogue.agents, query: query)
        let allWidgets = catalogue.widgets.filter { CatalogueSearch.matches(Catalogue.entry($0), query: query) }
        let filter = model.libraryFilter
        let apps = filter.shows(.app) ? allApps : []
        let agents = filter.shows(.agent) ? allAgents : []
        let widgets = filter.shows(.widget) ? allWidgets : []

        LibraryChips(model: model, counts: LibraryFilter.counts(apps: allApps.count, agents: allAgents.count, widgets: allWidgets.count))
        if !apps.isEmpty {
            if filter.titled { heading("Apps", first: true) }
            grid(apps, catalogue, layout, on: nil)
        }
        if !agents.isEmpty {
            if filter.titled { heading("Agents", first: apps.isEmpty) }
            grid(agents, catalogue, layout, on: nil)
        }
        if !widgets.isEmpty {
            if filter.titled { heading("Widgets", first: apps.isEmpty && agents.isEmpty) }
            widgetCards(widgets, layout, on: nil)
        }
        if apps.isEmpty && agents.isEmpty && widgets.isEmpty {
            if query.isEmpty && filter != .all {
                ContentUnavailableView("Nothing here yet", systemImage: "line.3.horizontal.decrease.circle")
            } else if query.isEmpty {
                ContentUnavailableView("Nothing here yet", systemImage: "square.grid.2x2",
                                       description: Text("This Space has no apps with a page. Add one on the panel."))
            } else {
                ContentUnavailableView.search(text: query)
            }
        }
    }

    /// A section's title; after another section it stands further from it than from its own rows.
    private func heading(_ title: LocalizedStringKey, first: Bool) -> some View {
        Text(title).font(.title3.weight(.semibold)).foregroundStyle(Theme.text)
            .accessibilityAddTraits(.isHeader)
            .padding(.top, first ? 0 : 10)
    }

    /// Tiles in rows, each row a row of the page's lazy stack. One grid for all of them would be a
    /// single row taller than the screen, which the stack drops when it scrolls away and measures
    /// again when it comes back: scrolling up past it, the page jumped by a quarter of a screen.
    @ViewBuilder private func grid(_ entries: [CatalogueEntry], _ catalogue: Catalogue, _ layout: TileLayout, on screen: String?) -> some View {
        let count = layout.columns.count
        let rows = stride(from: 0, to: entries.count, by: count).map { entries[$0..<min($0 + count, entries.count)] }
        // A row is known by its first entry: the Apps and Agents rows share one stack, and an
        // index alone would give both sections the same ids.
        ForEach(rows, id: \.first!.id) { row in
            LazyVGrid(columns: layout.columns, alignment: .leading) {
                ForEach(row) { entry in
                    let updates = entry.builtinID == "store" ? model.storeUpdates(for: connection) : nil
                    let action = { if let id = entry.builtinID { model.openBuiltin(id) } else { model.open(entry) } }
                    Group {
                        // The rings are the screens' only: library cards do not show an agent's state.
                        if screen != nil, entry.kind == .agent {
                            ScreenTile(entry: current(entry), icons: icons, peer: catalogue.peer(entry.peer), updates: updates,
                                       rings: model.agentRings(for: connection), action: action)
                        } else {
                            EntryTile(entry: current(entry), icons: icons, peer: catalogue.peer(entry.peer), updates: updates, action: action)
                        }
                    }
                        .contextMenu { menu(entry, on: screen) }
                }
            }
            // The stack's own spacing sits between rows; the rows of a grid stand 16 pt apart.
            .padding(.top, row.startIndex == 0 ? 0 : 16 - layout.stackSpacing)
        }
    }

    /// A health dot is a claim about now: while the catalogue on show is not this moment's
    /// answer (the Space is unreachable or wants a sign-in), running and not answering are unknown.
    private func current(_ entry: CatalogueEntry) -> CatalogueEntry {
        guard loader.status != .ok, entry.reach == .up || entry.reach == .down else { return entry }
        var copy = entry
        copy.reach = .unknown
        return copy
    }

    /// The widget cards of a page. On a phone each is a row of the page's stack, sized by its content.
    /// On a wide page (an iPad) they are a grid of three or four columns (WidgetGrid): each row of
    /// cards is a row of the stack, so a card is still made when it is scrolled to, and every card of
    /// a row is as tall as the tallest. A card's span is this device's (ScreenStore), set from its menu.
    @ViewBuilder private func widgetCards(_ widgets: [CatalogWidget], _ layout: TileLayout, on screen: String?) -> some View {
        let columns = WidgetGrid.columns(width: Double(layout.width))
        if columns == 1 {
            ForEach(widgets) { widgetCard($0, on: screen) }
        } else {
            let cells = widgets.map { WidgetCell(widget: $0, span: WidgetGrid.fitted(span(of: $0), columns: columns)) }
            let rows = WidgetGrid.rows(cells.map(\.span.columns), columns: columns).map { $0.map { cells[$0] } }
            // A row is known by its first card, as a row of tiles is by its first entry, and a card by
            // its widget, so a card that moves to another row keeps nobody else's state.
            ForEach(rows, id: \.first!.id) { row in
                HStack(alignment: .top, spacing: layout.stackSpacing) {
                    ForEach(row) { cell in
                        widgetCard(cell.widget, on: screen, span: cell.span, columns: columns)
                            .frame(width: WidgetGrid.width(span: cell.span.columns, columns: columns, total: Double(layout.width), gap: Double(layout.stackSpacing)))
                    }
                }
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
    }

    /// A card's span on this device: the one given here, else what the Space's size or frame comes to.
    private func span(of widget: CatalogWidget) -> WidgetSpan {
        store.span(widget.id, connection.id) ?? WidgetGrid.initial(size: widget.size, frame: widget.storedFrame)
    }

    /// One card; `span` and `columns` are the grid's, nil in the phone's single column.
    private func widgetCard(_ widget: CatalogWidget, on screen: String?, span: WidgetSpan? = nil, columns: Int = 1) -> some View {
        let entry = Catalogue.entry(widget)
        let loader = self.loader
        return WidgetCard(widget: widget, icons: icons, api: loader.api, size: span.map(WidgetGrid.size), fills: span != nil,
                          open: { url in open(url, widget: entry) }, update: { loader.replace($0) })
            .contextMenu {
                if let span { sizeMenu(widget, span, columns: columns) }
                menu(entry, on: screen)
            }
    }

    /// Resizing a card of the grid: how many columns it spans, and a standard or a tall card's rows.
    private func sizeMenu(_ widget: CatalogWidget, _ span: WidgetSpan, columns: Int) -> some View {
        let id = widget.id, space = connection.id
        let stored = store.span(id, space)
        return Menu {
            Section("Width") {
                ForEach(1...columns, id: \.self) { n in
                    Button { withAnimation { store.setSpan(WidgetSpan(columns: n, rows: span.rows), widget: id, space) } } label: {
                        let title = n == columns ? String(localized: "Full Width") : String(format: String(localized: "%lld of %lld columns"), n, columns)
                        if n == span.columns { Label(title, systemImage: "checkmark") } else { Text(verbatim: title) }
                    }
                }
            }
            Section("Height") {
                ForEach([1, 2], id: \.self) { r in
                    // The width kept is the one chosen, not the one a narrower grid draws it at.
                    Button { withAnimation { store.setSpan(WidgetSpan(columns: stored?.columns ?? span.columns, rows: r), widget: id, space) } } label: {
                        let title = r == 1 ? String(localized: "Standard") : String(localized: "Tall")
                        if r == span.rows { Label(title, systemImage: "checkmark") } else { Text(verbatim: title) }
                    }
                }
            }
            if stored != nil {
                Button { withAnimation { store.setSpan(nil, widget: id, space) } } label: {
                    Label("Reset Size", systemImage: "arrow.uturn.backward")
                }
            }
        } label: {
            Label("Size", systemImage: "arrow.up.left.and.arrow.down.right")
        }
    }

    private func open(_ link: String?, widget entry: CatalogueEntry) {
        guard let link, let url = URL(string: link, relativeTo: connection.url)?.absoluteURL,
              ["http", "https"].contains(url.scheme?.lowercased() ?? "")
        else { return model.open(entry) }
        model.open(url, title: entry.displayTitle(), key: entry.key, in: connection)
    }

    // MARK: Menus

    /// What a long press offers: the screens the entry is on, and the ways out to the browser.
    @ViewBuilder private func menu(_ entry: CatalogueEntry, on screen: String?) -> some View {
        let screens = self.screens
        let key = entry.pinKey
        Group {
            if let screen {
                Button(role: .destructive) { model.togglePin(key, screen: screen, in: connection) } label: {
                    Label("Remove from This Screen", systemImage: "minus.circle")
                }
            }
            if screens.count <= 1 {
                if screen == nil {
                    let on = Screens.isPinned(screens, Screens.home, key)
                    Button { model.togglePin(key, screen: Screens.home, in: connection) } label: {
                        Label(on ? "Remove from Panel" : "Add to Panel", systemImage: on ? "minus.rectangle" : "plus.rectangle.on.rectangle")
                    }
                }
            } else {
                Menu {
                    ForEach(Array(screens.enumerated()), id: \.element.id) { index, s in
                        Button { model.togglePin(key, screen: s.id, in: connection) } label: {
                            if s.items.contains(key) { Label(Screens.title(at: index), systemImage: "checkmark") } else { Text(verbatim: Screens.title(at: index)) }
                        }
                    }
                } label: {
                    Label("Add to Panel", systemImage: "plus.rectangle.on.rectangle")
                }
            }
        }
        if let url = entry.pageURL(space: connection.url) {
            Button { model.openInBrowser(url) } label: { Label("Open in Safari", systemImage: "safari") }
            Button { UIPasteboard.general.url = url } label: { Label("Copy Link", systemImage: "doc.on.doc") }
        }
        // The panel's edit mode uninstalls an app dropped on its zone; one a connected Space shares is not this Space's to remove.
        if AppRemoval.of(entry) != nil {
            Button(role: .destructive) { model.uninstall(entry, in: connection) } label: { Label("Uninstall", systemImage: "trash") }
        }
    }

}

/// The library's filter by kind, as the panel's chips: All, Apps, Agents, Widgets, each with the
/// count the search leaves.
private struct LibraryChips: View {
    @ObservedObject var model: AppModel
    let counts: [LibraryFilter: Int]

    var body: some View {
        ScrollView(.horizontal) {
            HStack(spacing: 8) {
                ForEach(LibraryFilter.allCases) { f in
                    let on = model.libraryFilter == f
                    Button { model.libraryFilter = f } label: {
                        HStack(spacing: 6) {
                            Text(title(f)).font(.subheadline.weight(.medium))
                            Text(verbatim: "\(counts[f] ?? 0)").font(.caption.weight(.semibold)).monospacedDigit()
                                .foregroundStyle(on ? Color.white.opacity(0.85) : Color.secondary)
                        }
                        .foregroundStyle(on ? Color.white : Theme.text)
                        .padding(.horizontal, 14).frame(height: 34)
                        .background { if on { Capsule().fill(Theme.accent) } else { Capsule().fill(.regularMaterial) } }
                        .overlay(Capsule().strokeBorder(on ? Color.clear : Theme.hairline))
                        .contentShape(Capsule())
                    }
                    .buttonStyle(.plain)
                    .accessibilityAddTraits(on ? .isSelected : [])
                }
            }
        }
        .scrollIndicators(.hidden)
        .scrollClipDisabled()
        .accessibilityElement(children: .contain)
        .accessibilityLabel(Text("Show"))
    }

    private func title(_ f: LibraryFilter) -> LocalizedStringKey {
        switch f {
        case .all: return "All"
        case .app: return "Apps"
        case .agent: return "Agents"
        case .widget: return "Widgets"
        }
    }
}

/// Reads the agents' states every 4 seconds while this screen is the page on show, nothing covers
/// it, the app is in front and the screen holds a local agent (docs/panel.md#agent-state).
private struct AgentRingPoller: View {
    @ObservedObject var model: AppModel
    @ObservedObject var pager: PagerPosition
    let rings: AgentRingStore
    let screenID: String
    let wanted: Bool
    @Environment(\.scenePhase) private var phase

    var body: some View {
        let active = wanted && phase == .active && pager.id == screenID && model.page == nil && model.hubPage == nil
            && !model.showingSettings && !model.showingWebPanel
        Color.clear.task(id: active) {
            guard active else { return }
            await rings.poll()
        }
    }
}

/// A widget card in the grid of a wide page, with the span it is drawn at.
private struct WidgetCell: Identifiable {
    let widget: CatalogWidget
    let span: WidgetSpan
    var id: String { widget.id }
}

/// A page's tile columns, as many as fit the width, and the spacing of the stack the tile rows are rows of.
struct TileLayout {
    let width: CGFloat
    let stackSpacing: CGFloat
    /// What an adaptive grid of tiles 76 to 110 pt wide and 12 pt apart makes of the width, fixed,
    /// so every row of a grid has the same columns.
    var columns: [GridItem] {
        let count = max(1, Int((width + 12) / (76 + 12)))
        return Array(repeating: GridItem(.flexible(minimum: 76, maximum: 110), spacing: 12, alignment: .top), count: count)
    }
}

/// The library's search: one field over apps, agents and widgets.
struct SearchField: View {
    @ObservedObject var model: AppModel
    var focused: FocusState<Bool>.Binding

    private var idle: Bool { model.query.isEmpty && !focused.wrappedValue }

    var body: some View {
        HStack(spacing: 10) {
            Image(systemName: "magnifyingglass")
                .opacity(idle ? 0 : 1)
            TextField(text: $model.query, prompt: idle ? Text("") : Text("Apps / Agents / Widgets")) { Text("Apps / Agents / Widgets") }
                .textInputAutocapitalization(.never).autocorrectionDisabled().submitLabel(.search)
                .focused(focused)
                .onSubmit { focused.wrappedValue = false }
            if !model.query.isEmpty {
                Button { model.query = "" } label: { Image(systemName: "xmark.circle.fill") }
                    .buttonStyle(.plain)
                    .accessibilityLabel(Text("Clear"))
            }
        }
        .font(.system(size: 19))
        .foregroundStyle(Theme.text)
        .padding(.horizontal, 18).frame(height: 48)
        .overlay {
            if idle {
                Label("Apps / Agents / Widgets", systemImage: "magnifyingglass")
                    .font(.system(size: 19)).foregroundStyle(Theme.text)
                    .allowsHitTesting(false)
                    .accessibilityHidden(true)
            }
        }
        .contentShape(Capsule())
        .onTapGesture { focused.wrappedValue = true }
        .modifier(LauncherCapsuleGlass())
        .padding(.horizontal, 24)
    }
}

/// Where the universal search field sits on its page, for the results drawn over the page.
private struct OmniboxFieldBounds: PreferenceKey {
    static var defaultValue: Anchor<CGRect>?
    static func reduce(value: inout Anchor<CGRect>?, nextValue: () -> Anchor<CGRect>?) { value = value ?? nextValue() }
}

/// The first Panel's command field: actions, agents and voice input.
struct OmniboxField: View {
    @Binding var query: String
    let api: SpaceAPI
    /// The results' store, for the dots that say actions are still being resolved.
    let store: OmniboxStore
    @StateObject private var voice = OmniboxVoice()
    @Binding var voiceBusy: Bool
    var focused: FocusState<Bool>.Binding
    let submit: () -> Void

    private var idle: Bool { query.isEmpty && !focused.wrappedValue }

    var body: some View {
        HStack(spacing: 10) {
            Image(systemName: "magnifyingglass")
                .opacity(idle ? 0 : 1)
            TextField(text: $query, prompt: idle ? Text("") : Text("Universal Search")) { Text("Search, run an action or ask an agent") }
                .textInputAutocapitalization(.never).autocorrectionDisabled().submitLabel(.search)
                .focused(focused)
                .onSubmit { if !voice.busy { submit() } }
                .disabled(voice.busy)
            OmniboxResolving(store: store, shown: !query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            // Only where the Space can transcribe (GET /api/voice).
            VoiceMic(voice: voice, api: api, text: $query, size: 19) { focused.wrappedValue = true }
            if !query.isEmpty {
                Button { query = "" } label: { Image(systemName: "xmark.circle.fill") }
                    .buttonStyle(.plain)
                    .accessibilityLabel(Text("Clear"))
                    .disabled(voice.busy)
            }
        }
        .font(.system(size: 19))
        .foregroundStyle(Theme.text)
        .padding(.horizontal, 18).frame(height: 48)
        .overlay {
            if idle {
                Label("Universal Search", systemImage: "magnifyingglass")
                    .font(.system(size: 19)).foregroundStyle(Theme.text)
                    .allowsHitTesting(false)
                    .accessibilityHidden(true)
            }
        }
        .contentShape(Capsule())
        .onTapGesture { focused.wrappedValue = true }
        .modifier(LauncherCapsuleGlass())
        // The scrolling panel already supplies 16 pt; match Home's total 24 pt margin.
        .padding(.horizontal, 8)
        .onChange(of: voice.busy) { _, busy in voiceBusy = busy }
        .onDisappear { voiceBusy = false }
    }
}

/// Three dots bouncing at the right of the field, beside the microphone, while the box is still
/// resolving actions for the text (docs/panel.md#omnibox); still under Reduce Motion.
private struct OmniboxResolving: View {
    @ObservedObject var store: OmniboxStore
    let shown: Bool
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        if store.resolving && shown {
            TimelineView(.animation(paused: reduceMotion)) { context in
                let t = context.date.timeIntervalSinceReferenceDate
                HStack(spacing: 4) {
                    ForEach(0..<3) { i in
                        Circle().frame(width: 4, height: 4)
                            .offset(y: reduceMotion ? 0 : Self.lift(t - Double(i) * 0.15))
                    }
                }
            }
            .foregroundStyle(.secondary)
            .frame(height: 32)
            .accessibilityElement()
            .accessibilityLabel(Text("Searching…"))
        }
    }

    /// The panel's bounce: up 4 pt in the first third of each second, then at rest.
    private static func lift(_ t: Double) -> CGFloat {
        let phase = t.truncatingRemainder(dividingBy: 1).magnitude
        guard phase < 0.6 else { return 0 }
        return -4 * CGFloat(sin(phase / 0.6 * .pi))
    }
}

/// One screen's entries as a list to drag into order and delete from, as iOS rearranges lists.
/// Tiles and widgets are two groups, as the screen draws them apart.
struct ScreenEditor: View {
    @ObservedObject var model: AppModel
    let connection: Connection
    @ObservedObject var loader: CatalogueLoader
    let icons: IconStore
    @ObservedObject var store: ScreenStore
    let screen: String

    var body: some View {
        let catalogue = loader.catalogue
        let screens = store.screens(connection.id)
        let items = screens.first { $0.id == screen }?.items ?? []
        let entries = items.compactMap { catalogue?.tile($0) }
        let tiles = entries.filter { $0.kind != .widget }
        let widgets = entries.filter { $0.kind == .widget }
        NavigationStack {
            List {
                if !tiles.isEmpty { group("Apps and Agents", tiles) }
                if !widgets.isEmpty { group("Widgets", widgets) }
                if entries.isEmpty {
                    Text("Nothing on this screen yet").foregroundStyle(.secondary)
                }
                Section {} footer: {
                    Text("Screens on this iPhone are its own. Changes here are not sent to the panel.")
                }
            }
            .environment(\.editMode, .constant(.active))
            .navigationTitle(Text(verbatim: Screens.title(at: screens.firstIndex { $0.id == screen } ?? 0)))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) { Button("Done") { model.editingScreen = nil } }
            }
        }
        .presentationDetents([.medium, .large])
    }

    private func group(_ title: LocalizedStringKey, _ entries: [CatalogueEntry]) -> some View {
        let keys = entries.map(\.pinKey)
        return Section {
            ForEach(entries) { entry in
                HStack(spacing: 12) {
                    EntryIcon(icon: entry.icon, fallback: entry.fallbackSymbol, icons: icons, size: 32, isRound: entry.kind == .agent)
                    VStack(alignment: .leading, spacing: 1) {
                        Text(verbatim: entry.displayTitle())
                        if let peer = entry.peer { Text(verbatim: peer).font(.caption).foregroundStyle(.secondary) }
                    }
                }
            }
            .onMove { source, destination in
                var order = keys
                order.move(fromOffsets: source, toOffset: destination)
                store.edit(connection.id) { Screens.reorder($0, screen, group: keys, to: order) }
            }
            .onDelete { offsets in
                let gone = offsets.map { keys[$0] }
                store.edit(connection.id) { screens in gone.reduce(screens) { Screens.unpin($0, screen, $1) } }
            }
        } header: {
            Text(title)
        }
    }
}

/// Where the catalogue stands when it is not simply current.
struct StatusCard: View {
    @ObservedObject var model: AppModel
    let connection: Connection
    @ObservedObject var loader: CatalogueLoader

    var body: some View {
        switch loader.status {
        case .ok:
            EmptyView()
        case .loading:
            if loader.catalogue == nil {
                VStack(spacing: 14) {
                    ConnectingMark()
                    Text("Connecting…").font(.subheadline).foregroundStyle(.secondary)
                }
                .frame(maxWidth: .infinity).padding(.vertical, 40)
                .accessibilityElement(children: .combine)
            }
        case .signInNeeded:
            card(icon: "person.badge.key", tint: Theme.accent, title: Text("Sign in to \(connection.url.host ?? connection.name)"),
                 detail: Text("Your Space is behind a sign-in. It opens over the pages and is kept for this Space only.")) {
                HStack {
                    Button("Sign In") { model.signIn() }.buttonStyle(.borderedProminent)
                    spacesButton
                }
            }
        case .unreachable(let reason):
            card(icon: "wifi.exclamationmark", tint: Theme.warning, title: Text("Cannot reach this Space"), detail: Text(verbatim: reason)) {
                HStack {
                    Button("Retry") { Task { await loader.refresh() } }.buttonStyle(.bordered)
                    spacesButton
                }
            }
        case .incompatible(let reason):
            card(icon: "exclamationmark.triangle", tint: Theme.danger, title: Text("This address is not an ai-space panel"), detail: Text(verbatim: reason)) {
                HStack {
                    Button("Retry") { Task { await loader.refresh() } }.buttonStyle(.bordered)
                    spacesButton
                }
            }
        }
    }

    /// Settings is a tile of the library; a Space whose library never loaded has none, so the
    /// card leads to the saved Spaces itself, to remove this one or switch to another.
    private var spacesButton: some View {
        Button("Manage Spaces") { model.openSpaces() }.buttonStyle(.bordered)
    }

    private func card<Action: View>(icon: String, tint: Color, title: Text, detail: Text, @ViewBuilder action: () -> Action) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            Label { title.font(.headline) } icon: { Image(systemName: icon).foregroundStyle(tint) }
            detail.font(.subheadline).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            if loader.isLastKnown, let at = loader.catalogue?.fetchedAt {
                Text("Below is what this Space had \(at.formatted(.relative(presentation: .named))). It may have changed.")
                    .font(.footnote).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            }
            action()
        }
        .padding(16)
        .frame(maxWidth: .infinity, alignment: .leading)
        .glass()
    }
}

/// How the API's instants read on the phone (docs/time.md).
enum Times {
    /// "2h ago"; an instant within the last minute, or one a skewed clock puts ahead, is "now".
    static func ago(_ date: Date, now: Date = Date()) -> String {
        if date > now.addingTimeInterval(-60) { return String(localized: "now") }
        return date.formatted(.relative(presentation: .numeric, unitsStyle: .narrow))
    }

    static func parse(_ text: String) -> Date? { ISO8601.parse(text) }
}
