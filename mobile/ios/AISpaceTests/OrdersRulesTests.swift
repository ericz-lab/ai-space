import Foundation
import Testing
#if canImport(AISpace)
@testable import AISpace
#endif

/// src/web/orders-rules.test.ts, ported: the web desk's tests are the specification of these rules.
struct OrdersRulesTests {
    private final class Counter { var next = 0 }
    private let counter = Counter()

    private func dlg(state: DelegationView.State = .running, createdAt: String = "2026-12-01T10:00:00Z", endedAt: String? = nil,
                     to: DelegationView.To? = nil, notes: [DelegationNote] = []) -> DelegationView {
        counter.next += 1
        let n = counter.next
        return DelegationView(id: n, from: .init(agent: "space/director", session: "s1"),
                              to: to ?? .init(agent: "space/engineer", role: "engineer", title: "Engineer", machine: "", session: nil, runId: "run-\(n)"),
                              state: state, permission: .edit, createdAt: createdAt, endedAt: endedAt, notes: notes)
    }

    private func topic(_ id: Int, _ state: TopicState, _ lastActiveAt: String, _ delegations: [DelegationView]? = nil) -> TopicView {
        TopicView(id: id, title: "Topic \(id)", sessionId: nil, runId: nil, state: state, summary: "", createdAt: "2026-12-01T09:00:00Z",
                  lastActiveAt: lastActiveAt, archived: false, delegations: delegations)
    }

    private func step(_ kind: ChatStep.Kind, _ name: String, _ text: String) -> ChatStep {
        counter.next += 1
        return ChatStep(id: "\(kind):\(counter.next)", kind: kind, title: name, text: text, state: .succeeded)
    }

    private func at(_ iso: String) -> Date { ISO8601.parse(iso)! }

    private func member(_ role: String, _ title: String, zh: String? = nil, enabled: Bool = true) -> OrdersMember {
        OrdersMember(role: role, title: title, i18n: zh.map { ["zh": LocalizedText(title: $0)] }, agent: "space/\(role)", summary: "",
                     model: nil, permission: .ask, enabled: enabled, builtin: false, updatedAt: nil)
    }

    @Test func topicsAreGroupedNeedsYouWorkingEndedMostRecentFirst() {
        let groups = OrdersRules.groups([
            topic(1, .done, "2026-12-01T10:00:00Z"),
            topic(2, .working, "2026-12-01T09:00:00Z"),
            topic(3, .failed, "2026-12-01T12:00:00Z"),
            topic(4, .working, "2026-12-01T11:00:00Z"),
        ])
        #expect(groups.map(\.group) == [.working, .ended])
        #expect(groups.map { $0.topics.map(\.id) } == [[4, 2], [3, 1]])
        #expect(OrdersRules.groups([topic(5, .needsYou, "2026-12-01T08:00:00Z")]).first?.group == .needs)
        #expect(OrdersRules.groups([]).isEmpty)
    }

    @Test func theFirstTopicOpenedNeedsThePersonElseWorksElseIsTheMostRecent() {
        #expect(OrdersRules.defaultTopic([]) == nil)
        #expect(OrdersRules.defaultTopic([topic(1, .done, "2026-12-01T10:00:00Z"), topic(2, .done, "2026-12-01T11:00:00Z")]) == 2)
        #expect(OrdersRules.defaultTopic([topic(1, .done, "2026-12-01T12:00:00Z"), topic(2, .working, "2026-12-01T09:00:00Z")]) == 2)
        #expect(OrdersRules.defaultTopic([topic(1, .working, "2026-12-01T12:00:00Z"), topic(2, .needsYou, "2026-12-01T09:00:00Z")]) == 2)
    }

    @Test func aTopicsDelegationsWaitingFirstThenRunningThenEnded() {
        let oldRun = dlg(createdAt: "2026-12-01T09:00:00Z")
        let newRun = dlg(createdAt: "2026-12-01T11:00:00Z")
        let wait = dlg(state: .waiting, createdAt: "2026-12-01T08:00:00Z")
        let doneEarly = dlg(state: .done, createdAt: "2026-12-01T12:00:00Z", endedAt: "2026-12-01T12:10:00Z")
        let failedLate = dlg(state: .error, createdAt: "2026-12-01T07:00:00Z", endedAt: "2026-12-01T13:00:00Z")
        #expect(OrdersRules.orderDelegations([oldRun, doneEarly, failedLate, newRun, wait]).map(\.id) == [wait.id, newRun.id, oldRun.id, failedLate.id, doneEarly.id])
        #expect(OrdersRules.runningDelegations(topic(1, .working, "2026-12-01T10:00:00Z", [doneEarly, oldRun, wait])).map(\.id) == [wait.id, oldRun.id])
        #expect(OrdersRules.runningDelegations(topic(1, .done, "2026-12-01T10:00:00Z")).isEmpty)
    }

    @Test func aSelectionWhoseTopicLeftClosesADelegationFallsBackToItsTopic() {
        let d = dlg()
        let topics = [topic(1, .working, "2026-12-01T10:00:00Z", [d])]
        #expect(OrdersRules.resolve(nil, topics) == nil)
        #expect(OrdersRules.resolve(.newOrder, []) == .newOrder)
        #expect(OrdersRules.resolve(.topic(1), topics) == .topic(1))
        #expect(OrdersRules.resolve(.topic(2), topics) == nil)
        #expect(OrdersRules.resolve(.delegation(topic: 1, delegation: d.id), topics) == .delegation(topic: 1, delegation: d.id))
        #expect(OrdersRules.resolve(.delegation(topic: 1, delegation: 9999), topics) == .topic(1))
        #expect(OrdersRules.resolve(.delegation(topic: 2, delegation: d.id), topics) == nil)
    }

    @Test func aRunningDelegatesLatestStepAsOneLine() {
        #expect(OrdersRules.stepLine([]) == "")
        #expect(OrdersRules.stepLine([step(.text, "", "Reading the header."), step(.tool, "Bash", "ls -la")]) == "Bash")
        #expect(OrdersRules.stepLine([step(.tool, "Bash", "ls"), step(.text, "", "\n## Found it\nThe header is in app.tsx")]) == "Found it")
        #expect(OrdersRules.stepLine([step(.text, "", "Asking."), step(.approval, "Edit", "app.tsx")]) == "Edit")
        #expect(OrdersRules.stepLine([step(.text, "", "Checking the logs"), step(.text, "", "  \n "), step(.delegation, "", "")]) == "Checking the logs")
        #expect(OrdersRules.stepLine([step(.steer, "", "also the footer")]) == "also the footer")
    }

    @Test func anEndedDelegationsResultAsOneLine() {
        #expect(OrdersRules.resultLine(dlg(state: .done)) == "")
        let d = dlg(state: .done, notes: [
            DelegationNote(seq: 1, at: "2026-12-01T10:00:00Z", kind: "brief", text: "Goal: fix it"),
            DelegationNote(seq: 2, at: "2026-12-01T10:05:00Z", kind: "result", text: "first try"),
            DelegationNote(seq: 3, at: "2026-12-01T10:09:00Z", kind: "result", text: "\n- Fixed **both** headers.\n- Deployed."),
        ])
        #expect(OrdersRules.resultLine(d) == "Fixed both headers.")
        #expect(OrdersRules.firstWords("> quoted\nnext") == "quoted")
    }

    @Test func unreadIsAChangeAfterTheLastLookOrAfterTheRecordBegan() throws {
        let seen = OrdersSeen.empty(now: at("2026-12-01T10:00:00Z"))
        #expect(!seen.isUnread(id: 1, lastActiveAt: "2026-12-01T09:00:00Z"))
        #expect(seen.isUnread(id: 2, lastActiveAt: "2026-12-01T11:00:00Z"))
        let after = seen.marking(id: 2, lastActiveAt: "2026-12-01T11:00:00Z")
        #expect(!after.isUnread(id: 2, lastActiveAt: "2026-12-01T11:00:00Z"))
        #expect(after.isUnread(id: 2, lastActiveAt: "2026-12-01T12:00:00Z"))
        #expect(after.marking(id: 2, lastActiveAt: "2026-12-01T11:00:00Z") == after)
        #expect(OrdersSeen.parse(Data("{nope".utf8), now: at("2026-12-02T00:00:00Z")).since == "2026-12-02T00:00:00.000Z")
        #expect(OrdersSeen.parse(try JSONEncoder().encode(after)) == after)
        var big = seen
        let base = at("2026-12-01T00:00:00Z")
        for i in 0...OrdersSeen.max {
            big = big.marking(id: i, lastActiveAt: OrdersSchedules.isoString(base.addingTimeInterval(Double(i))))
        }
        #expect(big.topics.count == OrdersSeen.max)
        #expect(big.topics["0"] == nil)
    }

    @Test func endedTopicsSplitIntoTodayAndEarlier() {
        let cal = Calendar.current
        let now = cal.date(from: DateComponents(year: 2026, month: 12, day: 7, hour: 15))!
        let today = topic(1, .done, OrdersSchedules.isoString(cal.date(from: DateComponents(year: 2026, month: 12, day: 7, hour: 1))!))
        let yesterday = topic(2, .failed, OrdersSchedules.isoString(cal.date(from: DateComponents(year: 2026, month: 12, day: 6, hour: 23))!))
        let split = OrdersRules.endedSplit([today, yesterday], now: now)
        #expect(split.today == [today] && split.earlier == [yesterday])
    }

    @Test func searchMatchesEveryWordInTitleSummaryOrLeadAnyCase() {
        var a = topic(1, .done, "2026-12-01T10:00:00Z")
        a.title = "Budget sheet"
        a.summary = "Two files"
        var b = topic(2, .done, "2026-12-01T10:00:00Z")
        b.title = "Notes"
        b.lead = LeadView(agent: "space/assistant", role: "researcher", title: "Researcher", i18n: ["zh": LocalizedText(title: "研究员")], permission: .ask)
        let ts = [a, b]
        #expect(OrdersRules.search(ts, "").map(\.id) == [1, 2])
        #expect(OrdersRules.search(ts, "budget FILES").map(\.id) == [1])
        #expect(OrdersRules.search(ts, "研究").map(\.id) == [2])
        #expect(OrdersRules.search(ts, "budget notes").isEmpty)
    }

    @Test func movingThroughTheListAndToTheNextTopicThatNeedsThePerson() {
        let ts = [topic(1, .done, "2026-12-01T12:00:00Z"), topic(2, .needsYou, "2026-12-01T08:00:00Z"), topic(3, .working, "2026-12-01T09:00:00Z"), topic(4, .needsYou, "2026-12-01T07:00:00Z")]
        #expect(OrdersRules.neighbour(ts, nil, step: 1) == 2)
        #expect(OrdersRules.neighbour(ts, nil, step: -1) == 1)
        #expect(OrdersRules.neighbour(ts, 4, step: 1) == 3)
        #expect(OrdersRules.neighbour(ts, 1, step: 1) == nil)
        #expect(OrdersRules.neighbour([], nil, step: 1) == nil)
        #expect(OrdersRules.nextNeedsYou(ts, nil) == 2)
        #expect(OrdersRules.nextNeedsYou(ts, 2) == 4)
        #expect(OrdersRules.nextNeedsYou(ts, 4) == 2)
        #expect(OrdersRules.nextNeedsYou(ts, 3) == 2)
        #expect(OrdersRules.nextNeedsYou([topic(5, .done, "2026-12-01T07:00:00Z")], nil) == nil)
    }

    @Test func aRowsSecondLine() {
        var asking = topic(1, .needsYou, "2026-12-01T10:00:00Z")
        asking.asking = ["Which file?"]
        asking.summary = "x"
        let line = OrdersRules.topicLine(asking, lang: "en")
        #expect(line.kind == .asking && line.text == "Which file?")
        let working = OrdersRules.topicLine(topic(2, .working, "2026-12-01T10:00:00Z", [dlg()]), lang: "en")
        #expect(working.kind == .working && working.text == "Engineer is on it")
        #expect(OrdersRules.topicLine(topic(3, .working, "2026-12-01T10:00:00Z"), lang: "zh").text == "总管 正在处理")
        var done = topic(4, .done, "2026-12-01T10:00:00Z")
        done.summary = "## Done\nAll good."
        let ended = OrdersRules.topicLine(done, lang: "en")
        #expect(ended.kind == .ended && ended.text == "Done")
    }

    @Test func shortTimesAndTheElapsedTimeOfARunningTurn() {
        let now = at("2026-12-07T12:00:00Z")
        #expect(OrdersRules.shortAgo("2026-12-07T11:59:40Z", lang: "en", now: now) == "now")
        #expect(OrdersRules.shortAgo("2026-12-07T11:55:00Z", lang: "en", now: now) == "5m")
        #expect(OrdersRules.shortAgo("2026-12-07T09:00:00Z", lang: "zh", now: now) == "3 小时")
        #expect(OrdersRules.shortAgo("2026-12-05T12:00:00Z", lang: "en", now: now) == "2d")
        #expect(OrdersRules.shortAgo("bad", lang: "en", now: now) == "")
        let ms = now.timeIntervalSince1970 * 1000
        #expect(OrdersRules.elapsed(since: ms - 65_000, now: now) == "1:05")
        #expect(OrdersRules.elapsed(since: ms - 3_725_000, now: now) == "1:02:05")
        #expect(OrdersRules.elapsed(since: ms + 5000, now: now) == "0:00")
    }

    @Test func theLeadsRuntimeAndWhatItTakes() {
        #expect(OrdersRules.leadRuntime(topicRuntime: "codex", chosenModel: "claude/basic") == "codex")
        #expect(OrdersRules.leadRuntime(chosenModel: "claude/basic", memberModel: "codex/basic") == "claude")
        #expect(OrdersRules.leadRuntime(memberModel: "deepseek/basic", director: true, directorRuntime: "claude") == "deepseek")
        #expect(OrdersRules.leadRuntime(director: true, directorRuntime: "claude", agentRuntime: "codex") == "claude")
        #expect(OrdersRules.leadRuntime(agentRuntime: "agy") == "agy")
        #expect(OrdersRules.leadRuntime() == nil)
        let caps = ["deepseek": ChatFeatures(plan: false, effort: false, steer: false)]
        #expect(OrdersRules.features(caps, "deepseek") == ChatFeatures(plan: false, effort: false, steer: false))
        #expect(OrdersRules.features(caps, "claude") == .all)
        #expect(OrdersRules.features(nil, nil) == .all)
    }

    @Test func whileATurnRunsSendSteersAndQueueQueues() {
        #expect(OrdersRules.sendWhen(running: false, canSteer: true, queue: true) == .now)
        #expect(OrdersRules.sendWhen(running: true, canSteer: true, queue: false) == .now)
        #expect(OrdersRules.sendWhen(running: true, canSteer: true, queue: true) == .queue)
        #expect(OrdersRules.sendWhen(running: true, canSteer: false, queue: false) == .queue)
    }

    @Test func theSlashCommandsDependOnWhereTheBoxIs() {
        #expect(OrdersRules.slashMatches("/", inTopic: false, running: false, effort: true).map(\.rawValue) == ["new", "plan", "model", "effort", "to", "queue", "schedule", "board", "settings", "help"])
        #expect(OrdersRules.slashMatches("/", inTopic: true, running: true, effort: false).map(\.rawValue) == ["new", "plan", "model", "stop", "queue", "schedule", "rename", "archive", "board", "settings", "help"])
        #expect(OrdersRules.slashMatches("/s", inTopic: false, running: false, effort: true) == [.schedule, .settings])
        #expect(OrdersRules.slashMatches("/zz", inTopic: false, running: false, effort: true).isEmpty)
        #expect(OrdersRules.slashQuery("/sch") == "/sch")
        #expect(OrdersRules.slashQuery("/sch x") == nil)
        let s = OrdersRules.slashWithText("/schedule every day at 9 sum up")
        #expect(s?.command == .schedule && s?.rest == "every day at 9 sum up")
        #expect(OrdersRules.slashWithText("/nope words") == nil)
        #expect(OrdersRules.atQuery("@eng") == "eng")
        #expect(OrdersRules.atQuery("@eng fix") == nil)
        let members = [member("engineer", "Engineer"), member("researcher", "Researcher", zh: "研究员"), member("off", "Off", enabled: false)]
        #expect(OrdersRules.atMatches(members, "").map(\.role) == ["engineer", "researcher"])
        #expect(OrdersRules.atMatches(members, "res").map(\.role) == ["researcher"])
        #expect(OrdersRules.atMatches(members, "研究").map(\.role) == ["researcher"])
    }

    @Test func theBoardsCards() {
        let now = at("2026-12-07T12:00:00Z")
        let waiting = dlg(state: .waiting, createdAt: "2026-12-07T11:00:00Z")
        let running = dlg(state: .running, createdAt: "2026-12-07T11:30:00Z", to: .init(agent: "space/engineer", role: "engineer", title: "Engineer", machine: "david", session: nil, runId: "r"))
        let doneNew = dlg(state: .done, createdAt: "2026-12-07T08:00:00Z", endedAt: "2026-12-07T09:00:00Z")
        let doneOld = dlg(state: .done, createdAt: "2026-12-05T08:00:00Z", endedAt: "2026-12-05T09:00:00Z")
        let ts = [
            topic(1, .needsYou, "2026-12-07T11:00:00Z", [waiting]),
            topic(2, .needsYou, "2026-12-07T11:50:00Z"),
            topic(3, .working, "2026-12-07T11:40:00Z", [running, doneNew]),
            topic(4, .working, "2026-12-07T11:45:00Z"),
            topic(5, .done, "2026-12-07T10:00:00Z", [doneOld]),
            topic(6, .failed, "2026-12-05T10:00:00Z"),
        ]
        let cards = OrdersRules.boardCards(ts, now: now)
        #expect(cards[.needs]?.map(\.key) == ["t2", "d\(waiting.id)"])
        #expect(cards[.working]?.map(\.key) == ["t4", "d\(running.id)"])
        #expect(cards[.done]?.map(\.key) == ["t5", "d\(doneNew.id)"])
        #expect(cards[.working]?[1].agent == "david/space/engineer")
        #expect(OrdersRules.memberState("space/engineer", cards) == .needs(1))
        #expect(OrdersRules.memberState("david/space/engineer", cards) == .working(1))
        #expect(OrdersRules.memberState("space/director", cards) == .needs(1))
        #expect(OrdersRules.memberState("space/nobody", cards) == .idle)
        #expect(OrdersRules.liveKeys(cards, max: 1) == ["t4"])
    }

    @Test func aMembersNameIsTheCurrentTeamsLocalizedByRole() {
        let team = [member("engineer", "Engineer", zh: "工程师")]
        #expect(OrdersRules.memberName("zh", team, role: "engineer", fallback: "Engineer") == "工程师")
        #expect(OrdersRules.memberName("en", team, role: "engineer", fallback: "Old name") == "Engineer")
        #expect(OrdersRules.memberName("zh", team, role: "gone", fallback: "Gone") == "Gone")
        #expect(OrdersRules.memberName("zh", team, role: "", fallback: "Nobody") == "Nobody")
        #expect(OrdersRules.delegateLabel("zh", team, dlg()) == "工程师")
        #expect(OrdersRules.delegateLabel("zh", [], dlg()) == "Engineer")
        #expect(OrdersRules.delegateLabel("zh", [], dlg(to: .init(agent: "space/x", role: "", title: "", machine: "", session: nil, runId: nil))) == "space/x")
        #expect(OrdersRules.topicLine(topic(9, .working, "2026-12-01T10:00:00Z", [dlg()]), lang: "zh", members: team).text == "工程师 正在处理")
    }

    @Test func ordersAddedToARunningTurnArePlacedAfterTheMessageThatStartedIt() {
        func order(_ id: Int, _ text: String, _ runId: String?, waiting: Bool = false, queued: Bool? = nil) -> OrderView {
            OrderView(id: id, label: "Order #\(id)", topic: 2, text: text, via: "type", createdAt: "2026-12-01T10:00:00Z", routedBy: "person", waiting: waiting, queued: queued, runId: runId)
        }
        let history = [
            ChatStored(role: "user", text: "〔Order #7〕\nRun the ping"), ChatStored(role: "ai", text: "finished steered"),
            ChatStored(role: "user", text: "Reply one.\n\nReply two."), ChatStored(role: "ai", text: "one two"),
        ]
        let orders = [order(7, "Run the ping", "r1"), order(8, "Also say steered", "r1"), order(9, "Reply one.", "r2"), order(10, "Reply two.", "r2"), order(11, "Lost", "r9"), order(12, "Still queued", nil, waiting: true, queued: true)]
        let s = OrdersRules.steeredOrders(history, orders)
        #expect(s.after.mapValues { $0.map(\.id) } == [0: [8]])
        #expect(s.live.isEmpty)
        let live = OrdersRules.steeredOrders(Array(history.prefix(2)), Array(orders.prefix(2)) + [order(13, "Start", "r3"), order(14, "Steer now", "r3")], live: ("r3", "Start"))
        #expect(live.live.map(\.id) == [14])
    }

    @Test func theRuntimesStopMarkerIsNotThePersonsMessage() {
        #expect(OrdersRules.isInterruptMark("[Request interrupted by user for tool use]"))
        #expect(OrdersRules.isInterruptMark("[Request interrupted by user]"))
        #expect(!OrdersRules.isInterruptMark("Please [Request interrupted by user] this"))
    }

    @Test func aMarkdownPlanAsAQuestionReadsAsPlainWords() {
        #expect(OrdersRules.plainWords("# Plan: add a line\n\n## Context\nThe **request** is `x`.\n- one\n- two") == "Plan: add a line Context The request is x. one two")
        var t = topic(1, .needsYou, "2026-12-01T10:00:00Z")
        t.asking = ["# Plan ## Context more"]
        #expect(OrdersRules.topicLine(t, lang: "en").text == "Plan Context more")
    }

    @Test func aDelegatesSessionBriefIsTheDelegators() {
        let a = OrdersRules.parseBrief("〔Delegation #3 · from the Director〕\nGoal: fix the header.\nDone when: it shows.")
        #expect(a?.id == 3 && a?.from == "the Director" && a?.text == "Goal: fix the header.\nDone when: it shows.")
        let b = OrdersRules.parseBrief("The page changed since your last turn.\n\n〔Delegation #12 · from space/director〕\nGo on")
        #expect(b?.id == 12 && b?.from == "space/director" && b?.text == "Go on")
        #expect(OrdersRules.parseBrief("please also fix the footer") == nil)
        #expect(OrdersRules.parseBrief("see 〔Delegation #3 · from the Director〕 above") == nil)
    }

    @Test func addedMessagesTheTranscriptDoesNotHoldAreDrawnByThePage() {
        func note(_ kind: String, _ text: String) -> DelegationNote { DelegationNote(seq: 0, at: "", kind: kind, text: text) }
        let notes = [note("brief", "Goal: fix the header."), note("say", "also the label"), note("say", "and  the\nfooter"), note("say", "  ")]
        #expect(OrdersRules.missingSays(notes, ["〔Delegation #3 · from the Director〕\nGoal: fix the header."]).map(\.text) == ["also the label", "and  the\nfooter"])
        #expect(OrdersRules.missingSays(notes, ["Note: also the label", "and the footer"]).isEmpty)
        #expect(OrdersRules.missingSays(notes, []).count == 2)
    }

    // Beyond the web tests: the status line, a result's header, history cut at a running turn.

    @Test func theDirectorsStatusLineIsLeftOutAlsoWhileWritten() {
        #expect(OrdersRules.stripStatus("All done.\n\n〔状态: done〕") == "All done.")
        #expect(OrdersRules.stripStatus("Kept 〔status: done〕 inline") == "Kept 〔status: done〕 inline")
        #expect(OrdersRules.liveWords("Working on it.\n〔状") == "Working on it.")
        #expect(OrdersRules.liveWords("Working on it.\n〔status: wor") == "Working on it.")
        #expect(OrdersRules.personWords("〔Order #3 · via type〕\nFix the header") == "Fix the header")
    }

    @Test func aDeliveredResultNamesItsDelegation() {
        let h = OrdersRules.resultHeader("〔Delegation #4 · engineer · done〕\nFixed.")
        #expect(h?.id == 4 && h?.role == "engineer" && h?.state == "done")
        #expect(OrdersRules.resultBody("〔Delegation #4 · engineer · done〕\nFixed.") == "Fixed.")
        #expect(OrdersRules.resultHeader("Fixed.") == nil)
    }

    @Test func aTranscriptIsCutAtTheRunningTurnsMessage() {
        let history = [ChatStored(role: "user", text: "a"), ChatStored(role: "ai", text: "b"), ChatStored(role: "user", text: "〔Order #2〕\nfix it"), ChatStored(role: "ai", text: "partial")]
        #expect(OrdersRules.historyBeforeRun(history, message: "fix it").count == 2)
        #expect(OrdersRules.historyBeforeRun(history, message: nil).count == 4)
        #expect(OrdersRules.agentPath("space/engineer") == "/api/agents/space/engineer")
        #expect(OrdersRules.agentPath("space/engineer", machine: "david") == "/api/peers/david/agents/space/engineer")
    }

    @Test func aRestoredDelegateStartCallIsItsDelegation() {
        #expect(ChatRows.delegationStarted(input: "space delegate start engineer --brief x", output: "Delegation #7 started (engineer)", failed: false) == 7)
        #expect(ChatRows.delegationStarted(input: "ls", output: "Delegation #7 started", failed: false) == nil)
        #expect(ChatRows.delegationStarted(input: "space delegate start x", output: "error", failed: false) == nil)
        var reply = ChatReply()
        reply.apply(#"{"type":"delegation","delegation":{"id":5,"label":"Delegation #5","to":{"role":"engineer"},"state":"running"}}"#)
        reply.apply(#"{"type":"delegation","delegation":{"id":5,"label":"Delegation #5","to":{"role":"engineer"},"state":"done"}}"#)
        #expect(reply.steps.count == 1)
        #expect(reply.steps.first?.kind == .delegation && reply.steps.first?.delegationID == 5)
        #expect(reply.steps.first?.output.contains("\"done\"") == true)
    }
}
