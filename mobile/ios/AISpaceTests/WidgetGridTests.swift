import Foundation
import Testing
#if canImport(AISpace)
@testable import AISpace
#endif

/// The widget grid of a wide page (an iPad): its columns by width, the rows the cards wrap into,
/// a card's width, and the spans this device keeps.
struct WidgetGridTests {
    @Test func threeOrFourColumnsByWidthAndOneOnAPhone() {
        // A phone, and an iPad's narrow split: one column.
        for w in [288.0, 361, 398, 699] { #expect(WidgetGrid.columns(width: w) == 1) }
        // An iPad upright (mini 712, 11-inch 802, 13-inch 992 of content): three.
        for w in [700.0, 712, 802, 992, 1039] { #expect(WidgetGrid.columns(width: w) == 3) }
        // On its side (mini 1101, 11-inch 1162, 13-inch 1334): four.
        for w in [1040.0, 1101, 1162, 1334, 2000] { #expect(WidgetGrid.columns(width: w) == 4) }
    }

    @Test func aCardStartsFromTheSpacesSizeOrFrame() {
        #expect(WidgetGrid.initial(size: nil, frame: nil) == WidgetSpan(columns: 1, rows: 1))
        #expect(WidgetGrid.initial(size: "2x1", frame: nil) == WidgetSpan(columns: 2, rows: 1))
        #expect(WidgetGrid.initial(size: "1x2", frame: nil) == WidgetSpan(columns: 1, rows: 2))
        #expect(WidgetGrid.initial(size: "odd", frame: nil) == WidgetSpan(columns: 1, rows: 1))
        // A frame says more than the size beside it: two thirds of the area and 620 tall is 2x2.
        #expect(WidgetGrid.initial(size: "1x1", frame: WidgetFrame(w: 2.0 / 3, h: 620)) == WidgetSpan(columns: 2, rows: 2))
        #expect(WidgetGrid.initial(size: "2x2", frame: WidgetFrame(w: 0.25, h: 300)) == WidgetSpan(columns: 1, rows: 1))
    }

    @Test func spansStayInRange() {
        #expect(WidgetSpan(columns: 0, rows: 0) == WidgetSpan(columns: 1, rows: 1))
        #expect(WidgetSpan(columns: 9, rows: 9) == WidgetSpan(columns: 4, rows: 2))
        #expect(WidgetGrid.fitted(WidgetSpan(columns: 4, rows: 2), columns: 3) == WidgetSpan(columns: 3, rows: 2))
        #expect(WidgetGrid.fitted(WidgetSpan(columns: 2, rows: 1), columns: 4) == WidgetSpan(columns: 2, rows: 1))
        let saved = try? JSONDecoder().decode(WidgetSpan.self, from: Data(#"{"columns":7,"rows":-1}"#.utf8))
        #expect(saved == WidgetSpan(columns: 4, rows: 1))
    }

    @Test func cardsWrapIntoRowsInTheirOrder() {
        #expect(WidgetGrid.rows([], columns: 3).isEmpty)
        #expect(WidgetGrid.rows([1, 1, 1, 1], columns: 3) == [[0, 1, 2], [3]])
        #expect(WidgetGrid.rows([1, 1, 1, 1], columns: 4) == [[0, 1, 2, 3]])
        // A card that does not fit what is left of a row starts the next one.
        #expect(WidgetGrid.rows([2, 2, 1, 1], columns: 3) == [[0], [1, 2], [3]])
        #expect(WidgetGrid.rows([2, 2, 1, 1], columns: 4) == [[0, 1], [2, 3]])
        #expect(WidgetGrid.rows([3, 1, 2], columns: 3) == [[0], [1, 2]])
        // A span wider than the grid counts as the whole row.
        #expect(WidgetGrid.rows([4, 1], columns: 3) == [[0], [1]])
        #expect(WidgetGrid.rows([0, 1], columns: 3) == [[0, 1]])
    }

    @Test func widthsFillARowExactly() {
        for (total, gap) in [(802.0, 22.0), (992, 22), (1162, 12), (1334, 22)] {
            let n = WidgetGrid.columns(width: total)
            let one = WidgetGrid.width(span: 1, columns: n, total: total, gap: gap)
            #expect(abs(Double(n) * one + Double(n - 1) * gap - total) < 1e-6)
            #expect(abs(WidgetGrid.width(span: n, columns: n, total: total, gap: gap) - total) < 1e-6)
            // Two columns are two cards and the gap between them.
            #expect(abs(WidgetGrid.width(span: 2, columns: n, total: total, gap: gap) - (2 * one + gap)) < 1e-6)
            #expect(abs(WidgetGrid.width(span: 9, columns: n, total: total, gap: gap) - total) < 1e-6)
        }
    }

    @Test func aSpanShowsAClassicSizesRows() {
        #expect(WidgetGrid.size(WidgetSpan(columns: 1, rows: 1)) == "1x1")
        #expect(WidgetGrid.size(WidgetSpan(columns: 3, rows: 1)) == "2x1")
        #expect(WidgetGrid.size(WidgetSpan(columns: 1, rows: 2)) == "1x2")
        #expect(WidgetGrid.size(WidgetSpan(columns: 4, rows: 2)) == "2x2")
    }
}

@MainActor
struct WidgetSpanStoreTests {
    let file = FileManager.default.temporaryDirectory.appendingPathComponent("aispace-spans-\(UUID().uuidString)/screens.json")
    let a = UUID()
    let b = UUID()
    let panel = [PanelScreen(id: "home", items: ["app:todo", "widget:todo/today"])]

    @Test func aSpanIsKeptPerSpaceAndSurvivesTheScreensChanging() {
        let store = ScreenStore(fileURL: file)
        #expect(store.span("todo/today", a) == nil)
        store.setSpan(WidgetSpan(columns: 2, rows: 2), widget: "todo/today", a)
        #expect(store.span("todo/today", a) == WidgetSpan(columns: 2, rows: 2))
        #expect(store.span("todo/today", b) == nil)
        // Resizing before the first catalogue does not stop the panel's screens being copied.
        store.seed(a, from: panel)
        #expect(store.screens(a) == panel)
        store.edit(a) { Screens.pin($0, Screens.home, "app:notes") }
        store.reset(a, from: panel)
        #expect(store.span("todo/today", a) == WidgetSpan(columns: 2, rows: 2))
        #expect(ScreenStore(fileURL: file).span("todo/today", a) == WidgetSpan(columns: 2, rows: 2))
        store.setSpan(nil, widget: "todo/today", a)
        #expect(store.span("todo/today", a) == nil)
        #expect(ScreenStore(fileURL: file).span("todo/today", a) == nil)
        #expect(store.screens(a) == panel)
        store.setSpan(WidgetSpan(columns: 3, rows: 1), widget: "todo/today", a)
        store.forget(a)
        #expect(store.span("todo/today", a) == nil)
    }

    @Test func aFileSavedBeforeSpansStillReads() throws {
        try FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
        try Data(#"{"\#(a.uuidString)":{"screens":[{"id":"home","items":["app:todo"]}],"seeded":true}}"#.utf8).write(to: file)
        let store = ScreenStore(fileURL: file)
        #expect(store.screens(a).first?.items == ["app:todo"])
        #expect(store.span("todo/today", a) == nil)
    }
}
