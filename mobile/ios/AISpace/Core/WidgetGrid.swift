import Foundation

/// How many columns and rows of the widget grid a card takes on this device.
struct WidgetSpan: Codable, Hashable {
    var columns: Int
    var rows: Int

    init(columns: Int, rows: Int) {
        self.columns = Swift.min(WidgetGrid.maxColumns, Swift.max(1, columns))
        self.rows = Swift.min(2, Swift.max(1, rows))
    }

    /// A saved span; numbers out of range are brought into it.
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.init(columns: try c.decode(Int.self, forKey: .columns), rows: try c.decode(Int.self, forKey: .rows))
    }

    private enum CodingKeys: String, CodingKey { case columns, rows }
}

/// The widget cards of a wide page (an iPad, a Mac window) without any view: below 700 pt the cards
/// are one column sized by their content, as on a phone (the web panel's breakpoint,
/// `WidgetLayout.oneColumnBelow`); from there the page is a grid of three columns, four from 1040 pt
/// (an iPad on its side). A card spans one or more of the columns and shows a standard or a tall
/// card's rows; the cards wrap into rows in their order, and every card of a row is as tall as the
/// tallest. The spans are this device's own (ScreenStore), as its screens are: the Space's size or
/// frame of a card is only where a card starts from. Foundation only.
enum WidgetGrid {
    static let maxColumns = 4
    /// From this width the grid has four columns.
    static let fourFrom = 1040.0

    /// The grid's columns in a page `width` wide; 1 is the phone's single column.
    static func columns(width: Double) -> Int {
        width < WidgetLayout.oneColumnBelow ? 1 : width < fourFrom ? 3 : 4
    }

    /// Where a card starts from: the Space's frame as its nearest classic size, else its size.
    static func initial(size: String?, frame: WidgetFrame?) -> WidgetSpan {
        let s = WidgetLayout.span(frame.map(WidgetLayout.nearestSize) ?? size)
        return WidgetSpan(columns: s.columns, rows: s.rows)
    }

    /// A span as drawn in a grid of `columns`: no wider than the grid.
    static func fitted(_ span: WidgetSpan, columns: Int) -> WidgetSpan {
        WidgetSpan(columns: Swift.min(span.columns, Swift.max(1, columns)), rows: span.rows)
    }

    /// Rows of card indices: a card goes on the current row while the row's spans fit the grid.
    static func rows(_ spans: [Int], columns: Int) -> [[Int]] {
        var rows: [[Int]] = []
        var cur: [Int] = []
        var used = 0
        for (i, span) in spans.enumerated() {
            let s = Swift.min(Swift.max(1, span), Swift.max(1, columns))
            if !cur.isEmpty && used + s > columns {
                rows.append(cur)
                cur = []
                used = 0
            }
            cur.append(i)
            used += s
        }
        if !cur.isEmpty { rows.append(cur) }
        return rows
    }

    /// The width of a card spanning `span` of `columns` in a page `total` wide, the cards `gap` apart.
    static func width(span: Int, columns: Int, total: Double, gap: Double) -> Double {
        let n = Double(Swift.max(1, columns))
        let s = Double(Swift.min(Swift.max(1, span), Swift.max(1, columns)))
        let column = Swift.max(0, (total - (n - 1) * gap) / n)
        return s * column + (s - 1) * gap
    }

    /// The classic size whose rows a card of this span shows (`WidgetLayout.rows(size:)`).
    static func size(_ span: WidgetSpan) -> String {
        "\(span.columns >= 2 ? 2 : 1)x\(span.rows)"
    }
}
