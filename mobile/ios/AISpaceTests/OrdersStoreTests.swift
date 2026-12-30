import Foundation
import Testing
#if canImport(AISpace)
@testable import AISpace
#endif

/// The Orders page's store and run follower against scripted answers of the Space.
@MainActor
struct OrdersStoreTests {
    let api = SpaceAPI(base: URL(string: "https://space.example")!, cookies: { [] })

    final class Script {
        var reads: [String] = []
        var sent: [(method: String, path: String, body: [String: Any])] = []
        var gets: [String: String] = [:]
        var answers: [String: [(Int, String)]] = [:]

        func read(_ path: String) throws -> Data {
            reads.append(path)
            guard let body = gets[path] else { throw SpaceAPIError.http(404, "not found") }
            return Data(body.utf8)
        }

        func answer(_ method: String, _ path: String, _ body: [String: Any]) -> (Int, Data) {
            sent.append((method, path, body))
            if var queue = answers[path], !queue.isEmpty {
                let a = queue.removeFirst()
                answers[path] = queue
                return (a.0, Data(a.1.utf8))
            }
            return (200, Data(#"{"ok":true}"#.utf8))
        }
    }

    static func topicJSON(_ id: Int, state: String = "done", runId: String? = nil, session: String? = nil, extra: String = "") -> String {
        let run = runId.map { "\"\($0)\"" } ?? "null"
        let sid = session.map { "\"\($0)\"" } ?? "null"
        return #"{"id":\#(id),"title":"Topic \#(id)","sessionId":\#(sid),"runId":\#(run),"state":"\#(state)","summary":"","createdAt":"2026-12-01T09:00:00Z","lastActiveAt":"2026-12-01T10:00:00Z","archived":false\#(extra)}"#
    }

    static func listJSON(_ topics: [String], caps: String = "{}") -> String {
        #"{"ok":true,"settings":{"topicDays":3,"notify":"default"},"channels":["default"],"topics":[\#(topics.joined(separator: ","))],"sorting":1,"full":false,"director":{"model":null,"runtime":"claude"},"capabilities":\#(caps)}"#
    }

    static let team = #"{"ok":true,"members":[{"role":"director","title":"Director","i18n":{"zh":{"title":"总管"}},"agent":"space/director","summary":"","model":null,"permission":"ask","enabled":true,"builtin":true,"updatedAt":"x"},{"role":"engineer","title":"Engineer","agent":"space/engineer","summary":"code","model":"codex/basic","permission":"edit","enabled":true,"builtin":false,"updatedAt":"x"}],"options":[{"value":"claude/basic","runtime":"claude","tier":"basic","model":"haiku"},{"value":"codex/basic","runtime":"codex","tier":"basic","model":"gpt"}],"permissions":["ask","edit","full"],"agents":[{"id":"space/engineer","title":"Engineer"}]}"#

    func store(_ s: Script, defaults: UserDefaults? = nil) -> OrdersStore {
        let d = defaults ?? UserDefaults(suiteName: "orders-tests-\(UUID().uuidString)")!
        return OrdersStore(api: api, seenKey: "seen", defaults: d,
                           fetch: { try s.read($0) },
                           send: { s.answer($0, $1, $2) },
                           sleep: { _ in throw CancellationError() })
    }

    @Test func aFirstOpeningWithoutTopicsOpensNewOrderAndATopicThatLeftCloses() async {
        let s = Script()
        s.gets["/api/orders"] = Self.listJSON([])
        let store = store(s)
        await store.refresh()
        #expect(store.path == [.newOrder])
        #expect(store.list?.sorting == 1)

        s.gets["/api/orders"] = Self.listJSON([Self.topicJSON(1, extra: #","delegations":[]"#)])
        store.path = [.topic(1), .delegation(topic: 1, delegation: 9)]
        await store.refresh()
        // A delegation its topic no longer lists falls back to the topic.
        #expect(store.path == [.topic(1)])
        s.gets["/api/orders"] = Self.listJSON([])
        await store.refresh()
        #expect(store.path.isEmpty)
    }

    @Test func aListAskedBeforeATopicOpenedDoesNotCloseIt() async {
        let s = Script()
        s.gets["/api/orders"] = Self.listJSON([Self.topicJSON(1)])
        var held: CheckedContinuation<Void, Never>?
        var hold = false
        let store = OrdersStore(api: api, seenKey: "seen", defaults: UserDefaults(suiteName: "orders-gen-\(UUID().uuidString)")!,
                                fetch: { path in
                                    let body = try s.read(path)
                                    if hold { hold = false; await withCheckedContinuation { held = $0 } }
                                    return body
                                },
                                send: { s.answer($0, $1, $2) },
                                sleep: { _ in throw CancellationError() })
        await store.refresh()
        store.path = [.topic(1)]
        // A poll's read leaves with the list of before; the new topic opens while it is on its way.
        hold = true
        let poll = Task { await store.refresh() }
        for _ in 0..<50 where held == nil { await Task.yield() }
        s.gets["/api/orders"] = Self.listJSON([Self.topicJSON(1), Self.topicJSON(2)])
        // As after a sent order: a read is asked for (it waits for the one on its way), then the topic opens.
        await store.refresh()
        store.path = [.topic(2)]
        held?.resume()
        await poll.value
        #expect(store.path == [.topic(2)] && store.topic(2) != nil)
        // A list asked for after the change still closes a topic that is gone.
        s.gets["/api/orders"] = Self.listJSON([Self.topicJSON(1)])
        await store.refresh()
        #expect(store.path.isEmpty)
    }

    @Test func aListOfTheOtherShelfIsDropped() async {
        let s = Script()
        s.gets["/api/orders"] = Self.listJSON([Self.topicJSON(1)])
        s.gets["/api/orders?archived=1"] = Self.listJSON([Self.topicJSON(2)])
        var held: CheckedContinuation<Void, Never>?
        var hold = false
        let store = OrdersStore(api: api, seenKey: "seen", defaults: UserDefaults(suiteName: "orders-shelf-\(UUID().uuidString)")!,
                                fetch: { path in
                                    let body = try s.read(path)
                                    if hold { hold = false; await withCheckedContinuation { held = $0 } }
                                    return body
                                },
                                send: { s.answer($0, $1, $2) },
                                sleep: { _ in throw CancellationError() })
        await store.refresh()
        hold = true
        let poll = Task { await store.refresh() }
        for _ in 0..<50 where held == nil { await Task.yield() }
        store.archived = true
        store.path = [.topic(2)]
        held?.resume()
        await poll.value
        for _ in 0..<50 where store.list?.topics.first?.id != 2 { await Task.yield() }
        #expect(store.list?.topics.map(\.id) == [2] && store.path == [.topic(2)])
    }

    @Test func archivedReadsTheArchiveAndPollingStopsWithItsTask() async {
        let s = Script()
        s.gets["/api/orders"] = Self.listJSON([Self.topicJSON(1)])
        s.gets["/api/orders?archived=1"] = Self.listJSON([Self.topicJSON(2)])
        let store = store(s)
        // The scripted sleep throws as a cancelled task's does: one read, then the loop ends.
        await store.poll()
        #expect(s.reads == ["/api/orders"])
        store.archived = true
        await store.refresh()
        #expect(store.topics.map(\.id) == [2])
        #expect(s.reads.last == "/api/orders?archived=1")
    }

    @Test func aNewOrderCarriesItsPillsAndOpensItsTopic() async {
        let s = Script()
        s.gets["/api/orders"] = Self.listJSON([Self.topicJSON(7)])
        s.gets["/api/team"] = Self.team
        s.answers["/api/orders"] = [(201, #"{"ok":true,"order":{"id":3,"label":"Order #3","topic":7,"text":"fix it","via":"type","createdAt":"2026-12-01T10:00:00Z","routedBy":"person","waiting":true}}"#)]
        let store = store(s)
        await store.refresh()
        await store.loadTeam()
        store.newTo = "engineer"
        store.newModel = "codex/basic"
        store.newMode = "plan"
        store.newEffort = "high"
        store.setText("  fix it ", nil)
        let topic = await store.sendOrder(nil, when: .now)
        #expect(topic == 7)
        let body = s.sent.first { $0.path == "/api/orders" }?.body ?? [:]
        #expect(body["text"] as? String == "fix it")
        #expect(body["to"] as? String == "engineer")
        #expect(body["model"] as? String == "codex/basic")
        #expect(body["mode"] as? String == "plan")
        #expect(body["effort"] as? String == "high")
        #expect(body["topic"] == nil && body["when"] == nil)
        #expect(store.path == [.topic(7)])
        #expect(store.text(nil).isEmpty)
    }

    @Test func aFollowUpWhileATurnRunsCanBeQueuedAndARefusalIsShown() async {
        let s = Script()
        s.gets["/api/orders"] = Self.listJSON([Self.topicJSON(4, state: "working")])
        s.gets["/api/orders/topics/4"] = #"{"ok":true,"orders":[{"id":1,"label":"Order #1","topic":4,"text":"later","createdAt":"2026-12-01T10:00:00Z","waiting":true,"queued":true}]}"#
        s.answers["/api/orders"] = [(200, #"{"ok":true,"order":{"id":2,"label":"Order #2","topic":4,"text":"x","createdAt":"2026-12-01T10:00:00Z","waiting":true,"queued":true}}"#), (400, #"{"ok":false,"error":"text is empty"}"#)]
        let store = store(s)
        await store.refresh()
        let t = store.topic(4)!
        store.queueNext = true
        #expect(store.sendWhen(t) == .queue)
        store.setText("then this", t)
        await store.sendOrder(t, when: store.sendWhen(t))
        let body = s.sent.first?.body ?? [:]
        #expect(body["topic"] as? Int == 4 && body["when"] as? String == "queue")
        #expect(!store.queueNext)
        #expect(store.queued(t).map(\.id) == [1])
        store.setText("again", t)
        await store.sendOrder(t, when: .now)
        #expect(store.boxError == "text is empty (HTTP 400)")
        #expect(store.text(t) == "again")
    }

    @Test func anOrderSentAgainAfterALostAnswerKeepsItsId() async {
        let s = Script()
        let ok = #"{"ok":true,"order":{"id":2,"label":"Order #2","topic":4,"text":"x","createdAt":"2026-12-01T10:00:00Z","waiting":false,"queued":false}}"#
        s.answers["/api/orders"] = [(502, "{}"), (200, ok), (200, ok)]
        let store = store(s)
        await store.refresh()
        for _ in 0..<2 {
            store.setText("sum up", nil)
            await store.sendOrder(nil, when: .now)
        }
        store.setText("sum up", nil)
        await store.sendOrder(nil, when: .now)
        let ids = s.sent.filter { $0.path == "/api/orders" }.compactMap { $0.body["id"] as? String }
        #expect(ids.count == 3 && ids[0] == ids[1] && ids[1] != ids[2])
    }

    @Test func slashScheduleWithWordsOpensScheduledInsteadOfSending() async {
        let s = Script()
        let store = store(s)
        store.setText("/schedule every day at 9 sum up", nil)
        await store.sendOrder(nil, when: .now)
        #expect(s.sent.isEmpty)
        #expect(store.page == .scheduled && store.scheduleWords == "every day at 9 sum up")
        await store.command(.board, nil)
        #expect(store.page == .board)
        await store.command(.model, nil)
        #expect(store.pill == .model)
    }

    @Test func aTopicIsReadWithItsLeadsConversation() async {
        let s = Script()
        let lead = #","lead":{"agent":"space/engineer","role":"engineer","title":"Engineer","permission":"edit"}"#
        s.gets["/api/orders"] = Self.listJSON([Self.topicJSON(5, session: "s 1", extra: lead)])
        s.gets["/api/orders/topics/5"] = #"{"ok":true,"orders":[],"delegations":[],"transcript":{"source":"hive","given":true,"lines":[{"at":"x","who":"person","text":"hi"}]}}"#
        s.gets["/api/agents/space/engineer/sessions/s%201"] = #"{"messages":[{"role":"user","text":"hello"},{"role":"ai","text":"hi"}]}"#
        let store = store(s)
        await store.refresh()
        await store.loadTopic(store.topic(5)!)
        #expect(store.topicData?.messages?.count == 2)
        #expect(store.topicData?.imported?.lines.count == 1)
        #expect(s.reads.contains("/api/agents/space/engineer/sessions/s%201"))
    }

    @Test func railChangesAndStopGoToTheirRoutes() async {
        let s = Script()
        s.gets["/api/orders"] = Self.listJSON([Self.topicJSON(3, state: "working", runId: "r1")])
        s.gets["/api/orders/topics/3"] = #"{"ok":true,"orders":[]}"#
        let store = store(s)
        await store.refresh()
        let t = store.topic(3)!
        store.renaming = "  New name "
        await store.rename(t)
        await store.setArchived(t, true)
        await store.move(OrderView(id: 9, label: "Order #9", topic: 3, text: "\nFirst line\nmore", createdAt: "", waiting: false), in: t)
        await store.stopLead(t)
        await store.stopDelegation(12)
        #expect(s.sent.map { "\($0.method) \($0.path)" } == [
            "PATCH /api/orders/topics/3", "PATCH /api/orders/topics/3", "POST /api/orders/9/move",
            "POST /api/agents/space/director/runs/r1/stop", "POST /api/delegations/12/stop",
        ])
        #expect(s.sent[0].body["title"] as? String == "New name")
        #expect(s.sent[1].body["archived"] as? Bool == true)
        #expect(s.sent[2].body["title"] as? String == "First line")
        #expect(store.stopping)
    }

    @Test func settingsRefusedByTheSpaceAreShownReadOnly() async {
        let s = Script()
        s.gets["/api/orders"] = Self.listJSON([])
        s.answers["/api/orders/settings"] = [(403, #"{"ok":false,"error":"orders are the owner's"}"#)]
        let store = store(s)
        await store.saveSettings(["topicDays": 5])
        #expect(store.settingsReadOnly)
        #expect(store.settingsError == "orders are the owner's")
        // The team: a member's Chinese title goes to i18n.zh.
        s.answers["/api/team"] = [(200, Self.team)]
        let m = OrdersMember(role: "engineer", title: "Engineer", agent: "space/engineer", summary: "", permission: .edit, enabled: true, builtin: false)
        await store.renameMember(m, to: "工程师", lang: "zh")
        let body = s.sent.last?.body["members"] as? [[String: Any]]
        #expect(((body?.first?["i18n"] as? [String: Any])?["zh"] as? [String: String])?["title"] == "工程师")
        #expect(store.team?.members.count == 2)
        #expect(OrdersStore.role(of: "ai-design/Designer 2") == "designer-2")
    }

    @Test func wordsBecomeAProposalOrTheFormWhenNoTimeIsRead() async {
        let s = Script()
        s.gets["/api/orders/schedules"] = #"{"ok":true,"schedules":[]}"#
        s.answers["/api/orders/schedules/propose"] = [
            (422, #"{"ok":false,"error":"no time"}"#),
            (200, #"{"ok":true,"proposal":{"title":"Digest","text":"sum up","schedule":{"kind":"cron","expr":"0 9 * * 1-5","tz":"Asia/Seoul"},"nextAt":"2026-12-08T00:00:00.000Z"}}"#),
        ]
        let store = store(s)
        store.scheduleWords = "sum up"
        await store.propose(zone: "Asia/Seoul")
        #expect(store.draft?.text == "sum up")
        #expect(store.scheduleNote?.contains("no time") == true)
        #expect(s.sent.first?.body["timezone"] as? String == "Asia/Seoul")
        store.draft = nil
        await store.propose(zone: "Asia/Seoul")
        #expect(store.proposal?.title == "Digest")
        store.proposalTo = "engineer"
        await store.createProposal()
        let created = s.sent.last!
        #expect(created.method == "POST" && created.path == "/api/orders/schedules")
        #expect(created.body["to"] as? String == "engineer")
        #expect((created.body["schedule"] as? [String: Any])?["tz"] as? String == "Asia/Seoul")
        #expect(store.proposal == nil && store.scheduleWords.isEmpty)
    }

    @Test func theFormSavesAZonedCronOrAnInstantAndEditsKeepTheirZone() async {
        let s = Script()
        s.gets["/api/orders/schedules"] = #"{"ok":true,"schedules":[]}"#
        let store = store(s)
        store.draft = OrdersStore.ScheduleDraft(title: "", text: "x", zone: "Asia/Seoul")
        await store.saveDraft()
        #expect(store.scheduleError == String(localized: "A title and an instruction are needed."))
        store.draft = OrdersStore.ScheduleDraft(title: "T", text: "x", preset: .once(local: "2026-12-08T09:00"), zone: "Asia/Seoul")
        await store.saveDraft()
        #expect((s.sent.last?.body["schedule"] as? [String: Any])?["at"] as? String == "2026-12-08T00:00:00.000Z")
        #expect(s.sent.last?.body["to"] is NSNull)
        let sched = ScheduleView(id: 4, title: "T", text: "x", schedule: .cron(expr: "*/15 * * * *", tz: "America/New_York"), into: "same", enabled: true, createdAt: "")
        store.edit(sched)
        #expect(store.draft?.custom == sched.schedule && store.draft?.zone == "America/New_York")
        await store.saveDraft()
        #expect(s.sent.last?.method == "PATCH" && s.sent.last?.path == "/api/orders/schedules/4")
        #expect(OrdersStore.preset(.once, from: .daily(time: "07:30"), zone: "UTC", now: ISO8601.parse("2026-12-07T23:30:00Z")!) == .once(local: "2026-12-08T09:00"))
        #expect(OrdersStore.preset(.weekly, from: .daily(time: "07:30"), zone: "UTC") == .weekly(day: 1, time: "07:30"))
    }

    @Test func anOpenTopicIsSeenAndTheRecordIsKept() async {
        let s = Script()
        let defaults = UserDefaults(suiteName: "orders-tests-\(UUID().uuidString)")!
        let store = store(s, defaults: defaults)
        let t = TopicView(id: 1, title: "x", state: .done, summary: "", createdAt: "", lastActiveAt: "2999-01-01T00:00:00Z", archived: false)
        #expect(store.isUnread(t))
        store.markSeen(t)
        #expect(!store.isUnread(t))
        #expect(OrdersSeen.parse(defaults.data(forKey: "seen")).topics["1"] == "2999-01-01T00:00:00Z")
    }

    @Test func aRunIsFollowedToItsEndAndItsQuestionsAnswered() async {
        var sent: [String] = []
        var ended = false
        let events = [
            #"{"type":"assistant","message":{"content":[{"type":"text","text":"Looking."}]}}"#,
            #"{"type":"approval_request","id":"q1","tool":"AskUserQuestion","questions":[{"id":"which","question":"Which?","options":[{"label":"A"},{"label":"B"}]}]}"#,
            #"{"type":"delegation","delegation":{"id":3,"label":"Delegation #3","to":{"agent":"space/engineer","role":"engineer","title":"Engineer","machine":""},"state":"running","createdAt":"x"}}"#,
            #"{"type":"done"}"#,
        ]
        let follower = RunFollower(api: api,
                                   get: { path in
                                       #expect(path == "/api/agents/space/director/runs/r1")
                                       return Data(#"{"run":{"status":"running","message":"go","startedAt":1000}}"#.utf8)
                                   },
                                   events: { path in
                                       #expect(path == "/api/agents/space/director/runs/r1/events?after=0")
                                       return AsyncThrowingStream { c in
                                           for (i, e) in events.enumerated() { c.yield(SSEMessage(id: i + 1, data: e)) }
                                           c.finish()
                                       }
                                   },
                                   send: { path, _ in sent.append(path) })
        await follower.follow(base: "/api/agents/space/director", runID: "r1") { ended = true }
        #expect(ended && !follower.live)
        #expect(follower.message == "go" && follower.startedAt == 1000)
        #expect(follower.steps.contains { $0.kind == .delegation && $0.delegationID == 3 })
        #expect(follower.asks["approval:q1"]?.questions.first?.question == "Which?")
        #expect(OrdersRules.stepLine(follower.steps).isEmpty == false)
        #expect(await follower.answer("q1", allow: true, answers: ["which": ["A"]]) == nil)
        #expect(sent == ["/api/agents/space/director/runs/r1/approvals/q1"])
    }

    @Test func aRunThatIsNotRunningIsNotRead() async {
        var opened = false
        let follower = RunFollower(api: api, get: { _ in Data(#"{"run":{"status":"done"}}"#.utf8) },
                                   events: { _ in opened = true; return AsyncThrowingStream { $0.finish() } })
        await follower.follow(base: "/api/agents/space/director", runID: "r1")
        #expect(!opened && !follower.live)
    }
}
