package dev.aispace.android.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test
import java.time.Instant
import java.time.LocalDateTime
import java.time.ZoneId

/** src/web/orders-rules.test.ts, ported: the specification of the desk's grouping, unread, search, rows, commands and board. */
class OrdersRulesTests {
    private var next = 0L

    private fun dlg(
        state: String = "running",
        createdAt: String = "2026-12-01T10:00:00Z",
        endedAt: String? = null,
        notes: List<DelegationNote> = emptyList(),
        to: DelegationView.To = DelegationView.To("space/engineer", "engineer", "Engineer", "", null, "run-${next + 1}"),
    ): DelegationView {
        next += 1
        return DelegationView(id = next, fromAgent = "space/director", fromSession = "s1", to = to, state = state, permission = Permission.Edit, createdAt = createdAt, endedAt = endedAt, notes = notes)
    }

    private fun topic(id: Long, state: TopicState, lastActiveAt: String, delegations: List<DelegationView> = emptyList()) =
        TopicView(id = id, title = "Topic $id", state = state, createdAt = "2026-12-01T09:00:00Z", lastActiveAt = lastActiveAt, delegations = delegations)

    private fun step(kind: ChatStepKind, name: String, text: String): ChatStep {
        next += 1
        return ChatStep("$kind:$next", kind, title = name, text = text, state = ChatStepState.Succeeded)
    }

    private fun at(iso: String) = Instant.parse(iso)

    @Test fun topicsAreGroupedNeedsWorkingEndedMostRecentFirst() {
        val groups = OrdersRules.topicGroups(listOf(
            topic(1, TopicState.Done, "2026-12-01T10:00:00Z"),
            topic(2, TopicState.Working, "2026-12-01T09:00:00Z"),
            topic(3, TopicState.Failed, "2026-12-01T12:00:00Z"),
            topic(4, TopicState.Working, "2026-12-01T11:00:00Z"),
        ))
        assertEquals(listOf(TopicGroup.Working to listOf(4L, 2L), TopicGroup.Ended to listOf(3L, 1L)), groups.map { it.first to it.second.map { t -> t.id } })
        assertEquals(TopicGroup.Needs, OrdersRules.topicGroups(listOf(topic(5, TopicState.NeedsYou, "2026-12-01T08:00:00Z")))[0].first)
        assertTrue(OrdersRules.topicGroups(emptyList()).isEmpty())
    }

    @Test fun opensTheFirstThatNeedsYouElseWorkingElseMostRecent() {
        assertNull(OrdersRules.defaultTopic(emptyList()))
        assertEquals(2L, OrdersRules.defaultTopic(listOf(topic(1, TopicState.Done, "2026-12-01T10:00:00Z"), topic(2, TopicState.Done, "2026-12-01T11:00:00Z"))))
        assertEquals(2L, OrdersRules.defaultTopic(listOf(topic(1, TopicState.Done, "2026-12-01T12:00:00Z"), topic(2, TopicState.Working, "2026-12-01T09:00:00Z"))))
        assertEquals(2L, OrdersRules.defaultTopic(listOf(topic(1, TopicState.Working, "2026-12-01T12:00:00Z"), topic(2, TopicState.NeedsYou, "2026-12-01T09:00:00Z"))))
    }

    @Test fun delegationsWaitingFirstThenRunningThenEnded() {
        val oldRun = dlg(createdAt = "2026-12-01T09:00:00Z")
        val newRun = dlg(createdAt = "2026-12-01T11:00:00Z")
        val wait = dlg(state = "waiting", createdAt = "2026-12-01T08:00:00Z")
        val doneEarly = dlg(state = "done", createdAt = "2026-12-01T12:00:00Z", endedAt = "2026-12-01T12:10:00Z")
        val failedLate = dlg(state = "error", createdAt = "2026-12-01T07:00:00Z", endedAt = "2026-12-01T13:00:00Z")
        assertEquals(listOf(wait.id, newRun.id, oldRun.id, failedLate.id, doneEarly.id), OrdersRules.orderDelegations(listOf(oldRun, doneEarly, failedLate, newRun, wait)).map { it.id })
        assertEquals(listOf(wait.id, oldRun.id), OrdersRules.runningDelegations(topic(1, TopicState.Working, "2026-12-01T10:00:00Z", listOf(doneEarly, oldRun, wait))).map { it.id })
        assertTrue(OrdersRules.runningDelegations(topic(1, TopicState.Done, "2026-12-01T10:00:00Z")).isEmpty())
    }

    @Test fun aSelectionWhoseTopicLeftClosesAndAGoneDelegationFallsBack() {
        val d = dlg()
        val topics = listOf(topic(1, TopicState.Working, "2026-12-01T10:00:00Z", listOf(d)))
        assertNull(OrdersRules.resolveSelection(null, topics))
        assertEquals(OrdersSelection.New, OrdersRules.resolveSelection(OrdersSelection.New, emptyList()))
        assertEquals(OrdersSelection.Topic(1), OrdersRules.resolveSelection(OrdersSelection.Topic(1), topics))
        assertNull(OrdersRules.resolveSelection(OrdersSelection.Topic(2), topics))
        assertEquals(OrdersSelection.Delegation(1, d.id), OrdersRules.resolveSelection(OrdersSelection.Delegation(1, d.id), topics))
        assertEquals(OrdersSelection.Topic(1), OrdersRules.resolveSelection(OrdersSelection.Delegation(1, 9999), topics))
        assertNull(OrdersRules.resolveSelection(OrdersSelection.Delegation(2, d.id), topics))
    }

    @Test fun aRunningDelegatesLatestStepAsOneLine() {
        assertEquals("", OrdersRules.stepLine(emptyList()))
        assertEquals("Bash", OrdersRules.stepLine(listOf(step(ChatStepKind.Text, "", "Reading the header."), step(ChatStepKind.Tool, "Bash", "ls -la"))))
        assertEquals("Found it", OrdersRules.stepLine(listOf(step(ChatStepKind.Tool, "Bash", "ls"), step(ChatStepKind.Text, "", "\n## Found it\nThe header is in app.tsx"))))
        assertEquals("Edit", OrdersRules.stepLine(listOf(step(ChatStepKind.Text, "", "Asking."), step(ChatStepKind.Approval, "Edit", "app.tsx"))))
        assertEquals("Checking the logs", OrdersRules.stepLine(listOf(step(ChatStepKind.Text, "", "Checking the logs"), step(ChatStepKind.Text, "", "  \n "), step(ChatStepKind.Delegation, "", ""))))
        assertEquals("also the footer", OrdersRules.stepLine(listOf(step(ChatStepKind.Steer, "", "also the footer"))))
    }

    @Test fun anEndedDelegationsResultAsOneLine() {
        assertEquals("", OrdersRules.resultLine(dlg(state = "done")))
        val d = dlg(state = "done", notes = listOf(
            DelegationNote(1, "2026-12-01T10:00:00Z", "brief", "Goal: fix it"),
            DelegationNote(2, "2026-12-01T10:05:00Z", "result", "first try"),
            DelegationNote(3, "2026-12-01T10:09:00Z", "result", "\n- Fixed **both** headers.\n- Deployed."),
        ))
        assertEquals("Fixed both headers.", OrdersRules.resultLine(d))
        assertEquals("quoted", OrdersRules.firstWords("> quoted\nnext"))
    }

    @Test fun unreadWhenChangedAfterLastSeenOrAfterTheRecordBegan() {
        val seen = OrdersRules.emptySeen(at("2026-12-01T10:00:00Z"))
        assertEquals("2026-12-01T10:00:00.000Z", seen.since)
        assertFalse(OrdersRules.isUnread(seen, 1, "2026-12-01T09:00:00Z"))
        assertTrue(OrdersRules.isUnread(seen, 2, "2026-12-01T11:00:00Z"))
        val after = OrdersRules.markSeen(seen, 2, "2026-12-01T11:00:00Z")
        assertFalse(OrdersRules.isUnread(after, 2, "2026-12-01T11:00:00Z"))
        assertTrue(OrdersRules.isUnread(after, 2, "2026-12-01T12:00:00Z"))
        assertSame(after, OrdersRules.markSeen(after, 2, "2026-12-01T11:00:00Z"))
        assertEquals("2026-12-02T00:00:00.000Z", OrdersRules.parseSeen("{nope", at("2026-12-02T00:00:00Z")).since)
        assertEquals(after, OrdersRules.parseSeen(after.json()))
        var big = seen
        for (i in 0..OrdersRules.SEEN_MAX) big = OrdersRules.markSeen(big, i.toLong(), Instant.ofEpochMilli(at("2026-12-01T00:00:00Z").toEpochMilli() + i * 1000L).toString())
        assertEquals(OrdersRules.SEEN_MAX, big.topics.size)
        assertNull(big.topics["0"])
    }

    @Test fun endedTopicsSplitIntoTodayAndEarlier() {
        val zone = ZoneId.of("Asia/Seoul")
        fun local(d: Int, h: Int) = LocalDateTime.of(2026, 12, d, h, 0).atZone(zone).toInstant()
        val today = topic(1, TopicState.Done, local(7, 1).toString())
        val yesterday = topic(2, TopicState.Failed, local(6, 23).toString())
        assertEquals(listOf(today) to listOf(yesterday), OrdersRules.endedSplit(listOf(today, yesterday), local(7, 15), zone))
    }

    @Test fun searchMatchesEveryWordInTitleSummaryOrLead() {
        val ts = listOf(
            topic(1, TopicState.Done, "2026-12-01T10:00:00Z").copy(title = "Budget sheet", summary = "Two files"),
            topic(2, TopicState.Done, "2026-12-01T10:00:00Z").copy(title = "Notes", lead = LeadView("space/assistant", "researcher", "Researcher", "研究员")),
        )
        assertEquals(listOf(1L, 2L), OrdersRules.searchTopics(ts, "").map { it.id })
        assertEquals(listOf(1L), OrdersRules.searchTopics(ts, "budget FILES").map { it.id })
        assertEquals(listOf(2L), OrdersRules.searchTopics(ts, "研究").map { it.id })
        assertTrue(OrdersRules.searchTopics(ts, "budget notes").isEmpty())
    }

    @Test fun movingThroughTheListInItsOrderAndToTheNextThatNeedsYou() {
        val ts = listOf(topic(1, TopicState.Done, "2026-12-01T12:00:00Z"), topic(2, TopicState.NeedsYou, "2026-12-01T08:00:00Z"), topic(3, TopicState.Working, "2026-12-01T09:00:00Z"), topic(4, TopicState.NeedsYou, "2026-12-01T07:00:00Z"))
        assertEquals(2L, OrdersRules.neighbourTopic(ts, null, 1))
        assertEquals(1L, OrdersRules.neighbourTopic(ts, null, -1))
        assertEquals(3L, OrdersRules.neighbourTopic(ts, 4, 1))
        assertNull(OrdersRules.neighbourTopic(ts, 1, 1))
        assertNull(OrdersRules.neighbourTopic(emptyList(), null, 1))
        assertEquals(2L, OrdersRules.nextNeedsYou(ts, null))
        assertEquals(4L, OrdersRules.nextNeedsYou(ts, 2))
        assertEquals(2L, OrdersRules.nextNeedsYou(ts, 4))
        assertEquals(2L, OrdersRules.nextNeedsYou(ts, 3))
        assertNull(OrdersRules.nextNeedsYou(listOf(topic(5, TopicState.Done, "2026-12-01T07:00:00Z")), null))
    }

    @Test fun aRowsSecondLine() {
        assertEquals(OrdersRules.LineKind.Asking to "Which file?", OrdersRules.topicLine(topic(1, TopicState.NeedsYou, "2026-12-01T10:00:00Z").copy(asking = listOf("Which file?"), summary = "x"), "en"))
        assertEquals(OrdersRules.LineKind.Working to "Engineer is on it", OrdersRules.topicLine(topic(2, TopicState.Working, "2026-12-01T10:00:00Z", listOf(dlg())), "en"))
        assertEquals("总管 正在处理", OrdersRules.topicLine(topic(3, TopicState.Working, "2026-12-01T10:00:00Z"), "zh").second)
        assertEquals(OrdersRules.LineKind.Ended to "Done", OrdersRules.topicLine(topic(4, TopicState.Done, "2026-12-01T10:00:00Z").copy(summary = "## Done\nAll good."), "en"))
    }

    @Test fun shortTimesAndTheElapsedTimeOfARunningTurn() {
        val now = at("2026-12-07T12:00:00Z")
        assertEquals("now", OrdersRules.shortAgo("2026-12-07T11:59:40Z", "en", now))
        assertEquals("5m", OrdersRules.shortAgo("2026-12-07T11:55:00Z", "en", now))
        assertEquals("3 小时", OrdersRules.shortAgo("2026-12-07T09:00:00Z", "zh", now))
        assertEquals("2d", OrdersRules.shortAgo("2026-12-05T12:00:00Z", "en", now))
        assertEquals("", OrdersRules.shortAgo("bad", "en", now))
        assertEquals("Nov 20", OrdersRules.shortAgo("2026-11-20T12:00:00Z", "en", now, ZoneId.of("UTC")))
        val n = now.toEpochMilli()
        assertEquals("1:05", OrdersRules.elapsed(n - 65_000, n))
        assertEquals("1:02:05", OrdersRules.elapsed(n - 3_725_000, n))
        assertEquals("0:00", OrdersRules.elapsed(n + 5000, n))
    }

    @Test fun theLeadsRuntimeAndWhatItTakes() {
        assertEquals("codex", OrdersRules.leadRuntime(topicRuntime = "codex", chosenModel = "claude/basic"))
        assertEquals("claude", OrdersRules.leadRuntime(chosenModel = "claude/basic", memberModel = "codex/basic"))
        assertEquals("deepseek", OrdersRules.leadRuntime(memberModel = "deepseek/basic", director = true, directorRuntime = "claude"))
        assertEquals("claude", OrdersRules.leadRuntime(director = true, directorRuntime = "claude", agentRuntime = "codex"))
        assertEquals("agy", OrdersRules.leadRuntime(agentRuntime = "agy"))
        assertNull(OrdersRules.leadRuntime())
        val caps = mapOf("deepseek" to ChatFeatures(plan = false, effort = false, steer = false))
        assertEquals(ChatFeatures(false, false, false), OrdersRules.featuresOf(caps, "deepseek"))
        assertEquals(ChatFeatures.ALL, OrdersRules.featuresOf(caps, "claude"))
        assertEquals(ChatFeatures.ALL, OrdersRules.featuresOf(null, null))
    }

    @Test fun whileATurnRunsSendSteersAndQueueQueues() {
        assertEquals("now", OrdersRules.sendWhen(false, true, true))
        assertEquals("now", OrdersRules.sendWhen(true, true, false))
        assertEquals("queue", OrdersRules.sendWhen(true, true, true))
        assertEquals("queue", OrdersRules.sendWhen(true, false, false))
    }

    @Test fun theSlashCommandsDependOnWhereTheBoxIs() {
        assertEquals(listOf(SlashCommand.New, SlashCommand.Plan, SlashCommand.Model, SlashCommand.Effort, SlashCommand.To, SlashCommand.Queue, SlashCommand.Schedule, SlashCommand.Board, SlashCommand.Settings, SlashCommand.Help), OrdersRules.slashMatches("/", inTopic = false, running = false, effort = true))
        assertEquals(listOf(SlashCommand.New, SlashCommand.Plan, SlashCommand.Model, SlashCommand.Stop, SlashCommand.Queue, SlashCommand.Schedule, SlashCommand.Rename, SlashCommand.Archive, SlashCommand.Board, SlashCommand.Settings, SlashCommand.Help), OrdersRules.slashMatches("/", inTopic = true, running = true, effort = false))
        assertEquals(listOf(SlashCommand.Schedule, SlashCommand.Settings), OrdersRules.slashMatches("/s", inTopic = false, running = false, effort = true))
        assertTrue(OrdersRules.slashMatches("/zz", inTopic = false, running = false, effort = true).isEmpty())
        assertEquals("/sch", OrdersRules.slashQuery("/sch"))
        assertNull(OrdersRules.slashQuery("/sch x"))
        assertEquals(SlashCommand.Schedule to "every day at 9 sum up", OrdersRules.slashWithText("/schedule every day at 9 sum up"))
        assertNull(OrdersRules.slashWithText("/nope words"))
        assertEquals("eng", OrdersRules.atQuery("@eng"))
        assertNull(OrdersRules.atQuery("@eng fix"))
        val members = listOf(
            Member("engineer", "Engineer", agent = "space/engineer"),
            Member("researcher", "Researcher", "研究员", agent = "space/assistant"),
            Member("off", "Off", agent = "x/y", enabled = false),
        )
        assertEquals(listOf("engineer", "researcher"), OrdersRules.atMatches(members, "").map { it.role })
        assertEquals(listOf("researcher"), OrdersRules.atMatches(members, "res").map { it.role })
        assertEquals(listOf("researcher"), OrdersRules.atMatches(members, "研究").map { it.role })
    }

    @Test fun theBoardsCardsAndCounts() {
        val now = at("2026-12-07T12:00:00Z")
        val waiting = dlg(state = "waiting", createdAt = "2026-12-07T11:00:00Z")
        val running = dlg(state = "running", createdAt = "2026-12-07T11:30:00Z", to = DelegationView.To("space/engineer", "engineer", "Engineer", "david", null, "r"))
        val doneNew = dlg(state = "done", createdAt = "2026-12-07T08:00:00Z", endedAt = "2026-12-07T09:00:00Z")
        val doneOld = dlg(state = "done", createdAt = "2026-12-05T08:00:00Z", endedAt = "2026-12-05T09:00:00Z")
        val ts = listOf(
            topic(1, TopicState.NeedsYou, "2026-12-07T11:00:00Z", listOf(waiting)),
            topic(2, TopicState.NeedsYou, "2026-12-07T11:50:00Z"),
            topic(3, TopicState.Working, "2026-12-07T11:40:00Z", listOf(running, doneNew)),
            topic(4, TopicState.Working, "2026-12-07T11:45:00Z"),
            topic(5, TopicState.Done, "2026-12-07T10:00:00Z", listOf(doneOld)),
            topic(6, TopicState.Failed, "2026-12-05T10:00:00Z"),
        )
        val cards = OrdersRules.boardCards(ts, now)
        assertEquals(listOf("t2", "d${waiting.id}"), cards.getValue(BoardColumn.Needs).map { it.key })
        assertEquals(listOf("t4", "d${running.id}"), cards.getValue(BoardColumn.Working).map { it.key })
        assertEquals(listOf("t5", "d${doneNew.id}"), cards.getValue(BoardColumn.Done).map { it.key })
        assertEquals("david/space/engineer", cards.getValue(BoardColumn.Working)[1].agent)
        assertEquals(Glyphish.Needs to 1, OrdersRules.memberState("space/engineer", cards))
        assertEquals(Glyphish.Working to 1, OrdersRules.memberState("david/space/engineer", cards))
        assertEquals(Glyphish.Needs to 1, OrdersRules.memberState("space/director", cards))
        assertEquals(Glyphish.Idle to 0, OrdersRules.memberState("space/nobody", cards))
        assertEquals(setOf("t4"), OrdersRules.liveKeys(cards, 1))
    }

    @Test fun aMembersNameIsTheCurrentTeamsLocalizedByRole() {
        val team = listOf(Member("engineer", "Engineer", "工程师", agent = "space/engineer"))
        assertEquals("工程师", OrdersRules.memberName("zh", team, "engineer", "Engineer"))
        assertEquals("Engineer", OrdersRules.memberName("en", team, "engineer", "Old name"))
        assertEquals("Gone", OrdersRules.memberName("zh", team, "gone", "Gone"))
        assertEquals("Nobody", OrdersRules.memberName("zh", team, "", "Nobody"))
        assertEquals("工程师", OrdersRules.delegateLabel("zh", team, dlg()))
        assertEquals("Engineer", OrdersRules.delegateLabel("zh", emptyList(), dlg()))
        assertEquals("space/x", OrdersRules.delegateLabel("zh", emptyList(), dlg(to = DelegationView.To("space/x"))))
        assertEquals("工程师 正在处理", OrdersRules.topicLine(topic(9, TopicState.Working, "2026-12-01T10:00:00Z", listOf(dlg())), "zh", team).second)
    }

    @Test fun ordersAddedToARunningTurnArePlacedAfterTheMessageThatStartedIt() {
        fun order(id: Long, text: String, runId: String?, waiting: Boolean = false, queued: Boolean = false) =
            OrderView(id, topic = 2, text = text, via = "type", createdAt = "2026-12-01T10:00:00Z", routedBy = "person", waiting = waiting, queued = queued, runId = runId)
        val history = listOf(
            ChatStored("user", "〔Order #7〕\nRun the ping"), ChatStored("ai", "finished steered"),
            ChatStored("user", "Reply one.\n\nReply two."), ChatStored("ai", "one two"),
        )
        val orders = listOf(order(7, "Run the ping", "r1"), order(8, "Also say steered", "r1"), order(9, "Reply one.", "r2"), order(10, "Reply two.", "r2"), order(11, "Lost", "r9"), order(12, "Still queued", null, waiting = true, queued = true))
        val s = OrdersRules.steeredOrders(history, orders)
        assertEquals(listOf(0 to listOf(8L)), s.after.entries.map { it.key to it.value.map { o -> o.id } })
        assertTrue(s.live.isEmpty())
        val live = OrdersRules.steeredOrders(history.subList(0, 2), orders.subList(0, 2) + order(13, "Start", "r3") + order(14, "Steer now", "r3"), "r3", "Start")
        assertEquals(listOf(14L), live.live.map { it.id })
    }

    @Test fun theRuntimesStopMarkerIsNotThePersonsMessage() {
        assertTrue(OrdersRules.isInterruptMark("[Request interrupted by user for tool use]"))
        assertTrue(OrdersRules.isInterruptMark("[Request interrupted by user]"))
        assertFalse(OrdersRules.isInterruptMark("Please [Request interrupted by user] this"))
    }

    @Test fun aMarkdownPlanAsAQuestionReadsAsPlainWords() {
        assertEquals("Plan: add a line Context The request is x. one two", OrdersRules.plainWords("# Plan: add a line\n\n## Context\nThe **request** is `x`.\n- one\n- two"))
        assertEquals("Plan Context more", OrdersRules.topicLine(topic(1, TopicState.NeedsYou, "2026-12-01T10:00:00Z").copy(asking = listOf("# Plan ## Context more")), "en").second)
    }

    @Test fun aDelegatesBriefUnderItsHeaderIsTheDelegators() {
        assertEquals(OrdersRules.Brief(3, "the Director", "Goal: fix the header.\nDone when: it shows."), OrdersRules.parseBrief("〔Delegation #3 · from the Director〕\nGoal: fix the header.\nDone when: it shows."))
        assertEquals(OrdersRules.Brief(12, "space/director", "Go on"), OrdersRules.parseBrief("The page changed since your last turn.\n\n〔Delegation #12 · from space/director〕\nGo on"))
        assertNull(OrdersRules.parseBrief("please also fix the footer"))
        assertNull(OrdersRules.parseBrief("see 〔Delegation #3 · from the Director〕 above"))
    }

    @Test fun addedMessagesTheTranscriptDoesNotHoldAreDrawnByThePage() {
        val notes = listOf(
            DelegationNote(1, "", "brief", "Goal: fix the header."),
            DelegationNote(2, "", "say", "also the label"),
            DelegationNote(3, "", "say", "and  the\nfooter"),
            DelegationNote(4, "", "say", "  "),
        )
        assertEquals(listOf("also the label", "and  the\nfooter"), OrdersRules.missingSays(notes, listOf("〔Delegation #3 · from the Director〕\nGoal: fix the header.")).map { it.text })
        assertTrue(OrdersRules.missingSays(notes, listOf("Note: also the label", "and the footer")).isEmpty())
        assertEquals(2, OrdersRules.missingSays(notes, emptyList()).size)
    }

    // Beyond the web's tests: the status line, a transcript cut at a running turn, the result header.

    @Test fun theStatusLineIsHiddenAlsoWhileItIsWritten() {
        assertEquals("Done it.", OrdersStatus.strip("Done it.\n\n〔状态: done〕"))
        assertEquals("Done it.", OrdersStatus.liveWords("Done it.\n〔状"))
        assertEquals("Done it.", OrdersStatus.liveWords("Done it.\n[status: need"))
        assertEquals("A [link] here", OrdersStatus.liveWords("A [link] here"))
    }

    @Test fun aTranscriptIsCutAtTheRunningTurnsMessage() {
        val h = listOf(ChatStored("user", "one"), ChatStored("ai", "a"), ChatStored("user", "note\n\ntwo"), ChatStored("ai", "b"))
        assertEquals(2, OrdersRules.historyBeforeRun(h, "two").size)
        assertEquals(4, OrdersRules.historyBeforeRun(h, "three").size)
        assertEquals(4, OrdersRules.historyBeforeRun(h, null).size)
        assertEquals(Triple(3L, "engineer", "done"), DelegationRules.parseResultHeader("〔Delegation #3 · engineer · done〕\nall good"))
        assertEquals("all good", DelegationRules.resultBody("〔Delegation #3 · engineer · done〕\nall good"))
        assertEquals(5L, DelegationRules.startedBy("space delegate start engineer --brief-file b.md", "Delegation #5 started (engineer)", false))
        assertNull(DelegationRules.startedBy("ls", "Delegation #5 started", false))
    }

    @Test fun theRoutesAnswersAreRead() {
        val list = OrdersListView.from(Json.requireObj("""{"ok":true,"settings":{"topicDays":5,"notify":"off"},"channels":["default","feishu"],"topics":[
            {"id":4,"title":"Fix","sessionId":"s","runId":"r","state":"needs-you","summary":"?","createdAt":"2026-12-01T10:00:00.000Z","lastActiveAt":"2026-12-01T11:00:00.000Z","archived":false,"model":null,"lead":{"agent":"space/engineer","role":"engineer","title":"Engineer","i18n":{"zh":{"title":"工程师"}},"permission":"edit"},"mode":"plan","effort":"high","queued":1,"orders":2,"asking":["Which?"],"delegations":[{"id":7,"label":"Delegation #7","from":{"agent":"space/director","session":"s"},"to":{"agent":"space/engineer","role":"engineer","title":"Engineer","machine":"","session":null,"runId":"r7"},"state":"waiting","permission":"full","orderId":3,"continued":null,"createdAt":"2026-12-01T10:30:00.000Z","endedAt":null,"notes":[{"seq":1,"at":"x","kind":"brief","text":"Goal"}],"delivered":null,"asking":["Edit app.tsx"],"unreachableSince":null}]}],
            "sorting":1,"full":false,"director":{"model":null,"runtime":"claude"},"capabilities":{"claude":{"plan":true,"effort":true,"steer":true},"deepseek":{"plan":false,"effort":false,"steer":false}}}"""))
        assertEquals(OrdersSettings(5, "off"), list.settings)
        assertEquals("claude", list.directorRuntime)
        assertEquals(ChatFeatures(false, false, false), list.capabilities["deepseek"])
        val t = list.topics.single()
        assertEquals(TopicState.NeedsYou, t.state)
        assertEquals("工程师", t.lead?.zhTitle)
        assertEquals(Permission.Edit, t.lead?.permission)
        assertEquals("plan", t.mode)
        assertEquals(1, t.queued)
        val d = t.delegations.single()
        assertEquals("waiting", d.state)
        assertEquals("r7", d.to.runId)
        assertEquals(listOf("Edit app.tsx"), d.asking)
        assertEquals(Permission.Full, d.permission)
        assertFalse(d.ended)
        val team = TeamView.from(Json.requireObj("""{"ok":true,"members":[{"role":"director","title":"Director","i18n":{"zh":{"title":"总管"}},"agent":"space/director","summary":"","model":null,"permission":"ask","enabled":true,"builtin":true,"updatedAt":"x"}],"options":[{"value":"claude/basic","runtime":"claude","tier":"basic","model":"haiku"}],"permissions":["ask","edit","full"],"agents":[{"id":"david/space/engineer","title":"Engineer","description":"","peer":"david","offline":true}]}"""))
        assertEquals("总管", team.members.single().zhTitle)
        assertEquals("haiku", team.options.single().model)
        assertTrue(team.agents.single().offline)
        val s = ScheduleView.from(Json.requireObj("""{"id":2,"title":"Digest","text":"sum up","to":null,"model":null,"schedule":{"kind":"cron","expr":"0 9 * * 1-5","tz":"Asia/Seoul"},"into":"new","topicId":null,"enabled":true,"createdAt":"x","lastAt":null,"nextAt":"2026-12-08T00:00:00.000Z","lastOrderId":null}"""))
        assertEquals(Schedule.Cron("0 9 * * 1-5", "Asia/Seoul"), s?.schedule)
    }

    @Test fun aRunsDelegationEventIsOneStepThatLaterEventsReplace() {
        val first = """{"type":"delegation","delegation":{"id":3,"label":"Delegation #3","from":{"agent":"space/director","session":"s"},"to":{"agent":"space/engineer","role":"engineer","title":"Engineer","machine":"","session":null,"runId":"r"},"state":"running","notes":[],"asking":[]}}"""
        var reply = ChatReply().applying(first)
        reply = reply.applying("""{"type":"notice","text":"Job done"}""")
        reply = reply.applying(first.replace("\"running\"", "\"done\""))
        assertEquals(listOf(ChatStepKind.Delegation, ChatStepKind.Notice), reply.steps.map { it.kind })
        assertEquals("done", reply.steps[0].delegation?.state)
        val restored = ChatStep.history(org.json.JSONArray("""[{"kind":"tool","name":"Bash","input":"space delegate start engineer --brief-file /tmp/b","output":"Delegation #9 started","failed":false},{"kind":"notice","text":"bg","detail":"d"}]"""))
        assertEquals(9L, restored[0].delegationId)
        assertEquals(ChatStepKind.Notice, restored[1].kind)
    }
}
