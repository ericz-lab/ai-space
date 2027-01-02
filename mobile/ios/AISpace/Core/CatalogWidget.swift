import Foundation

/// An array that drops the elements it cannot decode instead of failing as a whole.
struct Lossy<Element: Decodable>: Decodable {
    var elements: [Element]

    init(from decoder: Decoder) throws {
        var container = try decoder.unkeyedContainer()
        var out: [Element] = []
        while !container.isAtEnd {
            if let value = try? container.decode(Element.self) { out.append(value) } else { _ = try? container.decode(Skipped.self) }
        }
        elements = out
    }

    private struct Skipped: Decodable {}
}

extension Lossy: Equatable where Element: Equatable {}
extension Lossy: Hashable where Element: Hashable {}

/// A widget as `GET /api/widgets` lists it (src/space/panel/widgets.ts `WidgetView`), for the app's cards and for
/// the Home Screen widget, which reads that route alone.
struct CatalogWidget: Decodable, Hashable, Identifiable {
    struct Item: Decodable, Hashable {
        var text: String
        var url: String?
        var time: String?
    }

    var id: String
    var peer: String?
    var stale: Bool?
    var app: String
    var name: String
    var title: String
    var i18n: I18n?
    var icon: String?
    var link: String?
    var kind: String?
    /// The card size the operator or the manifest chose: 1x1, 2x1, 1x2 or 2x2.
    var size: String?
    var ok: Bool?
    var items: [Item]?
    /// A state card instead of the list (Core/WidgetBlocks.swift); empty or absent means the list.
    var blocks: Lossy<WidgetBlock>?
    var asOf: String?
    var staleAfterMs: Double?
    var error: String?
    /// The read-only switches inside the card; read leniently (Core/WidgetInteract.swift), so an
    /// older Space without them, or a malformed one, leaves the card as it was.
    var views: Lenient<Lossy<WidgetViewDef>>?
    /// The card's own write-back controls.
    var actions: Lenient<Lossy<WidgetAction>>?
    /// The frame the stepless layout keeps for the card (Core/WidgetLayout.swift); nil without one.
    var frame: Lenient<WidgetFrame>?
    /// The conversation a tap on a made widget opens.
    var conversation: Lenient<String>?

    func displayTitle(lang: String = Lang.current) -> String { Lang.pick(title, i18n, \.title, lang: lang) }
}
