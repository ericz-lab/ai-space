import Foundation
import WidgetKit

/// The app's side of its Home Screen widgets: it hands them what it has read, asks iOS to draw them again, and
/// says which are placed. A Mac Catalyst build has no widget extension, and does none of it.
@MainActor
enum PhoneWidgets {
    #if targetEnvironment(macCatalyst)
    static let exist = false
    #else
    static let exist = true
    #endif

    private static var store: PhoneWidgetStore? { exist ? try? ShareAccess.widgets() : nil }

    /// The answer of `GET /api/widgets` the app just had: no widget needs to ask for it again.
    static func take(_ body: Data, at date: Date, of connection: Connection) {
        guard let store, (try? ShareAccess.session(for: connection, .widgets)) != nil else { return }
        do { try store.save(body, at: date, for: connection.id) { (try? ShareAccess.session(for: connection, .widgets)) != nil } }
        catch { NSLog("ai-space: widgets: %@", error.localizedDescription) }
        draw()
    }

    /// The person leaves the app, having changed who knows what: the next look asks the Spaces.
    static func left(_ connections: [Connection]) {
        guard let store else { return }
        for c in connections { try? store.makeDue(c.id, at: Date()) }
        draw()
        Task { try? store.endStart(Date(), placed: await placed()) }
    }

    /// Signed out, or the Space was removed: what it showed goes with its sign-in.
    static func forget(_ space: UUID) {
        guard let store else { return }
        try? store.remove(space)
        draw()
    }

    /// The widget the sheet is about: a new place on the Home Screen starts with it, unless one stands there that
    /// lives by what it started with.
    static func start(with pick: PhoneWidgetPick) async {
        guard let store else { return }
        try? store.start(with: pick, at: Date(), placed: await placed())
    }

    /// Nil when iOS does not say.
    static func placed() async -> Set<PhoneWidgetPick>? {
        guard exist else { return [] }
        return await withCheckedContinuation { done in
            WidgetCenter.shared.getCurrentConfigurations { result in
                let keys = (try? result.get())?.compactMap { $0.widgetConfigurationIntent(of: PickWidgetIntent.self)?.widget?.id }
                done.resume(returning: keys.map { Set($0.compactMap(PhoneWidgetPick.init(key:))) })
            }
        }
    }

    static func draw() {
        if exist { WidgetCenter.shared.reloadTimelines(ofKind: PhoneWidgetKind.id) }
    }
}
