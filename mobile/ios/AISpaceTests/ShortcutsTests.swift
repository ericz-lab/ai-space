import Foundation
import Testing
#if canImport(AISpace)
@testable import AISpace
#endif

/// The Shortcuts page's rules and store, and universal search's model interpretation.
struct ShortcutsRulesTests {
    static let catalogue = #"""
    {"ok":true,"actions":[
     {"id":"space/calc","app":"space","builtin":true,"title":"Calculator","keywords":["calc"],"effect":"read","available":true,"inputs":[{"name":"expression","type":"text","label":"Expression","required":true}]},
     {"id":"todo/create","app":"todo","builtin":false,"title":"Create todo","description":"Adds a todo","keywords":["todo"],"effect":"write","idempotent":true,"available":true,
      "i18n":{"zh":{"title":"新建待办","keywords":["待办"]}},"inputs":[{"name":"title","type":"text","label":"Title","required":true}]},
     {"id":"todo/create","peer":"mac","app":"todo","builtin":false,"title":"Create todo","keywords":["todo"],"effect":"write","available":true,"inputs":[]},
     {"id":"news/list","app":"news","builtin":false,"title":"News","keywords":["news"],"effect":"read","available":false,"reason":"No provider","inputs":[]},
     {"id":"space/run-task","app":"space","builtin":true,"title":"Run task","keywords":["task"],"effect":"run","available":true,"inputs":[]}
    ]}
    """#

    static let runs = #"""
    {"ok":true,"runs":[
     {"id":3,"requestId":"r3","action":"todo/create","peer":"mac","title":"Create todo","effect":"write","args":{"title":"Write report","date":"tomorrow"},"status":"unknown","error":"timeout","attempts":1,"createdAt":"2026-12-08T10:00:00.000Z"},
     {"id":2,"requestId":"r2","action":"space/run-task","title":"Run task","effect":"run","args":{"task":"daily"},"status":"error","error":"busy","attempts":1,"createdAt":"2026-12-08T09:00:00.000Z",
      "result":{"kind":"task","taskId":"daily","task":"daily-report","startedAt":"2026-12-08T09:00:00.000Z","runId":42,"status":"error","error":"busy"}},
     {"id":1,"requestId":"r1","action":"todo/create","title":"Create todo","effect":"write","args":{"title":"Buy milk"},"status":"running","attempts":1,"createdAt":"2026-12-08T08:00:00.000Z"}
    ]}
    """#

    var actions: [ShortcutAction] { (try? Hub.rows(ShortcutAction.self, "actions", from: Data(Self.catalogue.utf8))) ?? [] }
    var runs: [ShortcutRun] { (try? Hub.rows(ShortcutRun.self, "runs", from: Data(Self.runs.utf8))) ?? [] }

    @Test func theCatalogueListsWhatCanRunAndSearchesEveryLanguage() {
        #expect(actions.count == 5)
        #expect(ShortcutsRules.shown(actions, query: "").map(\.key) == ["space/calc", "todo/create", "mac:todo/create", "space/run-task"])
        #expect(ShortcutsRules.shown(actions, query: "待办").map(\.key) == ["todo/create"])
        #expect(ShortcutsRules.shown(actions, query: "TODO").count == 2)
        #expect(ShortcutsRules.shown(actions, query: "adds a").map(\.key) == ["todo/create"])
        #expect(ShortcutsRules.shown(actions, query: "news").isEmpty)
    }

    @Test func aRunFindsItsActionOnItsMachine() {
        #expect(ShortcutsRules.action(of: runs[0], in: actions)?.key == "mac:todo/create")
        #expect(ShortcutsRules.action(of: runs[2], in: actions)?.key == "todo/create")
        #expect(ShortcutsRules.summary(runs[0]) == "tomorrow · Write report")
        #expect(ShortcutsRules.summary(runs[1]) == "daily-report")
        #expect(runs[1].result?.runId == 42)
    }

    @Test func retryFollowsTheRunsOutcome() {
        let local = ShortcutsRules.action(of: runs[2], in: actions)
        // Lost answer: only an idempotent provider may be asked again (the peer's action is not).
        #expect(!ShortcutsRules.retryable(runs[0], action: ShortcutsRules.action(of: runs[0], in: actions)))
        #expect(ShortcutsRules.retryable(runs[0], action: local))
        // A task that failed is not run again from here.
        #expect(!ShortcutsRules.retryable(runs[1], action: nil))
        #expect(!ShortcutsRules.retryable(runs[2], action: local))
        #expect(ShortcutsRules.pollInterval(runs) == 2 && ShortcutsRules.pollInterval(Array(runs.prefix(2))) == 15)
    }

    @Test func unitsAreCountedAsAPersonCountsThem() {
        #expect(ShortcutsRules.countUnits("明天12点开会") == 6)
        #expect(ShortcutsRules.countUnits("明天 12点开会") == 6)
        #expect(ShortcutsRules.countUnits("tomorrow meeting at 12pm") == 4)
        #expect(ShortcutsRules.countUnits("15:30, 1,234.5!") == 2)
        #expect(ShortcutsRules.countUnits("") == 0)
    }

    @Test func onlyLongerSentencesGoToTheModel() {
        #expect(ShortcutsRules.wantsInterpretation("remind me to call mom tomorrow"))
        #expect(ShortcutsRules.wantsInterpretation("明天下午三点开会"))
        #expect(!ShortcutsRules.wantsInterpretation("news fed"))
        #expect(!ShortcutsRules.wantsInterpretation("明天开会"))
        // Chinese with a few Latin words still counts per character.
        #expect(!ShortcutsRules.wantsInterpretation("todo 写报告"))
        // Arithmetic is the box's own answer.
        #expect(!ShortcutsRules.wantsInterpretation("128 * 3 + 56 - 7 / 2"))
        #expect(ShortcutsRules.looksLikeArithmetic("１２８ × ３") && !ShortcutsRules.looksLikeArithmetic("2026"))
    }

    @Test func theModelsGuessIsReadAndCheckedAgainstTheAgentRows() throws {
        let action = ShortcutInterpretation.read(Data(#"{"ok":true,"skipped":false,"interpretation":{"kind":"action","key":"model:todo/create","action":{"id":"todo/create","title":"Create todo","effect":"write","available":true,"inputs":[]},"args":{"title":"Call mom"}}}"#.utf8))
        guard case .action(let key, let a, let args) = action else { Issue.record("no action"); return }
        #expect(key == "model:todo/create" && a.id == "todo/create" && args["title"] == .string("Call mom"))
        let agent = ShortcutInterpretation.read(Data(#"{"ok":true,"skipped":false,"interpretation":{"kind":"agent","intent":{"id":"news","title":"Financial news","agent":"news/curator","available":true}}}"#.utf8))
        let row = ShortcutAgentIntent(id: "news", title: "Financial news", agent: "news/curator", available: true)
        #expect(agent?.shown(beside: []) == true && agent?.shown(beside: [row]) == false)
        #expect(ShortcutInterpretation.read(Data(#"{"ok":true,"skipped":true,"interpretation":null}"#.utf8)) == nil)
        #expect(ShortcutInterpretation.read(Data(#"{"ok":true,"skipped":false,"interpretation":null,"failed":true}"#.utf8)) == nil)
    }
}

@MainActor
struct ShortcutsStoreTests {
    let api = SpaceAPI(base: URL(string: "https://space.example")!, cookies: { [] })

    @Test func thePageReadsTheCatalogueAndTheRecentRuns() async {
        var reads: [String] = []
        let store = ShortcutsStore(api: api, fetch: { path in
            reads.append(path)
            return Data((path.hasPrefix("/api/shortcuts/actions") ? ShortcutsRulesTests.catalogue : ShortcutsRulesTests.runs).utf8)
        })
        await store.refresh()
        #expect(reads == ["/api/shortcuts/actions", "/api/shortcuts/runs?limit=30"])
        #expect(store.shown.count == 4 && store.runs.map(\.id) == [3, 2, 1])
        store.toggle("mac:todo/create")
        #expect(store.current?.peer == "mac")
        store.toggle("mac:todo/create")
        #expect(store.current == nil)
        store.query = "calc"
        #expect(store.shown.map(\.key) == ["space/calc"])
        // A run is listed under its action's title in the app's language.
        #expect(store.title(store.runs[0]) == "Create todo")
    }

    @Test func runsAreFollowedQuicklyWhileOneRuns() async {
        var intervals: [Double] = []
        var reads = 0
        let store = ShortcutsStore(api: api, fetch: { path in
            if path.hasPrefix("/api/shortcuts/actions") { return Data(ShortcutsRulesTests.catalogue.utf8) }
            reads += 1
            // The running run ends on the second read.
            let body = reads >= 2 ? ShortcutsRulesTests.runs.replacingOccurrences(of: #""status":"running""#, with: #""status":"ok""#) : ShortcutsRulesTests.runs
            return Data(body.utf8)
        })
        await store.refresh()
        let follow = Task { await store.follow(sleep: { s in intervals.append(s); if intervals.count >= 3 { withUnsafeCurrentTask { $0?.cancel() } } }) }
        await follow.value
        #expect(intervals.prefix(2) == [2, 15])
    }

    @Test func aFailedRunsCardRetriesItByItsRoute() async {
        var posted: [String] = []
        let store = ShortcutsStore(api: api, fetch: { path in
            Data((path.hasPrefix("/api/shortcuts/actions") ? ShortcutsRulesTests.catalogue : ShortcutsRulesTests.runs).utf8)
        }, send: { path, _ in
            posted.append(path)
            return Data(#"{"run":{"id":3,"title":"Create todo","status":"ok","effect":"write","createdAt":"2026-12-08T10:00:00.000Z","result":{"kind":"receipt","items":[{"id":"t9","title":"Write report"}]}}}"#.utf8)
        })
        await store.refresh()
        // The run whose answer was lost, on the local, idempotent action.
        let card = store.card(ShortcutRun(id: 3, title: "Create todo", status: "unknown", effect: "write", createdAt: "x", action: "todo/create"))
        #expect(card.canRetry && store.card(store.runs[0]) === card)
        card.retry()
        while card.busy { await Task.yield() }
        #expect(posted == ["/api/shortcuts/runs/3/retry"])
        #expect(card.run?.result?.items?.first?.id == "t9")
    }
}

@MainActor
struct OmniboxInterpretTests {
    let api = SpaceAPI(base: URL(string: "https://space.example")!, cookies: { [] })
    static let guess = #"{"ok":true,"skipped":false,"interpretation":{"kind":"action","key":"model:todo/create","action":{"id":"todo/create","title":"Create todo","effect":"write","available":true,"inputs":[]},"args":{}}}"#

    @Test func shortTextNeverAsksTheModel() async {
        var calls = 0
        let store = OmniboxStore(api: api, send: { _, _ in calls += 1; return Data() })
        await store.interpret("news fed")
        #expect(calls == 0 && !store.guessing && store.guess == nil)
    }

    @Test func aLongerSentenceIsReadAfterThePauseWithTheZone() async {
        var bodies: [(String, [String: Any])] = []
        let store = OmniboxStore(api: api, send: { path, body in
            bodies.append((path, body))
            return Data(Self.guess.utf8)
        })
        let text = "remind me to call mom tomorrow"
        let reading = Task { await store.interpret(text) }
        await Task.yield()
        #expect(store.guessing)
        await reading.value
        #expect(bodies.first?.0 == "/api/shortcuts/interpret")
        #expect(bodies.first?.1["text"] as? String == text && bodies.first?.1["timezone"] as? String == TimeZone.current.identifier)
        #expect(store.guessedText == text && !store.guessing)
        if case .action(let key, _, _)? = store.guess { #expect(key == "model:todo/create") } else { Issue.record("no guess") }
        store.clear()
        #expect(store.guess == nil && store.guessedText.isEmpty)
    }

    @Test func typingOnDropsTheOldReadingAndAFailureShowsNothing() async {
        var calls = 0
        let store = OmniboxStore(api: api, send: { _, body in
            calls += 1
            if (body["text"] as? String) == "a much longer sentence for the model" { throw SpaceAPIError.http(503, "Model interpretation is unavailable") }
            return Data(Self.guess.utf8)
        })
        let first = Task { await store.interpret("remind me to call mom tomorrow") }
        await Task.yield()
        first.cancel()
        await first.value
        #expect(calls == 0 && store.guess == nil)
        await store.interpret("a much longer sentence for the model")
        #expect(calls == 1 && store.guess == nil && store.error == nil && !store.guessing)
    }
}
