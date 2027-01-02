import SwiftUI

struct RootView: View {
    @ObservedObject var model: AppModel
    @Environment(\.colorScheme) private var scheme

    var body: some View {
        // The radius and glow a mode may set apart are read for the mode on show.
        Theme.isDark = scheme == .dark
        return Group {
            if let connection = model.selected, model.showsShell(connection) {
                let session = model.shell(for: connection)
                // The Space's web shell is the main screen; one older than it keeps the launcher below.
                ShellView(model: model, connection: connection, session: session, fronts: model.fronts)
                    .id(ObjectIdentifier(session))
            } else {
                Group {
                    if let connection = model.selected {
                        MainTabs(model: model, connection: connection, screens: model.screens)
                            .id(connection.id)
                    } else {
                        NavigationStack {
                            ConnectView(model: model, isFirst: true)
                        }
                    }
                }
                // A theme changes tokens every view reads; the views are made again in it.
                .id(model.themeKey + (Theme.current.modesDiffer ? "|\(scheme)" : ""))
                .preferredColorScheme(model.colorScheme)
            }
        }
        .tint(Theme.accent)
        // Settings and the Spaces sheet add a Space from their own cover; this one serves the pages.
        .sheet(isPresented: Binding(get: { model.showingAdd && !model.showingSettings && !model.showingSpaces }, set: { model.showingAdd = $0 })) {
            NavigationStack {
                ConnectView(model: model, isFirst: false)
            }
        }
    }
}

/// The pages side by side, swiped through as on an iPhone's home screen: Home, then each screen
/// of the panel. Swipe horizontally to move between them; no dock covers the content. Settings
/// is a tile, as on the panel, and opens over them.
struct MainTabs: View {
    @ObservedObject var model: AppModel
    let connection: Connection
    @ObservedObject var screens: ScreenStore

    var body: some View {
        let loader = model.loader(for: connection)
        let icons = model.icons(for: connection)
        let all = screens.screens(connection.id)
        // A paging scroll view, not a page-style TabView: that one loses its place when a screen
        // is added or removed, and a navigation bar inside it does not survive.
        // Measure the safe viewport outside the scroll view. A horizontal scroll view resolves
        // safe areas into content margins; nested pages keep that layout size while their
        // scrolling content can pass behind the frosted status area.
        // Until the Space's library has loaded once (signed out, unreachable), the screens have
        // nothing to show: only Home, with the card that says why, is on show.
        Observing(loader) { loader in
            let open = loader.catalogue != nil
            GeometryReader { viewport in
                PagerScroll(position: model.pager) {
                    // Not lazy: a lazy row makes the page being swiped to, with all its tiles and
                    // cards, in the middle of the swipe. Each page is lazy down its own length.
                    HStack(spacing: 0) {
                        HomeView(model: model, connection: connection, loader: loader, icons: icons, store: screens)
                            .frame(width: viewport.size.width, height: viewport.size.height)
                            .id(Pager.home)
                        ForEach(open ? all : []) { screen in
                            HomeView(model: model, connection: connection, loader: loader, icons: icons, store: screens, screenID: screen.id)
                                .frame(width: viewport.size.width, height: viewport.size.height)
                                .id(screen.id)
                        }
                    }
                    .scrollTargetLayout()
                }
                // Made again when the screens come or go, so it lies on the page on show.
                .id(open)
            }
            // The desk pet walks along the bottom of every page, under whatever comes up over them.
            .overlay(alignment: .bottom) {
                if open && model.showsPet { PhonePet(model: model, api: loader.api) }
            }
            .onChange(of: open, initial: true) { _, open in
                if !open && model.pagerID != Pager.home { model.pagerID = Pager.home }
            }
        }
        // Keep one status effect outside the pager so adjacent pages never overlap their glass.
        .modifier(LauncherHeaderBlur())
        // One continuous backdrop for Home and the screens, including the status bar.
        .background { SpaceBackdrop(store: model.backdrops(for: connection)) }
        .ignoresSafeArea(.keyboard, edges: .bottom)
        .confirmationDialog(Text(verbatim: Screens.title(at: all.firstIndex { $0.id == model.homePage } ?? 0)), isPresented: $model.showingScreenMenu, titleVisibility: .visible) {
            Button("New Screen") { withAnimation { model.addScreen(in: connection) } }
                .disabled(all.count >= Screens.limit)
            Button("Edit This Screen") { model.editingScreen = model.homePage }
            Button("Add App") { model.addApp(to: model.homePage, in: connection) }
                .disabled(loader.catalogue == nil)
            Button("Copy the Panel's Layout") { model.confirmingResetScreens = true }
                .disabled(loader.catalogue == nil)
            if model.homePage != Screens.home {
                Button("Delete Screen", role: .destructive) { model.confirmingDeleteScreen = true }
            }
        }
        .confirmationDialog(Text("Delete this screen?"), isPresented: $model.confirmingDeleteScreen, titleVisibility: .visible) {
            Button("Delete Screen", role: .destructive) { withAnimation { model.removeScreen(model.homePage, in: connection) } }
        } message: {
            Text("Its apps, agents and widgets stay in the library.")
        }
        .confirmationDialog(Text("Replace this iPhone's screens?"), isPresented: $model.confirmingResetScreens, titleVisibility: .visible) {
            Button("Replace", role: .destructive) { model.resetScreens(in: connection) }
        } message: {
            Text("The screens on this iPhone become a copy of the panel's as it is now. The panel does not change.")
        }
        .sheet(isPresented: Binding(get: { model.editingScreen != nil }, set: { if !$0 { model.editingScreen = nil } })) {
            if let id = model.editingScreen {
                ScreenEditor(model: model, connection: connection, loader: loader, icons: icons, store: screens, screen: id)
            }
        }
        .sheet(item: $model.addingApp) { form in
            AddAppSheet(model: model, connection: connection, form: form)
        }
        .background {
            Color.clear.sheet(item: $model.uninstalling) { job in
                UninstallSheet(model: model, connection: connection, job: job)
            }
        }
        // The App Store tile's badge, asked every 5 minutes while the app is in front.
        .task(id: connection.id) {
            let updates = model.storeUpdates(for: connection)
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: 300_000_000_000)
                if Task.isCancelled { break }
                await updates.refresh()
            }
        }
        .modifier(SpaceCovers(model: model, connection: connection, loader: loader, scheme: model.colorScheme))
        .background {
            Color.clear.fullScreenCover(isPresented: $model.showingWebPanel) {
                WebPanelView(model: model, connection: connection, session: model.panel(for: connection))
            }
        }
        .background {
            Color.clear.fullScreenCover(isPresented: $model.showingSettings) {
                SettingsView(model: model, connection: connection, loader: loader, settings: model.settings(for: connection), icons: icons)
                    .preferredColorScheme(model.colorScheme)
            }
        }
    }
}

/// What comes up over the main screen, the shell or the launcher: the open app tab, and a page of the Space
/// the app draws itself.
struct SpaceCovers: ViewModifier {
    @ObservedObject var model: AppModel
    let connection: Connection
    let loader: CatalogueLoader
    let scheme: ColorScheme?

    func body(content: Content) -> some View {
        content
            .fullScreenCover(isPresented: Binding(get: { model.page != nil }, set: { if !$0 { model.page = nil } })) {
                AppBrowserView(model: model)
            }
            // A second cover needs a view of its own to hang from.
            .background {
                Color.clear.fullScreenCover(item: $model.hubPage) { page in
                    HubCover(model: model, connection: connection, page: page, loader: loader, icons: model.icons(for: connection))
                        .preferredColorScheme(scheme)
                }
            }
            .background {
                Color.clear.sheet(item: $model.placingWidget) { pick in
                    PlaceWidgetSheet(pick: pick, connection: connection, loader: loader).preferredColorScheme(scheme)
                }
            }
    }
}

/// The desk pet on the iPhone (docs/app-spec.md#space-mood): the panel's Claude along the bottom of
/// the pages, in the app only, showing the Space's mood. It asks for the mood every 30 seconds
/// while it is on show, and nothing runs while a page covers it or the app is in the background.
/// A tap opens the conversation or the inbox the mood points at, else Claude jumps.
private struct PhonePet: View {
    @ObservedObject var model: AppModel
    let api: SpaceAPI
    @Environment(\.scenePhase) private var phase
    @StateObject private var driver = PetDriver()

    var body: some View {
        let active = phase == .active && model.page == nil && model.hubPage == nil && !model.showingSettings && !model.showingWebPanel
        PetStage(driver: driver, size: model.petSize, active: active) { open in model.openPet(open) }
            .task(id: active) {
                guard active else { return }
                while !Task.isCancelled {
                    // A Space older than the mood route leaves the pet resting as without a mood.
                    let mood = try? await api.get("/api/pets/mood", as: SpaceMood.self)
                    if Task.isCancelled { break }
                    driver.set(mood: PetMood.shown(mood))
                    try? await Task.sleep(for: .seconds(30))
                }
            }
    }
}

/// The paging scroll view, the one view that follows the page on show. A swipe changes the
/// position here only; the pages, made by MainTabs, are not evaluated again for it.
private struct PagerScroll<Pages: View>: View {
    @ObservedObject var position: PagerPosition
    @ViewBuilder let pages: Pages
    /// Whether the pager has been moved to the page on show since it was made.
    @State private var settled = false

    var body: some View {
        ScrollViewReader { pager in
            ScrollView(.horizontal) { pages }
                .scrollClipDisabled()
                .scrollTargetBehavior(.paging)
                .scrollIndicators(.hidden)
                .scrollPosition(id: Binding<String?>(get: { position.id }, set: { id in
                    // A new pager lies on its leftmost page and says so before it has been moved
                    // to the page on show; that report is not a swipe.
                    guard settled else { settled = id == position.id; return }
                    if let id, id != position.id { position.id = id }
                }))
                .onAppear {
                    pager.scrollTo(position.id, anchor: .leading)
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) { settled = true }
                }
        }
    }
}

/// Reads an observable object so the content is made again when it changes, for a view that
/// gets the object from a lookup rather than as a property of its own.
private struct Observing<Object: ObservableObject, Content: View>: View {
    @ObservedObject var object: Object
    @ViewBuilder let content: (Object) -> Content

    init(_ object: Object, @ViewBuilder content: @escaping (Object) -> Content) {
        self.object = object
        self.content = content
    }

    var body: some View { content(object) }
}
