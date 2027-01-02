import Foundation
import Testing
#if canImport(AISpace)
@testable import AISpace
#endif

private func card(_ json: String = WidgetInteractTests.todo) -> CatalogWidget {
    let c = try? Catalogue.decode(CataloguePayload(apps: Data(#"{"ok":true,"apps":[]}"#.utf8), agents: Data(#"{"agents":[]}"#.utf8),
                                                    widgets: Data(#"{"ok":true,"widgets":[\#(json)]}"#.utf8),
                                                    peers: nil, layout: nil, router: nil, fetchedAt: Date()))
    return c!.widgets[0]
}

private func blocks(_ json: String) -> [WidgetBlock] {
    (try? JSONDecoder().decode(Lossy<WidgetBlock>.self, from: Data(json.utf8)))?.elements ?? []
}

/// Holds the timers until a test lets them go.
@MainActor private final class Timers {
    var waits: [(Double, CheckedContinuation<Void, Never>)] = []
    func sleep(_ s: Double) async { await withCheckedContinuation { waits.append((s, $0)) } }
    func fire() { let w = waits; waits = []; for (_, c) in w { c.resume() } }
}

@MainActor
struct WidgetCardStoreTests {
    private func settle() async { for _ in 0..<5 { await Task.yield() } }

    private func defaults() -> UserDefaults {
        let d = UserDefaults(suiteName: "widget-card-\(UUID().uuidString)")!
        return d
    }

    @Test func requestsGoToTheSpacesOwnRoutes() {
        #expect(WidgetRequest.path(app: "todo", name: "to day", "action") == "/api/widgets/todo/to%20day/action")
        let add = WidgetAction(id: "add", kind: .input, label: .plain("Add"))
        #expect(WidgetRequest.actionBody(add) as NSDictionary == ["action": "add"])
        #expect(WidgetRequest.actionBody(WidgetAction(id: "a", kind: .button, label: .plain("A"))) as NSDictionary == ["action": "a"])
        // A check says what it is to be, not only that it was touched.
        #expect(WidgetRequest.actionBody(WidgetAction(id: "a", kind: .check, label: .plain("A"))) as NSDictionary == ["action": "a", "done": true])
        #expect(WidgetRequest.actionBody(WidgetAction(id: "a", kind: .check, label: .plain("A"), done: true)) as NSDictionary == ["action": "a", "done": false])
        let long = String(repeating: "x", count: 2100)
        #expect((WidgetRequest.actionBody(add, value: long)["value"] as? String)?.count == 2000)
        #expect(WidgetRequest.message(.plain("")) == nil)
        #expect(WidgetRequest.message(.plain(String(repeating: "m", count: 300)))?.count == 200)
    }

    @Test func aTrendsReadoutIsThePointsValueAndDate() {
        let b = blocks(#"[{"type":"trend","label":"Visits","points":[{"t":"2026-12-01","v":12},{"t":"2026-12-02T09:30:00Z","v":null}]},{"type":"metric","label":"x","value":1}]"#)
        let r = WidgetInteract.readout(b[0], point: 0, lang: "en")
        #expect(r?.value == "12" && r?.date.contains("2026") == true)
        let timed = WidgetInteract.readout(b[0], point: 1, lang: "en")
        #expect(timed?.value == nil && timed?.date.isEmpty == false)
        #expect(WidgetInteract.readout(b[0], point: 5) == nil)
        #expect(WidgetInteract.readout(b[1], point: 0) == nil)
    }

    @Test func theChosenViewIsRememberedAndResetsThePage() {
        let d = defaults(), w = card()
        let s = WidgetCardStore(api: nil, defaults: d)
        #expect(s.view(of: w)?.id == "today")
        s.page = 2
        s.choose("week", on: w)
        #expect(s.page == 0 && s.view(of: w)?.id == "week")
        #expect(s.blocks(of: w).first?.value == 9)
        #expect(WidgetCardStore(api: nil, defaults: d).view(of: w)?.id == "week")
    }

    @Test func aChangedValueFlashesOnceForItsView() async {
        let t = Timers()
        let s = WidgetCardStore(api: nil, defaults: defaults(), sleep: t.sleep)
        let a = blocks(#"[{"type":"metric","label":"Open","value":3}]"#), b = blocks(#"[{"type":"metric","label":"Open","value":4}]"#)
        s.observe(a, key: "")
        #expect(s.flash == nil)
        s.observe(b, key: "")
        #expect(s.mark(0, key: "") == .up && s.flash?.n == 1)
        // Another view's first payload is no change.
        s.observe(a, key: "week")
        #expect(s.flash?.n == 1)
        await settle()
        t.fire()
        await settle()
        #expect(s.flash == nil)
    }

    @Test func aCheckIsTickedWhileSentAndTheAnswerReplacesTheCard() async {
        var sent: [(String, NSDictionary)] = []
        let updated = card().with(title: "After")
        let t = Timers()
        let s = WidgetCardStore(api: nil, defaults: defaults(), post: { path, body in
            sent.append((path, body as NSDictionary))
            return .ok(updated, message: .plain("Done."))
        }, sleep: t.sleep)
        var replaced: [String] = []
        s.onUpdate = { replaced.append($0.title) }
        let w = card()
        let check = w.blocks!.elements[1].action!
        let task = Task { await s.request(check, on: w) }
        await settle()
        await task.value
        #expect(sent.map(\.0) == ["/api/widgets/todo/today/action"])
        #expect(sent[0].1 == ["action": "done:1", "done": true])
        #expect(replaced == ["After"] && s.ticked.isEmpty && s.busy == nil)
        #expect(s.note == WidgetCardStore.Note(error: false, text: "Done."))
        await settle()
        #expect(t.waits.map(\.0) == [4])
        t.fire()
        await settle()
        #expect(s.note == nil)
    }

    @Test func aConfirmationComesFirstAndCancelSendsNothing() async {
        var sent = 0
        let t = Timers()
        let s = WidgetCardStore(api: nil, defaults: defaults(), post: { _, _ in sent += 1; return .failed("boom") }, sleep: t.sleep)
        let w = card()
        let restart = w.blocks!.elements[4].action!
        await s.request(restart, on: w)
        #expect(s.asking?.text == "Restart now?" && s.asking?.label == "Restart" && sent == 0)
        await s.answer(false, on: w)
        #expect(s.asking == nil && sent == 0)
        await s.request(restart, on: w)
        await s.answer(true, on: w)
        #expect(sent == 1 && s.note == WidgetCardStore.Note(error: true, text: "Failed: boom"))
        await settle()
        #expect(t.waits.map(\.0) == [6])
        t.fire()
    }

    @Test func aConfirmationForAnActionTheCardNoLongerHasSendsNothing() async {
        var sent = 0
        let s = WidgetCardStore(api: nil, defaults: defaults(), post: { _, _ in sent += 1; return .failed("x") }, sleep: { _ in })
        let w = card()
        await s.request(w.blocks!.elements[4].action!, on: w)
        #expect(s.asking != nil)
        // The card came back without the restart while the question was up.
        let changed = card(WidgetInteractTests.todo.replacingOccurrences(of: #""id":"restart:api""#, with: #""id":"restart:gone""#))
        await s.answer(true, on: changed)
        #expect(sent == 0 && s.asking == nil)
    }

    @Test func theInputSendsItsValueAndEmptiesOnSuccess() async {
        var bodies: [NSDictionary] = []
        let w = card()
        let s = WidgetCardStore(api: nil, defaults: defaults(), post: { _, body in bodies.append(body as NSDictionary); return .ok(w, message: nil) }, sleep: { _ in })
        let input = w.cardActions[0]
        s.draft = "   "
        await s.submit(input, on: w)
        #expect(bodies.isEmpty)
        s.draft = " milk "
        await s.submit(input, on: w)
        #expect(bodies == [["action": "add", "value": "milk"]] && s.draft.isEmpty && s.note == nil)
    }

    @Test func anUndeclaredActionOrAPeersCardSendsNothing() async {
        var sent = 0
        let s = WidgetCardStore(api: nil, defaults: defaults(), post: { _, _ in sent += 1; return .failed("x") }, sleep: { _ in })
        let w = card()
        await s.request(WidgetAction(id: "elsewhere", kind: .button, label: .plain("x")), on: w)
        let peer = card(WidgetInteractTests.todo.replacingOccurrences(of: #""id":"todo/today","#, with: #""id":"lab/todo/today","peer":"lab","#))
        await s.request(w.cardActions[2], on: peer)
        await s.refresh(peer)
        #expect(sent == 0)
    }

    @Test func refreshReplacesTheCardOrSaysWhy() async {
        var paths: [String] = []
        let w = card()
        let s = WidgetCardStore(api: nil, defaults: defaults(), post: { path, body in
            paths.append(path)
            return paths.count == 1 ? .ok(w, message: nil) : .failed("HTTP 502")
        }, sleep: { _ in })
        var n = 0
        s.onUpdate = { _ in n += 1 }
        await s.refresh(w)
        await s.refresh(w)
        #expect(paths == ["/api/widgets/todo/today/refresh", "/api/widgets/todo/today/refresh"])
        #expect(n == 1 && !s.refreshing && s.note?.error == true)
    }

    @Test func copyPutsTheTextOnTheClipboardAndSaysSoBriefly() async {
        let t = Timers()
        var board: [String] = []
        let s = WidgetCardStore(api: nil, defaults: defaults(), sleep: t.sleep, copyText: { board.append($0) })
        s.copy("three", block: 0)
        #expect(board == ["three"] && s.copied == 0)
        await settle()
        #expect(t.waits.first?.0 == 1.5)
        t.fire()
        await settle()
        #expect(s.copied == nil)
    }
}

private extension CatalogWidget {
    func with(title: String) -> CatalogWidget { var c = self; c.title = title; return c }
}
