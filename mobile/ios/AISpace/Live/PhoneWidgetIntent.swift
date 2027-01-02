import AppIntents
import Foundation
import WidgetKit

/// The widget's settings on the Home Screen (touch and hold, Edit Widget): which widget of which Space. The app reads
/// them too, to know what is placed.
struct PickWidgetIntent: WidgetConfigurationIntent {
    static var title: LocalizedStringResource { "Widget" }
    static var description: IntentDescription { IntentDescription("Shows one of your Space's widgets.") }

    @Parameter(title: "Widget") var widget: PhoneWidgetEntity?
}

/// One widget of one saved Space.
struct PhoneWidgetEntity: AppEntity {
    static var typeDisplayRepresentation: TypeDisplayRepresentation { "Widget" }
    static var defaultQuery: PhoneWidgetQuery { PhoneWidgetQuery() }

    /// `PhoneWidgetPick.key`.
    var id: String
    var title: String
    /// The machine of a peer's widget; its Space is the heading it stands under.
    var machine: String?

    var displayRepresentation: DisplayRepresentation { DisplayRepresentation(title: "\(title)", subtitle: machine.map { "\($0)" }) }

    init(_ widget: CatalogWidget, of space: Connection) {
        id = PhoneWidgetPick(space: space.id, widget: widget.id).key
        title = widget.displayTitle()
        machine = widget.peer
    }

    /// One whose Space or widget is gone keeps its place in the settings, by its id.
    init(gone pick: PhoneWidgetPick) {
        id = pick.key
        title = pick.widget
    }
}

struct PhoneWidgetQuery: EntityStringQuery {
    @MainActor
    func entities(for identifiers: [String]) async throws -> [PhoneWidgetEntity] {
        let spaces = PhoneWidgetReader.shared?.connections() ?? [], store = try? ShareAccess.widgets()
        return identifiers.compactMap(PhoneWidgetPick.init(key:)).map { pick in
            guard let space = spaces.first(where: { $0.id == pick.space }), let w = store?.content(space.id)?.widget(pick.widget) else { return PhoneWidgetEntity(gone: pick) }
            return PhoneWidgetEntity(w, of: space)
        }
    }

    /// Each Space's widgets under its name.
    @MainActor
    func suggestedEntities() async throws -> IntentItemCollection<PhoneWidgetEntity> { await sections { _ in true } }

    @MainActor
    func entities(matching text: String) async throws -> IntentItemCollection<PhoneWidgetEntity> {
        await sections { $0.title.localizedCaseInsensitiveContains(text) }
    }

    /// What a place shows until someone picks for it: the widget the app was asked to put there, else the first there
    /// is, and from then on the same one (`PhoneWidgetStore.start`).
    @MainActor
    func defaultResult() async -> PhoneWidgetEntity? {
        guard let reader = PhoneWidgetReader.shared, let store = try? ShareAccess.widgets() else { return nil }
        let spaces = reader.connections()
        if let pick = store.start() {
            guard let space = spaces.first(where: { $0.id == pick.space }), let w = store.content(space.id)?.widget(pick.widget) else { return PhoneWidgetEntity(gone: pick) }
            return PhoneWidgetEntity(w, of: space)
        }
        for space in spaces.sorted(by: { $0.isDefault && !$1.isDefault }) {
            guard let w = await reader.content(space).content?.widgets.first else { continue }
            try? store.start(with: PhoneWidgetPick(space: space.id, widget: w.id), at: Date(), placed: [])
            return PhoneWidgetEntity(w, of: space)
        }
        return nil
    }

    @MainActor
    private func sections(_ fits: (PhoneWidgetEntity) -> Bool) async -> IntentItemCollection<PhoneWidgetEntity> {
        guard let reader = PhoneWidgetReader.shared else { return IntentItemCollection(items: []) }
        var sections: [IntentItemSection<PhoneWidgetEntity>] = []
        // All at the same time: iOS does not wait long, and one that does not answer would hold up the others.
        let reads = reader.connections().map { space in (space, Task { await reader.content(space) }) }
        for (space, read) in reads {
            let (outcome, content) = await read.value
            guard outcome == .read || outcome == .unreachable else { continue }
            let found = (content?.widgets ?? []).map { PhoneWidgetEntity($0, of: space) }.filter(fits)
            if !found.isEmpty { sections.append(IntentItemSection("\(space.name)", items: found.map { IntentItem($0) })) }
        }
        return IntentItemCollection(sections: sections)
    }
}
