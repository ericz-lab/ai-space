import Foundation
import Testing
#if canImport(AISpace)
@testable import AISpace
#endif

struct HubModelsTests {
    static let tasks = """
    {"ok":true,"tasks":[
      {"id":"t1","app":"todo","name":"backup","source":"manifest","orphaned":false,"enabled":true,
       "schedule":{"kind":"cron","expr":"8 3 * * *"},"target":{"kind":"command","command":"x","env":{"A":"b"}},
       "modelSelectable":false,"timeoutMs":1800000,"triggers":[],"overrides":{},
       "state":{"lastRunAt":"2026-10-13T03:08:00.000Z","lastStatus":"ok","lastDurationMs":812,"consecutiveErrors":0}},
      {"id":"t2","app":"reader","name":"digest","source":"api","orphaned":false,"enabled":true,
       "schedule":{"kind":"every","everyMs":900000},"target":{"kind":"agent"},"modelSelectable":true,
       "triggers":[{"event":"reader/article.saved","debounceMs":5000}],"overrides":{"model":"codex/basic"},"model":"codex/basic","base":{"model":"claude/junior"},
       "state":{"lastStatus":"error","lastError":"boom","consecutiveErrors":3,"pending":{"events":2}}},
      {"id":"t3","app":"reader","name":"paused","enabled":false,"schedule":{"kind":"manual"},"state":{"lastStatus":"error","consecutiveErrors":1}},
      {"id":"t4","app":"gone","name":"old","orphaned":true,"enabled":true,"schedule":{"kind":"manual"}},
      {"id":"t5","app":"todo","name":"live","enabled":true,"schedule":{"kind":"manual"},"state":{"runningAt":"2026-10-13T03:08:00.000Z","lastStatus":"ok"}},
      {"id":"t6","app":"todo","name":"new","schedule":{"kind":"at","at":"2026-11-01T00:00:00.000Z"}},
      {"name":"no id"}
    ]}
    """

    @Test func readsTasksAndTheirStates() throws {
        let tasks = try Hub.rows(SpaceTask.self, "tasks", from: Data(Self.tasks.utf8))
        // A row without an id is skipped, the rest are kept.
        #expect(tasks.map(\.id) == ["t1", "t2", "t3", "t4", "t5", "t6"])
        #expect(tasks.map(\.status) == [.ok, .error(3), .off, .orphaned, .running, .neverRan])
        #expect(tasks.filter(\.isActive).count == 4)
        #expect(tasks.filter(\.isFailing).map(\.id) == ["t2"])
        #expect(tasks[1].triggers?.map(\.event) == ["reader/article.saved"])
        #expect(tasks[1].overrides?.isEmpty == false)
        #expect(tasks[0].overrides?.isEmpty == true)
        #expect(tasks[1].state?.pending?.events == 2)
    }

    @Test func offersATaskOnlyTheModelsItsKindCanRun() throws {
        let options = try Hub.rows(ModelChoice.self, "models", from: Data("""
        {"ok":true,"models":[
          {"value":"claude/basic","runtime":"claude","tier":"basic","model":"haiku","capabilities":{"complete":true,"agent":true}},
          {"value":"slim/basic","runtime":"slim","tier":"basic","model":"luna","capabilities":{"complete":true,"agent":false}}
        ]}
        """.utf8))
        let tasks = try Hub.rows(SpaceTask.self, "tasks", from: Data(Self.tasks.utf8))
        #expect(tasks[1].eligible(options).map(\.value) == ["claude/basic"])
        #expect(tasks[0].eligible(options).map(\.value) == ["claude/basic", "slim/basic"])
        #expect(options[0].label == "claude · Basic · haiku")
    }

    @Test func greysAChoiceThatCannotBePicked() throws {
        let options = try Hub.rows(ModelChoice.self, "options", from: Data("""
        {"ok":true,"options":[
          {"value":"claude/basic","runtime":"claude","tier":"basic","model":"haiku"},
          {"value":"codex/basic","runtime":"codex","tier":"basic","model":"luna","unavailable":"signed-out"},
          {"value":"david:claude/basic","runtime":"david:claude","tier":"basic","model":"haiku","unavailable":"offline"}
        ]}
        """.utf8))
        #expect(options.map(\.isAvailable) == [true, false, false])
        #expect(options[0].shownLabel == "claude · Basic · haiku")
        #expect(options[1].shownLabel == "codex · Basic · luna (not signed in)")
        #expect(options[2].shownLabel.hasSuffix("(offline)"))
        #expect(ModelChoiceText.saved("old/basic") == "old/basic (not available)")

        let prefs = try JSONDecoder().decode(ModelPreferences.self, from: Data("""
        {"defaultModel":"codex/basic","options":[{"value":"claude/basic","runtime":"claude"},{"value":"codex/basic","runtime":"codex","unavailable":"signed-out"}]}
        """.utf8))
        #expect(prefs.canPick("claude/basic"))
        #expect(prefs.canPick(""))
        #expect(!prefs.canPick("codex/basic"))
        #expect(!prefs.canPick("gone/basic"))
    }

    @Test func aMissingKeyIsAnEmptyList() throws {
        #expect(try Hub.rows(TaskRun.self, "runs", from: Data(#"{"ok":true}"#.utf8)).isEmpty)
        let runs = try Hub.rows(TaskRun.self, "runs", from: Data(#"{"runs":[{"id":7,"taskId":"t1","startedAt":1000,"endedAt":3500,"status":"ok","trigger":"event","eventIds":[1,2]}]}"#.utf8))
        #expect(runs.first?.durationMs == 2500)
        #expect(runs.first?.eventIds == [1, 2])
    }

    @Test func readsModelUsageWithItsRowsAndWeeks() throws {
        let usage = try Hub.decode(ModelUsage.self, from: Data("""
        {"ok":true,"window":"24h","backend":"local","totals":{"calls":10,"errors":1,"tokens":1500,"costUsd":0.5,"durationMs":2000},
         "byTag":[{"calls":7,"tokens":1000,"app":"todo","tag":"plan","model":"haiku"},{"calls":3,"tokens":500,"app":"reader","tag":"digest","model":"sonnet"}],
         "byModel":[{"calls":7,"tokens":1000,"model":"haiku"}],
         "history":{"firstAt":"2026-10-01T00:00:00.000Z","totals":{"calls":40,"tokens":9000},
           "days":[{"day":"2026-10-05","tokens":100},{"day":"2026-10-11","tokens":200},{"day":"2026-10-12","tokens":300},{"day":"bad","tokens":9}]}}
        """.utf8))
        #expect(usage.totals.calls == 10)
        #expect(usage.byTag?.elements.map(\.app) == ["todo", "reader"])
        #expect(usage.byTag?.elements.first?.totals.tokens == 1000)
        // 2026-10-05 is a Monday: the 5th and the 11th share a week, the 12th starts the next.
        #expect(usage.weekly(\.tokens).map(\.value) == [300, 300])
        #expect(usage.daysRecorded(now: ISO8601.parse("2026-10-13T12:00:00.000Z")!) == 13)
    }

    @Test func readsAHubsUsageWithItsPeersCalls() throws {
        let usage = try Hub.decode(ModelUsage.self, from: Data("""
        {"ok":true,"window":"24h","backend":"local","space":"home","totals":{"calls":2},
         "byTag":[{"calls":1,"app":"david/draw","tag":"image","model":"gpt-6-luna","machine":"david"},{"calls":1,"app":"todo","tag":"plan","model":"haiku"}],
         "byModel":[{"calls":1,"model":"gpt-6-luna","machine":"david"}],
         "peers":[{"name":"david","ok":true},{"name":"lab","ok":false,"asOf":"2026-10-27T01:00:00.000Z","error":"timeout"},{"name":"old","ok":false,"error":"no ledger"}]}
        """.utf8))
        #expect(usage.space == "home")
        #expect(usage.byTag?.elements.map(\.modelOn) == ["david:gpt-6-luna", "haiku"])
        #expect(usage.byModel?.elements.first?.modelOn == "david:gpt-6-luna")
        #expect(usage.peersOff.map(\.name) == ["lab", "old"])
        #expect(usage.peersOff.first?.asOf != nil)

        let calls = try Hub.rows(ModelCall.self, "calls", from: Data("""
        {"ok":true,"calls":[
          {"id":7,"app":"david/draw","model":"gpt-6-luna","machine":"david","peer":"david","origin":"peer","status":"ok"},
          {"id":7,"app":"todo","model":"haiku","status":"error","error":"boom"}
        ]}
        """.utf8))
        #expect(calls.map(\.modelOn) == ["david:gpt-6-luna", "haiku"])
        // The same id from two ledgers stays two rows.
        #expect(Set(calls.map(\.key)).count == 2)

        let labels = try Hub.rows(AppLabel.self, "apps", from: Data(#"{"apps":[{"id":"david/draw","name":"draw","title":"Draw"},{"name":"todo","title":"Todo"}]}"#.utf8))
        #expect(labels.map { $0.id ?? $0.name } == ["david/draw", "todo"])
    }

    @Test func drawsAppUsageByTimeWhenMeasuredAndByOpensOtherwise() throws {
        let rows = try Hub.rows(AppUsageRow.self, "usage", from: Data("""
        {"ok":true,"usage":[
          {"kind":"app","key":"todo","opens":4,"activeMs":120000,"sessions":4,"lastAt":"2026-10-13T02:00:00.000Z","daily":[{"day":"2026-10-12","opens":1,"activeMs":60000},{"day":"2026-10-13","opens":3,"activeMs":60000}]},
          {"kind":"agent","key":"space/assistant","opens":2,"activeMs":null,"sessions":0,"lastAt":null,"daily":[{"day":"2026-10-13","opens":2,"activeMs":0}]}
        ]}
        """.utf8))
        let now = ISO8601.parse("2026-10-13T12:00:00.000Z")!
        #expect(rows[0].spark(days: 3, now: now) == [0, 60000, 60000])
        #expect(rows[1].spark(days: 3, now: now) == [0, 0, 2])
        #expect(rows[0].averageMs == 30000)
        #expect(rows[1].averageMs == nil)
        #expect(rows[1].id == "agent:space/assistant")
    }

    @Test func readsAPeersAppModelsOrWhyThereAreNone() {
        let fine = PeerAppModels.read(peer: "david", data: Data(#"{"ok":true,"apps":[{"app":"draw","rows":[{"tag":null,"model":"codex/basic","source":"default"}]}],"options":[{"value":"codex/basic","runtime":"codex","tier":"basic","model":"luna"}]}"#.utf8))
        #expect(fine.apps?.map(\.app) == ["draw"])
        #expect(fine.options?.map(\.value) == ["codex/basic"])
        #expect(!fine.isLoading && !fine.old && fine.error == nil)
        // An older core answers with its page.
        #expect(PeerAppModels.read(peer: "david", data: Data("<!doctype html><title>ai-space</title>".utf8)).old)
        #expect(PeerAppModels.read(peer: "david", data: Data(#"{"ok":false,"error":"timeout"}"#.utf8)).error == "timeout")
        #expect(PeerAppModels(peer: "david").isLoading)
        #expect(PeerAppModels.isOlderCore(status: 404, error: "not found"))
        #expect(!PeerAppModels.isOlderCore(status: 404, error: "unknown peer: david"))
        #expect(!PeerAppModels.isOlderCore(status: 502, error: "bad gateway"))
    }

    @Test func readsTheAgentCLIsOfEachMachine() throws {
        let rows = try MachineInventory.decode(Data("""
        {"ok":true,"machines":[
          {"machine":"","via":"local","clis":[
            {"cli":"claude","kind":"claude-code","installed":true,"signedIn":true,"version":"2.1.0","path":"/usr/local/bin/claude","checkedAt":"2026-10-27T01:00:00.000Z","configured":true,"runtimes":["claude"]},
            {"cli":"codex","kind":"codex","installed":true,"signedIn":false,"checkedAt":"2026-10-27T02:00:00.000Z","configured":false,"runtimes":[]},
            {"cli":"dsh","kind":"deepseek","installed":false,"configured":false,"runtimes":[]}
          ]},
          {"machine":"david","via":"peer","stale":true,"clis":[{"cli":"claude","kind":"claude-code","installed":true,"configured":false,"runtimes":[]},{"oops":1}]},
          {"machine":"old","via":"peer","old":true,"clis":[]},
          {"machine":"gpu","via":"ssh","reachable":false,"clis":[{"cli":"codex","kind":"codex","configured":false,"runtimes":[]}]}
        ]}
        """.utf8))
        #expect(rows.map(\.machine) == ["", "david", "old", "gpu"])
        let here = rows[0]
        #expect(here.entries.map(\.state) == [.signedIn, .signedOut, .missing])
        // Only a CLI found here, installed and not yet a runtime, can be added; not one just added.
        #expect(here.entries.map { here.canAdd($0, pending: []) } == [false, true, false])
        #expect(!here.canAdd(here.entries[1], pending: ["codex"]))
        #expect(!rows[1].canAdd(rows[1].entries[0], pending: []))
        #expect(rows[1].entries.count == 1)
        #expect(rows[1].entries[0].state == .installed)
        #expect(rows[3].entries[0].state == .unknown)
        #expect(rows.map(\.isOff) == [false, true, false, true])
        #expect(rows.map(\.note) == [nil, "Offline · last known", "Older ai-space: no list", "Unreachable"])
        #expect(MachineInventory.lastChecked(rows) == ISO8601.parse("2026-10-27T02:00:00.000Z"))
    }

    static let feedback = """
    {"settings":{"enabled":true,"appsDefault":true,"apps":{"notes":"off","bad":"maybe"},"mode":"later","machine":"","model":"claude/intermediate","effort":"huge","errors":false},
     "apps":[{"app":"notes","title":"Notes","zh":"笔记","status":"active","enabled":false},{"app":"todo","title":"Todo","status":"active","enabled":true}],
     "peers":[{"name":"david","ok":true,"synced":false,"error":"timeout","apps":[{"app":"draw","title":"Draw","status":"active","enabled":true}],"counts":{"later":2}},
              {"name":"lab","ok":false,"synced":false,"error":"fetch failed","apps":[],"counts":{}}],
     "machines":[{"value":"","label":"home"},{"value":"david","label":"david"}],
     "models":[{"value":"claude/intermediate","runtime":"claude","tier":"intermediate","model":"opus"}],
     "counts":{"later":3,"queued":0},"shortcut":"Alt+Shift+F"}
    """

    @Test func readsTheFeedbackSettingsLeniently() throws {
        let v = try Hub.decode(FeedbackView.self, from: Data(Self.feedback.utf8))
        #expect(v.settings.enabled && v.settings.mode == "later" && !v.settings.errors)
        // A switch or effort it does not know falls back.
        #expect(v.settings.apps == ["notes": "off"])
        #expect(v.settings.effort == "xhigh")
        #expect(v.apps.map { $0.displayTitle(lang: "zh") } == ["笔记", "Todo"])
        #expect(v.peers.map(\.waiting) == [2, 0])
        #expect(v.waiting == 3)
        #expect(v.title("draw", peer: "david") == "Draw")
        #expect(v.title("gone", peer: nil) == "gone")
        // An older Space without peers still reads.
        let old = try Hub.decode(FeedbackView.self, from: Data(#"{"settings":{},"apps":[],"machines":[],"models":[],"counts":{}}"#.utf8))
        #expect(old.peers.isEmpty && !old.settings.enabled && old.settings.appsDefault && old.shortcut == "Alt+Shift+F")
    }

    @Test func showsAFeedbackChoiceAtOnceAsTheSpaceAppliesIt() throws {
        let v = try Hub.decode(FeedbackView.self, from: Data(Self.feedback.utf8))
        // Back to the default: the app's own switch goes, and it follows the default again.
        let back = v.applying(.app("notes", "default"))
        #expect(back.settings.apps["notes"] == nil)
        #expect(back.apps.map(\.enabled) == [true, true])
        // The main switch off hides every app, a peer's that answers too; one that does not is left as it was.
        let off = v.applying(.enabled(false))
        #expect(off.apps.allSatisfy { $0.enabled == false })
        #expect(off.peers[0].appList.map(\.enabled) == [false])
        #expect(off.peers[1] == v.peers[1])
        let hidden = v.applying(.appsDefault(false))
        #expect(hidden.apps.map(\.enabled) == [false, false])
        #expect(FeedbackChange.app("todo", "on").json["apps"] as? [String: String] == ["todo": "on"])
        #expect(FeedbackChange.model("").json["model"] as? String == "")
    }

    @Test func readsTheRecentFeedbackAndWhatCanBeFixed() throws {
        let items = try Hub.rows(FeedbackItem.self, "items", from: Data("""
        {"ok":true,"items":[
          {"id":1,"peer":"","app":"notes","text":"Button is cut","status":"later","path":"/","todoId":9,"todoPeer":"","todoUrl":null,"runId":null,"runMachine":"","note":null,"createdAt":1790000000000},
          {"id":1,"peer":"david","app":"draw","text":"Slow","status":"failed","todoId":4,"todoUrl":"https://todo.example.com/4","runMachine":"david","note":"build failed\\nmore","createdAt":1790000000000},
          {"id":2,"peer":"","app":"notes","text":"Typo","status":"fixing","todoId":5,"createdAt":1790000000000},
          {"id":3,"peer":"","app":"notes","text":"Nice","status":"accepted","todoId":6,"createdAt":1790000000000},
          {"id":4,"peer":"","app":"notes","text":"No task","status":"recorded","todoId":null,"note":"no todo app","createdAt":1790000000000}
        ]}
        """.utf8))
        #expect(items.map(\.peerName) == [nil, "david", nil, nil, nil])
        #expect(Set(items.map(\.key)).count == 5)
        #expect(items.map(\.canFix) == [true, true, false, false, false])
        #expect(items.map(\.isActive) == [false, false, true, false, false])
        #expect(items[1].shownNote == "build failed")
        #expect(items[4].shownNote == "no todo app")
        #expect(items[0].shownNote == nil)
        #expect(FeedbackItem.statusText("accepted") == "Accepted")
        #expect(FeedbackItem.statusText("dropped") == "Dropped in ai-todo")
    }

    @Test func readsAppModelsEventsAndPackages() throws {
        let models = try Hub.rows(AppModelRows.self, "apps", from: Data(#"{"apps":[{"app":"notes","rows":[{"tag":null,"model":"codex/basic","source":"default"},{"tag":"image","manifest":"codex/intermediate","override":"claude/basic","model":"claude/basic","source":"override-tag"}]}]}"#.utf8))
        #expect(models[0].rows.map(\.id) == ["", "image"])
        #expect(models[0].rows[1].override == "claude/basic")

        let events = try Hub.rows(SpaceEvent.self, "events", from: Data(#"{"events":[{"id":5,"name":"a/b.changed","app":"a","at":"2026-10-13T03:42:58.228Z","data":{"to":23769,"from":1.5,"counts":{"binding":1},"assets":[],"who":"me","on":true}}]}"#.utf8))
        #expect(events[0].preview == #"assets: [] · counts: {"binding":1} · from: 1.5 · on: true"#)

        let catalogue = try Hub.decode(PackageCatalogue.self, from: Data(#"{"spaceId":"c551","apps":[],"remotes":[{"connectionId":"3b06","spaceId":"0d8c","available":true,"apps":[{"app":"voice","title":"Voice","version":"0.1.0","page":true,"url":"/_space/x"}]}]}"#.utf8))
        #expect(catalogue.remotes?.elements.first?.apps?.elements.first?.title == "Voice")
        let links = try Hub.rows(SpaceLink.self, "connections", from: Data(#"{"connections":[{"id":"3b06","remoteSpaceId":"0d8c","direction":"outgoing","apps":[],"enabled":true,"connected":true}]}"#.utf8))
        #expect(links.first?.connected == true)
    }

    @Test func namesAConnectedSpaceAsTheWebPanelDoes() throws {
        let links = try Hub.rows(SpaceLink.self, "connections", from: Data(#"{"connections":[{"id":"c1","remoteSpaceId":"0d8c1234-aaaa","alias":"office","remoteName":"david","peer":{"name":"david","state":"peer"}},{"id":"c2","remoteSpaceId":"9f00aaaa-bbbb","alias":null,"remoteName":"seoul","peer":{"name":"seoul-peer","state":"peer"}},{"id":"c3","remoteSpaceId":"77aa5500-cccc","alias":" ","peer":{"name":"mac","state":"peer"}},{"id":"c4","remoteSpaceId":"12345678-dddd"}]}"#.utf8))
        #expect(links.map(\.name) == ["office", "seoul", "mac", "12345678"])
        #expect(links[2].peer?.state == "peer")

        let catalogue = try Hub.decode(PackageCatalogue.self, from: Data(#"{"spaceId":"c551","remotes":[{"connectionId":"c2","spaceId":"9f00aaaa-bbbb"},{"connectionId":"gone","spaceId":"abcdef0123"}]}"#.utf8))
        let remotes = catalogue.remotes?.elements ?? []
        #expect(remotes.map { SpaceLink.name(of: $0, in: links) } == ["seoul", "abcdef01"])
    }

    @Test func readsTheInboxAndItsFilters() throws {
        let items = try Hub.rows(InboxThread.self, "items", from: Data(#"{"items":[{"thread":"n1","app":"trade","level":"alert","text":"first line\nsecond","count":3,"firstAt":"2026-10-13T03:33:34.175Z","lastAt":"2026-10-13T03:40:00.000Z","action":true,"unread":true,"done":false},{"thread":"n2","app":"trade","title":"Titled","text":"body"}]}"#.utf8))
        #expect(items.map(\.heading) == ["first line", "Titled"])
        #expect(InboxFilter.allCases.map(\.query) == ["filter=focus", "filter=all", "filter=unread", "filter=open&action=1", "filter=done"])
        #expect(InboxThread.firstLine(String(repeating: "x", count: 200)).count == 140)
    }

    @Test func knowsAnOlderSpaceRefusingTheNewFilter() {
        #expect(InboxRules.refusesFocus(SpaceAPIError.http(400, "filter must be one of all, unread, open, done")))
        #expect(!InboxRules.refusesFocus(SpaceAPIError.http(500, "filter must be one of all, unread, open, done")))
        #expect(!InboxRules.refusesFocus(SpaceAPIError.http(400, "limit is not a number")))
        #expect(!InboxRules.refusesFocus(SpaceAPIError.authenticationRequired))
        #expect(!InboxRules.refusesFocus(URLError(.timedOut)))
    }

    @Test func keepsTheThreadBeingReadUnderNewAndUnread() {
        func t(_ id: String, unread: Bool = true) -> InboxThread { InboxThread(thread: id, app: "todo", text: id, unread: unread) }
        let before = [t("a"), t("b"), t("c")]
        let after = [t("a"), t("c")]
        // Read while open: it stays where it was, read.
        let kept = InboxRules.keeping("b", from: before, in: after, filter: .focus)
        #expect(kept.map(\.thread) == ["a", "b", "c"])
        #expect(kept[1].unread == false)
        #expect(InboxRules.keeping("b", from: before, in: after, filter: .unread).map(\.thread) == ["a", "b", "c"])
        // Other views, no thread open, or the Space still lists it: the Space's list as it is.
        #expect(InboxRules.keeping("b", from: before, in: after, filter: .all).map(\.thread) == ["a", "c"])
        #expect(InboxRules.keeping(nil, from: before, in: after, filter: .focus).map(\.thread) == ["a", "c"])
        #expect(InboxRules.keeping("b", from: before, in: [t("b", unread: true)], filter: .focus).first?.unread == true)
        // At the end when the list got shorter.
        #expect(InboxRules.keeping("c", from: before, in: [t("a")], filter: .focus).map(\.thread) == ["a", "c"])
    }

    @Test func turnsAnAppQuietAndBack() {
        #expect(InboxRules.quiet(["trade"], app: "news", true) == ["news", "trade"])
        #expect(InboxRules.quiet(["news", "trade"], app: "news", true) == ["news", "trade"])
        #expect(InboxRules.quiet(["news", "trade"], app: "news", false) == ["trade"])
    }

    @Test func findsAnAgentsChatRoute() {
        #expect(ChatRoute.base(ref: "space/assistant", peer: nil) == "/api/agents/space/assistant")
        #expect(ChatRoute.base(ref: "david/ai-draw/illustrator", peer: "david") == "/api/peers/david/agents/ai-draw/illustrator")
        #expect(ChatRoute.base(ref: "broken", peer: nil) == nil)
    }

    @Test func writesFiguresAsThePanelDoes() {
        #expect(HubFormat.tokens(nil) == "–")
        #expect(HubFormat.tokens(999) == "999")
        #expect(HubFormat.tokens(1234) == "1.2K")
        #expect(HubFormat.tokens(12345) == "12K")
        #expect(HubFormat.tokens(1_234_567) == "1.23M")
        #expect(HubFormat.tokens(12_345_678) == "12.3M")
        #expect(HubFormat.tokens(2_689_400_000) == "2.69B")
        #expect(HubFormat.cost(nil) == "–")
        #expect(HubFormat.cost(0.0021) == "$0.002")
        #expect(HubFormat.cost(5.749) == "$5.75")
        #expect(HubFormat.cost(123.4) == "$123")
        #expect(HubFormat.duration(ms: 812) == "812 ms")
        #expect(HubFormat.duration(ms: nil) == "–")
    }
}
