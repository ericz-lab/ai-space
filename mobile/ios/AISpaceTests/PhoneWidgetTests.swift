import Foundation
import Testing
#if canImport(AISpace)
@testable import AISpace
#endif

private let space = UUID(uuidString: "6F1C2A52-6B0E-4B6A-9C57-3B1F3C9F0A11")!
private let noon = ISO8601.parse("2026-03-10T12:00:00Z")!

private func widget(_ json: String) throws -> CatalogWidget { try JSONDecoder().decode(CatalogWidget.self, from: Data(json.utf8)) }

private func todo(done: Bool = false, extra: String = "") -> String {
    #"{"id":"space/made-abcd1234","app":"space","name":"made-abcd1234","title":"Today","kind":"items","ok":true,"blocks":[{"type":"status","label":"Call Anna","value":"today","action":{"id":"one","kind":"check","label":"Call Anna","done":\#(done)}},{"type":"status","label":"Send it","value":"draft","action":{"id":"two","kind":"button","label":"Send","confirm":"Really?"}}]\#(extra)}"#
}

private func list(_ widgets: String...) -> Data { Data(#"{"ok":true,"widgets":[\#(widgets.joined(separator: ","))]}"#.utf8) }

struct PhoneWidgetRulesTests {
    @Test func theSearchOfThePickerForgivesASpaceAtTheEnd() {
        #expect(PhoneWidgetRules.matches("Shopping", "shopping "))
        #expect(PhoneWidgetRules.matches("今天要做的事", "要做"))
        #expect(PhoneWidgetRules.matches("Shop numbers", " "))
        #expect(!PhoneWidgetRules.matches("Shop numbers", "shopping"))
    }

    @Test func theFirstViewLeadsThenTheBlocksThenTheList() throws {
        let views = #","views":[{"id":"a","label":"A","blocks":[{"type":"metric","label":"First","value":1}]},{"id":"b","label":"B","blocks":[{"type":"metric","label":"Second","value":2}]}]"#
        guard case .block(let first) = try #require(PhoneWidgetRules.lines(widget(todo(extra: views))).first) else { return #expect(Bool(false)) }
        #expect(first.label.text(lang: "en") == "First")
        #expect(try PhoneWidgetRules.lines(widget(todo())).count == 2)
        let items = try PhoneWidgetRules.lines(widget(#"{"id":"n/l","app":"n","name":"l","title":"L","items":[{"text":"One"},{"text":""}]}"#))
        #expect(items == [.item(.init(text: "One"))])
        #expect(PhoneWidgetRules.isList(items))
    }

    @Test func onlyCountsThatMayFitAreTried() throws {
        func lines(_ types: String...) throws -> [PhoneWidgetLine] {
            let blocks = types.map { #"{"type":"\#($0)","label":"L","value":1,"max":2,"points":[{"t":"2026-03-10T11:00:00Z","v":1}]}"# }
            return try PhoneWidgetRules.lines(widget(#"{"id":"a/w","app":"a","name":"w","title":"T","blocks":[\#(blocks.joined(separator: ","))]}"#))
        }
        func counts(_ size: PhoneWidgetSize, _ lines: [PhoneWidgetLine], _ height: Double) -> [Int] {
            PhoneWidgetRules.counts(size, of: lines, isList: PhoneWidgetRules.isList(lines), height: height, line: 18)
        }
        let list = (0..<24).map { PhoneWidgetLine.item(.init(text: "\($0)")) }
        // Eleven lines stand in a large one of 330 points, four in a medium one of 130, and a taller place has more.
        #expect(counts(.large, list, 330).contains(11) && counts(.large, list, 330).count == 4)
        #expect(counts(.medium, list, 130).contains(4))
        #expect(counts(.large, list, 700).first == 20)
        #expect(counts(.large, Array(list.prefix(3)), 330) == [3, 2, 1])
        #expect(counts(.small, Array(list.prefix(1)), 130) == [1] && counts(.large, list, 10) == [1])
        // Rows of a card differ in height: a chart takes more than words, and is heavier to try.
        let trends = try lines("trend", "trend", "trend", "trend", "trend", "trend", "trend", "trend", "trend", "trend", "trend", "trend")
        #expect(counts(.large, trends, 330) == [5, 4, 3, 2, 1])
        let numbers = try lines("metric", "metric", "metric", "metric", "metric", "metric", "metric", "metric", "metric", "metric", "metric", "metric")
        #expect(counts(.large, numbers, 330) == [11, 10, 9, 8, 7])
        #expect(counts(.medium, numbers, 130) == [6, 5, 4, 3, 2])
        #expect(try counts(.large, lines("metric", "progress", "trend", "gauge", "metric"), 330) == [5, 4, 3, 2, 1])
    }

    @Test func dataIsOldByItsOwnWordElseAnHourAfterItWasRead() throws {
        let timed = try widget(todo(extra: #","asOf":"2026-03-10T11:00:00Z","staleAfterMs":600000"#))
        #expect(PhoneWidgetRules.age(timed, readAt: noon, now: noon) == ISO8601.parse("2026-03-10T11:00:00Z"))
        let plain = try widget(todo())
        #expect(PhoneWidgetRules.age(plain, readAt: noon, now: noon.addingTimeInterval(3600)) == nil)
        #expect(PhoneWidgetRules.age(plain, readAt: noon, now: noon.addingTimeInterval(3601)) == noon)
        // Its own word counts for longer than an hour too.
        let slow = try widget(todo(extra: #","asOf":"2026-03-10T11:00:00Z","staleAfterMs":86400000"#))
        #expect(PhoneWidgetRules.age(slow, readAt: noon, now: noon.addingTimeInterval(7200)) == nil)
    }

    @Test func aTimelineMovesWhenThePictureDoes() throws {
        var utc = Calendar(identifier: .gregorian)
        utc.timeZone = TimeZone(identifier: "UTC")!
        let note = PhoneWidgetNote(text: "Done", isError: false, at: noon)
        let at = PhoneWidgetRules.moments(.card(try widget(todo()), readAt: noon), note: note, now: noon, calendar: utc)
        #expect(at == [noon, noon.addingTimeInterval(60), noon.addingTimeInterval(3601), noon.addingTimeInterval(12 * 3600)])
        #expect(PhoneWidgetRules.moments(.spaceGone, note: nil, now: noon, calendar: utc).count == 2)
    }

    @Test func onlyAChecksOwnStateIsSent() throws {
        let w = try widget(todo())
        #expect(PhoneWidgetRules.current("one", done: false, in: w)?.id == "one")
        // Turned over meanwhile; asks first; not there.
        #expect(PhoneWidgetRules.current("one", done: true, in: w) == nil)
        #expect(PhoneWidgetRules.current("two", done: false, in: w) == nil)
        #expect(PhoneWidgetRules.current("three", done: false, in: w) == nil)
        // A peer's widget has no controls, whatever it says.
        #expect(PhoneWidgetRules.current("one", done: false, in: try widget(todo(extra: #","peer":"mac""#))) == nil)
    }

    @Test func aTapGoesToTheConversationElseTheApp() throws {
        func open(_ json: String) throws -> String { PhoneWidgetLink.open(try widget(json), space: space).absoluteString }
        let tail = "space=\(space.uuidString)"
        #expect(try open(todo(extra: #","conversation":"ab-12","link":"/#/talk/ab-12""#)) == "aispace://talk?id=ab-12&\(tail)")
        #expect(try open(#"{"id":"news/top","app":"news","name":"top","title":"News"}"#) == "aispace://open?app=news&\(tail)")
        #expect(try open(#"{"id":"mac/news/top","peer":"mac","app":"news","name":"top","title":"News"}"#) == "aispace://open?app=mac/news&\(tail)")
        // A place of the shell, and nothing that is none.
        let work = try DeepLink(#require(URL(string: open(#"{"id":"space/work","app":"space","name":"work","title":"W","link":"/#/work"}"#))))
        guard case .place = work else { return #expect(Bool(false)) }
        #expect(try open(#"{"id":"space/x","app":"space","name":"x","title":"W","link":"https://evil.example/#/work"}"#) == "aispace://show?\(tail)")
        #expect(try open(todo(extra: #","conversation":"../x""#)) == "aispace://show?\(tail)")
    }

    @Test func aRowLeadsOnlyToAPageTheWidgetNames() throws {
        let base = URL(string: "https://space.example")!
        let w = try widget(#"{"id":"news/top","app":"news","name":"top","title":"N","items":[{"text":"a","url":"/apps/news/1"},{"text":"b","url":"https://example.org/x"},{"text":"c","url":"tel:123"},{"text":"d","url":"javascript:alert(1)"},{"text":"e","url":"aispace://settings"}]}"#)
        func link(_ i: Int) -> URL? { PhoneWidgetLink.row(w.items?[i].url, of: w, space: space) }
        func target(_ url: URL?) throws -> URL? {
            guard let url, case .widgetRow(let id, let mark) = DeepLink(url), id == w.id else { return nil }
            #expect(DeepLink.space(of: url) == space)
            return PhoneWidgetLink.address(mark, in: w, of: base)
        }
        #expect(try target(link(0))?.absoluteString == "https://space.example/apps/news/1")
        #expect(try target(link(1))?.absoluteString == "https://example.org/x")
        #expect(link(2) == nil && link(3) == nil && link(4) == nil)
        #expect(PhoneWidgetLink.address("0011223344556677", in: w, of: base) == nil)
    }

    @Test func theLinkOfAWidget() {
        func link(_ s: String) -> DeepLink? { URL(string: s).flatMap { DeepLink($0) } }
        #expect(link("aispace://widget?id=space%2Fmade-abcd1234") == .widget(id: "space/made-abcd1234"))
        #expect(link("aispace://widget?id=mac/news/top") == .widget(id: "mac/news/top"))
        #expect(link("aispace://widget?id=news") == nil)
        #expect(link("aispace://widget?id=a%20b/c") == nil)
        #expect(link("aispace://widget") == nil)
        #expect(DeepLink.space(of: URL(string: "aispace://show")!) == nil)
    }

    @Test func aTimeIsTheClockTodayElseTheDay() {
        var utc = Calendar(identifier: .gregorian)
        utc.timeZone = TimeZone(identifier: "UTC")!
        let today = PhoneWidgetClock.text(noon, now: noon.addingTimeInterval(60), lang: "zh", calendar: utc)
        #expect(today.contains("12:00"))
        #expect(PhoneWidgetClock.text(noon, now: noon.addingTimeInterval(86400), lang: "zh", calendar: utc) == "3月10日")
    }

    @Test func aPickIsKeptByItsKey() {
        let pick = PhoneWidgetPick(space: space, widget: "mac/news/top")
        #expect(PhoneWidgetPick(key: pick.key) == pick)
        #expect(PhoneWidgetPick(key: "news/top") == nil)
    }
}

/// A folder of its own, and a Space whose answers the test gives.
@MainActor
private final class Desk {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent("phone-widgets-\(UUID().uuidString)")
    lazy var store = PhoneWidgetStore(directory: folder)
    let connection = Connection(id: space, name: "Home", url: URL(string: "https://space.example")!)
    var spaces: [Connection]
    var cookies: [HTTPCookie]? = []
    var time = noon
    var reads = 0
    var sent: [String] = []
    var answer: () async throws -> Data = { list(todo()) }
    var reply: () async throws -> (status: Int, data: Data) = { (200, Data(#"{"ok":true,"widget":\#(todo(done: true)),"message":"Ticked"}"#.utf8)) }
    lazy var reader = PhoneWidgetReader(
        store: store, spaces: { self.spaces }, session: { _ in self.cookies },
        get: { _ in self.reads += 1; return try await self.answer() },
        post: { _, path, body in self.sent.append("\(path) \(body["action"] ?? "") \(body["done"] ?? "")"); return try await self.reply() },
        now: { self.time })
    let pick = PhoneWidgetPick(space: space, widget: "space/made-abcd1234")

    init() { spaces = [connection] }
    /// Another process with the same files.
    convenience init(like other: Desk) {
        self.init()
        store = other.store
        time = other.time
        answer = { other.reads += 1; return try await other.answer() }
    }
    deinit { try? FileManager.default.removeItem(at: folder) }

    func state() async -> PhoneWidgetState { await reader.state(pick).state }
    var isTicked: Bool {
        guard let w = store.content(space)?.widget(pick.widget) else { return false }
        return PhoneWidgetRules.current("one", done: true, in: w) != nil
    }
}

@MainActor
struct PhoneWidgetReaderTests {
    @Test func oneReadServesAllWidgetsOfASpace() async {
        let desk = Desk()
        desk.answer = { try await Task.sleep(for: .milliseconds(20)); return list(todo()) }
        async let a = desk.state(), b = desk.state(), c = desk.state()
        for state in await [a, b, c] { guard case .card = state else { return #expect(Bool(false)) } }
        #expect(desk.reads == 1)
        desk.time += 200
        _ = await desk.state()
        #expect(desk.reads == 1)
        desk.time += 200
        _ = await desk.state()
        #expect(desk.reads == 2)
    }

    @Test func whatWasReadStaysWhileNobodyAnswers() async throws {
        let desk = Desk()
        desk.answer = { throw URLError(.timedOut) }
        #expect(await desk.state() == .unreachable(space: "Home"))
        desk.time += 60
        desk.answer = { list(todo()) }
        let read = desk.time
        _ = await desk.state()
        desk.time += 7200
        desk.answer = { throw URLError(.timedOut) }
        #expect(await desk.state() == .card(try widget(todo()), readAt: read))
    }

    @Test func signedOutAndGoneAreSaid() async throws {
        let desk = Desk()
        _ = await desk.state()
        desk.time += 600
        desk.answer = { throw SpaceAPIError.authenticationRequired }
        #expect(await desk.state() == .signedOut(space: "Home"))
        // The app signed in and read: the failure of a moment ago does not stand in its way.
        try desk.store.save(list(todo()), at: desk.time, for: space)
        guard case .card = await desk.state() else { return #expect(Bool(false)) }
        desk.cookies = nil
        #expect(await desk.state() == .signedOut(space: "Home"))
        #expect(desk.reads == 2)
        desk.cookies = []
        desk.time += 600
        desk.answer = { throw PhoneWidgetReader.Unpaired() }
        #expect(await desk.state() == .unpaired(space: "Home"))
        desk.time += 600
        desk.answer = { list() }
        #expect(await desk.state() == .widgetGone(space: "Home"))
        desk.spaces = []
        #expect(await desk.state() == .spaceGone)
        #expect(await desk.reader.state(nil).state == .unpicked(noSpace: true))
    }

    @Test func aRefusedSignInTakesTheContentAway() async throws {
        for refusal in [SpaceAPIError.authenticationRequired as Error, PhoneWidgetReader.Unpaired()] {
            let desk = Desk()
            _ = await desk.state()
            desk.time += 600
            desk.answer = { throw refusal }
            _ = await desk.state()
            #expect(desk.store.content(space) == nil)
            // Out of reach a while later: nothing of it is left to show.
            desk.time += 600
            desk.answer = { throw URLError(.timedOut) }
            #expect(await desk.state() == .unreachable(space: "Home"))
            // The app signed in and read while an old question was being refused.
            desk.time += 600
            desk.answer = {
                desk.time += 1
                try desk.store.save(list(todo()), at: desk.time, for: space)
                throw refusal
            }
            _ = await desk.state()
            #expect(desk.store.content(space) != nil)
        }
    }

    @Test func nothingIsKeptOfASpaceThatWasSignedOutOfMeanwhile() async {
        let desk = Desk()
        desk.answer = { desk.cookies = nil; return list(todo()) }
        #expect(await desk.state() == .signedOut(space: "Home"))
        #expect(desk.store.content(space) == nil)
        // Out, and in again before the answer came.
        desk.cookies = []
        desk.time += 60
        desk.answer = { list(todo()) }
        _ = await desk.state()
        desk.time += 600
        desk.answer = { try desk.store.remove(space); return list(todo(done: true)) }
        _ = await desk.state()
        #expect(desk.store.content(space) == nil)
    }

    @Test func aWordAboutATouchDoesNotOutliveTheSignIn() async throws {
        let desk = Desk()
        _ = await desk.state()
        await desk.reader.send("one", done: false, from: desk.pick)
        #expect(await desk.reader.state(desk.pick).note != nil)
        try desk.store.remove(space)
        desk.time += 60
        _ = await desk.state()
        #expect(await desk.reader.state(desk.pick).note == nil)
        // Nor does one whose answer comes after it, whether it is taken or refused.
        for status in [200, 502] {
            desk.reply = {
                try desk.store.remove(space)
                try desk.store.save(list(todo()), at: desk.time, for: space)
                return (status, Data(#"{"ok":\#(status == 200),"error":"No","widget":\#(todo(done: true)),"message":"Ticked"}"#.utf8))
            }
            await desk.reader.send("one", done: false, from: desk.pick)
            #expect(desk.store.content(space)?.notes.isEmpty == true && !desk.isTicked)
        }
        #expect(desk.sent.count == 3)
    }

    @Test func aFailingAppKeepsItsLastWordAndItsAge() async throws {
        let desk = Desk()
        _ = await desk.state()
        desk.time += 600
        desk.answer = { list(#"{"id":"space/made-abcd1234","app":"space","name":"made-abcd1234","title":"Today","kind":"items","ok":false,"error":"down"}"#) }
        #expect(await desk.state() == .card(try widget(todo()), readAt: noon))
        desk.time += 600
        #expect(await desk.state() == .card(try widget(todo()), readAt: noon))
        try desk.store.remove(space)
        guard case .failed(_, "down") = await desk.state() else { return #expect(Bool(false)) }
    }

    @Test func aTickIsSentOnceAndShowsTheAnswer() async {
        let desk = Desk()
        _ = await desk.state()
        desk.reply = { try await Task.sleep(for: .milliseconds(20)); return (200, Data(#"{"ok":true,"widget":\#(todo(done: true)),"message":"Ticked"}"#.utf8)) }
        async let a: Void = desk.reader.send("one", done: false, from: desk.pick)
        async let b: Void = desk.reader.send("one", done: false, from: desk.pick)
        _ = await (a, b)
        #expect(desk.sent == ["/api/widgets/space/made-abcd1234/action one true"])
        #expect(desk.isTicked)
        #expect(await desk.reader.state(desk.pick).note?.text == "Ticked")
        #expect(desk.reads == 1)
        // The picture that was touched is not what is there now.
        await desk.reader.send("one", done: false, from: desk.pick)
        #expect(desk.sent.count == 1)
    }

    @Test func ticksOnTwoRowsBothGoOneAfterTheOther() async {
        let desk = Desk()
        let card = { (a: Bool, b: Bool) in
            #"{"id":"space/made-abcd1234","app":"space","name":"made-abcd1234","title":"T","kind":"items","ok":true,"blocks":[{"type":"status","label":"A","value":"x","action":{"id":"one","kind":"check","label":"A","done":\#(a)}},{"type":"status","label":"B","value":"x","action":{"id":"two","kind":"check","label":"B","done":\#(b)}}]}"#
        }
        var done = Set<String>(), running = 0, most = 0
        desk.answer = { list(card(false, false)) }
        _ = await desk.state()
        desk.reply = {
            running += 1
            most = max(most, running)
            try await Task.sleep(for: .milliseconds(20))
            running -= 1
            done.insert(done.isEmpty ? "one" : "two")
            return (200, Data(#"{"ok":true,"widget":\#(card(done.contains("one"), done.contains("two")))}"#.utf8))
        }
        let first = Task { await desk.reader.send("one", done: false, from: desk.pick) }
        await Task.yield()
        let second = Task { await desk.reader.send("two", done: false, from: desk.pick) }
        _ = await (first.value, second.value)
        #expect(desk.sent.count == 2 && most == 1)
        let w = desk.store.content(space)?.widget(desk.pick.widget)
        #expect(w.flatMap { PhoneWidgetRules.current("two", done: true, in: $0) } != nil)
    }

    @Test func aTickThatFailedIsPutBackWithAWord() async {
        let desk = Desk()
        _ = await desk.state()
        desk.reply = { (502, Data(#"{"ok":false,"error":"The list is locked."}"#.utf8)) }
        await desk.reader.send("one", done: false, from: desk.pick)
        #expect(!desk.isTicked)
        let note = await desk.reader.state(desk.pick).note
        #expect(note?.isError == true && note?.text.contains("The list is locked.") == true)

        // No answer: it may have arrived, so the Space is asked what is true.
        desk.reply = { throw URLError(.timedOut) }
        desk.answer = { list(todo(done: true)) }
        await desk.reader.send("one", done: false, from: desk.pick)
        #expect(desk.sent.count == 2)
        desk.time += 60
        _ = await desk.state()
        #expect(desk.reads == 2 && desk.isTicked)
    }

    @Test func whatCameOfATouchIsDrawnBeforeTheSpaceIsAskedAgain() async {
        let desk = Desk()
        _ = await desk.state()
        desk.time += 1200
        await desk.reader.send("one", done: false, from: desk.pick)
        // The answer was the whole widget, however old the others are.
        #expect(await desk.state() == .card(try! widget(todo(done: true)), readAt: desk.time))
        #expect(desk.reads == 1)
        desk.time += 30
        desk.answer = { list(todo(done: true)) }
        #expect(!(await desk.reader.state(desk.pick).isUnasked))

        desk.time += 1200
        desk.reply = { throw URLError(.timedOut) }
        await desk.reader.send("one", done: true, from: desk.pick)
        let reads = desk.reads, now = await desk.reader.state(desk.pick)
        // The word about it stands at once, and the Space is asked soon after.
        #expect(now.note?.isError == true && now.isUnasked && desk.reads == reads)
        desk.time += 60
        #expect(!(await desk.reader.state(desk.pick).isUnasked) && desk.reads == reads + 1)
    }

    @Test func aTouchWhoseProcessEndedIsAskedAbout() async {
        let desk = Desk()
        _ = await desk.state()
        desk.reply = {
            // What another process finds while this one waits, or after it was ended.
            desk.answer = { list(todo(done: true)) }
            _ = await Desk(like: desk).state()
            throw CancellationError()
        }
        await desk.reader.send("one", done: false, from: desk.pick)
        #expect(desk.reads == 2 && desk.isTicked)
    }

    @Test func aReadFromBeforeATouchDoesNotUndoIt() async {
        let desk = Desk()
        _ = await desk.state()
        desk.time += 600
        desk.answer = {
            let old = list(todo())
            desk.time += 2
            await desk.reader.send("one", done: false, from: desk.pick)
            desk.time += 2
            return old
        }
        _ = await desk.state()
        #expect(desk.isTicked)

        // Nor does it settle a touch that brought no answer.
        desk.time += 600
        desk.reply = { throw URLError(.timedOut) }
        desk.answer = {
            desk.time += 2
            await desk.reader.send("one", done: true, from: desk.pick)
            desk.time += 2
            return list(todo(done: true))
        }
        _ = await desk.state()
        desk.time += 60
        desk.answer = { list(todo()) }
        _ = await desk.state()
        #expect(!desk.isTicked)
    }

    @Test func aTouchWaitsForNoReadThatHangs() async throws {
        let desk = Desk()
        _ = await desk.state()
        desk.time += 600
        desk.answer = { try await Task.sleep(for: .seconds(30)); return list(todo()) }
        async let waiting = desk.state()
        while desk.reads < 2 { await Task.yield() }
        await desk.reader.send("one", done: false, from: desk.pick)
        guard case .card = await waiting else { return #expect(Bool(false)) }
        #expect(desk.isTicked)
        let drawn = await desk.reader.state(desk.pick)
        #expect(drawn.isUnasked && desk.reads == 2)
        // The Space did not fail, and is asked a minute later.
        desk.time += 60
        desk.answer = { list(todo(done: true)) }
        #expect(await !desk.reader.state(desk.pick).isUnasked)
        #expect(desk.reads == 3)
    }

    @Test func nothingIsSentWithoutASignIn() async {
        let desk = Desk()
        _ = await desk.state()
        desk.cookies = nil
        await desk.reader.send("one", done: false, from: desk.pick)
        #expect(desk.sent.isEmpty)
    }

    @Test func theFileHoldsListsOnlyAndNoSignIn() async throws {
        let desk = Desk()
        let cookie = try #require(HTTPCookie(properties: [.name: "CF_Authorization", .value: "secret-value", .domain: "space.example", .path: "/"]))
        desk.cookies = [cookie]
        desk.answer = { list(todo(), #"{"id":"a/page","app":"a","name":"page","title":"P","kind":"html"}"#) }
        _ = await desk.state()
        #expect(desk.store.content(space)?.widgets.map(\.id) == ["space/made-abcd1234"])
        for file in try FileManager.default.contentsOfDirectory(at: desk.folder, includingPropertiesForKeys: nil) {
            #expect(!String(decoding: try Data(contentsOf: file), as: UTF8.self).contains("secret-value"))
        }
    }

    @Test func whatTheHomeScreenNeverDrawsIsNotKept() async throws {
        let desk = Desk()
        let block = { (label: String) in #"{"type":"metric","label":"\#(label)","value":1,"url":"https://a.example/\#(label)","copy":"long text"}"# }
        let sent = #"{"id":"a/w","app":"a","name":"w","title":"T","kind":"items","ok":true,"blocks":[\#(block("other"))],"actions":[{"id":"add","kind":"input","label":"Add"}],"views":[{"id":"!","label":"Bad","blocks":[]},{"id":"day","label":"Day","blocks":[\#(block("day"))]},{"id":"week","label":"Week","blocks":[\#(block("week"))]}]}"#
        desk.answer = { list(sent) }
        _ = await desk.state()
        let kept = try #require(desk.store.content(space)?.widget("a/w")), whole = try widget(sent)
        // The picture is the same.
        var plain = PhoneWidgetRules.lines(whole)
        if case .block(var b) = plain[0] { b.copy = nil; plain[0] = .block(b) }
        #expect(PhoneWidgetRules.lines(kept) == plain && plain.count == 1)
        #expect(kept.views == nil && kept.actions == nil)
    }

    @Test func anAnswerIsTakenApartWithoutReadingItWhole() {
        func elements(_ s: String) -> [String]? { JSONPieces.elements(of: "widgets", in: Data(s.utf8))?.map { String(decoding: $0, as: UTF8.self) } }
        #expect(elements(#" { "ok" : true, "n": -1.5e3, "x": {"widgets": [1]}, "widgets" : [ {"a":"]}\"\\"} , [1,[2]], "s,", 12 ,null ] , "z": 1}"#) == [#"{"a":"]}\"\\"}"#, "[1,[2]]", #""s,""#, "12 ", "null "])
        #expect(elements(#"{"widgets":[]}"#) == [])
        #expect(elements(#"{"widgets":[{"标题":"今天"}]}"#) == [#"{"标题":"今天"}"#])
        for bad in ["", "<html>", "[]", "{}", #"{"ok":true}"#, #"{"widgets":{}}"#, #"{"widgets":[1,2"#, #"{"widgets":[{"a":"]}"#, #"{"widgets":[1,]}"#, #"{"widgets":"x\"#] { #expect(elements(bad) == nil) }
    }

    @Test func aPlaceKeepsTheWidgetItStartedWith() async throws {
        let desk = Desk(), other = PhoneWidgetPick(space: space, widget: "a/other")
        desk.answer = { list(todo(), #"{"id":"a/other","app":"a","name":"other","title":"O","kind":"items"}"#) }
        _ = await desk.state()
        #expect(desk.store.start() == nil)
        // None stands there yet: the last one asked for.
        try desk.store.start(with: other, at: noon, placed: [])
        try desk.store.start(with: desk.pick, at: noon, placed: [])
        #expect(desk.store.start() == desk.pick)
        // iOS asks for it again each time it draws the place.
        try desk.store.start(with: other, at: noon, placed: [desk.pick])
        try desk.store.start(with: other, at: noon, placed: nil)
        try desk.store.endStart(noon.addingTimeInterval(7200), placed: [desk.pick])
        try desk.store.endStart(noon.addingTimeInterval(7200), placed: nil)
        try desk.store.remove(space)
        #expect(desk.store.start() == desk.pick)
        // The person took it off, or picked another for it.
        try desk.store.start(with: other, at: noon, placed: [PhoneWidgetPick(space: space, widget: "a/third")])
        #expect(desk.store.start() == other)
    }

    @Test func aStartNobodyPlacedIsOver() async throws {
        let desk = Desk()
        _ = await desk.state()
        try desk.store.start(with: desk.pick, at: noon, placed: [])
        try desk.store.endStart(noon.addingTimeInterval(600), placed: [])
        #expect(desk.store.start() == desk.pick)
        try desk.store.endStart(noon.addingTimeInterval(7200), placed: [])
        #expect(desk.store.start() == nil)
        // Its widget is gone, or the person signed out.
        try desk.store.start(with: desk.pick, at: noon, placed: [])
        try desk.store.remove(space)
        try desk.store.endStart(noon, placed: [])
        #expect(desk.store.start() == nil)
    }
}
