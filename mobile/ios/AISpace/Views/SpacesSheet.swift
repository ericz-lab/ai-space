import SwiftUI

/// What belongs to the phone and not to the Space, over the shell (`aispace://spaces`, the last item of
/// the shell's rail): the saved Spaces, the app tabs still open, and the app's own terminal and remote
/// desktop. Everything else is in the shell's Settings.
struct SpacesSheet: View {
    @ObservedObject var model: AppModel
    let connection: Connection
    @State private var removing: Connection?

    var body: some View {
        NavigationStack {
            List {
                Section {
                    ForEach(model.store.connections) { space($0) }
                    Button { model.showingAdd = true } label: { Label("Add a Space", systemImage: "plus") }
                }
                let tabs = model.appTabs.filter { $0.connection == connection.id }
                if !tabs.isEmpty {
                    Section("Open Tabs") {
                        ForEach(tabs) { tab in
                            row(tab.shownTitle, "square.on.square") { model.fromSpaces { model.showTab(tab.id) } }
                                // Not of the destructive role, as below: its page may have to be asked first.
                                .swipeActions { Button("Close Tab") { model.closeTab(tab.id) }.tint(Theme.danger) }
                        }
                    }
                }
                Section("On this iPhone") {
                    row(String(localized: "Terminal"), "terminal") { model.fromSpaces { model.hubPage = .terminal } }
                    row(String(localized: "Remote Desktop"), "display") { model.fromSpaces { model.hubPage = .desktop } }
                    #if !targetEnvironment(macCatalyst)
                    row(String(localized: "Pending Shares"), "square.and.arrow.down") {
                        Task {
                            await model.prepareSharing()
                            model.sharedCapture = SharedCaptureModel()
                        }
                    }
                    #endif
                    row(String(localized: "Language and permissions"), "gearshape") {
                        if let url = URL(string: UIApplication.openSettingsURLString) { UIApplication.shared.open(url) }
                    }
                }
                Section {
                    Button("Sign Out", role: .destructive) { model.confirmingSignOut = true }
                        .confirmationDialog(Text("Sign out of \(connection.name)?"), isPresented: $model.confirmingSignOut, titleVisibility: .visible) {
                            Button("Sign Out", role: .destructive) { model.signOut(connection) }
                        } message: {
                            Text(connection.isPaired ? "This takes this device's access and its saved pages away. To use the Space again, scan a new code on the computer." : "This clears the Space's cookies and saved pages from this iPhone.")
                        }
                } footer: {
                    Text("Version \(Bundle.main.shortVersion)").frame(maxWidth: .infinity).padding(.top, 12)
                }
            }
            .navigationTitle(Text("Spaces"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button { model.showingSpaces = false } label: { Image(systemName: "xmark") }.accessibilityLabel(Text("Close"))
                }
            }
        }
        .tint(Theme.accent)
        .alert(Text("Remove \(removing?.name ?? "")?"), isPresented: Binding(get: { removing != nil }, set: { if !$0 { removing = nil } }), presenting: removing) { c in
            Button("Remove", role: .destructive) { model.remove(c.id) }
            Button("Cancel", role: .cancel) {}
        } message: { c in
            Text(c.isPaired ? "Its address and this device's access are forgotten here. The computer keeps this device in its list until you remove it there." : "Its address and sign-in are forgotten on this iPhone. Nothing changes on the server.")
        }
        .presentationDetents([.medium, .large])
        .sheet(isPresented: Binding(get: { model.showingAdd && model.showingSpaces }, set: { model.showingAdd = $0 })) {
            NavigationStack { ConnectView(model: model, isFirst: false) }
        }
        .sheet(isPresented: Binding(get: { model.sharedCapture != nil }, set: { if !$0 { model.sharedCapture = nil } })) {
            if let sharedCapture = model.sharedCapture { SharedCaptureView(model: sharedCapture) { model.sharedCapture = nil } }
        }
    }

    private func space(_ c: Connection) -> some View {
        Button { if c.id == connection.id { model.showingSpaces = false } else { model.select(c.id) } } label: {
            HStack {
                VStack(alignment: .leading, spacing: 2) {
                    Text(verbatim: c.name).foregroundStyle(Color.primary)
                    Text(verbatim: c.url.absoluteString).font(.footnote).foregroundStyle(Color.secondary).lineLimit(1)
                }
                Spacer()
                if c.id == connection.id { Image(systemName: "checkmark").accessibilityLabel(Text("Selected")) }
            }
        }
        // Not of the destructive role: the list would take the row away at once, before anybody was asked.
        .swipeActions(allowsFullSwipe: false) { Button("Remove") { removing = c }.tint(Theme.danger) }
    }

    private func row(_ title: String, _ symbol: String, _ action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Label { Text(verbatim: title).foregroundStyle(Color.primary) } icon: { Image(systemName: symbol).foregroundStyle(Color.secondary) }
        }
    }
}
