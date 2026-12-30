package dev.aispace.android.core

import org.junit.Assert.*
import org.junit.Test

/** The chat's turn picks, runs, watch news and background jobs (src/web/chat-request.test.ts, src/space/agents/steps.test.ts). */
class ChatRunsTests {
    private val options = listOf(
        ModelChoice("claude/basic", "claude", "basic", "haiku"),
        ModelChoice("claude/advanced", "claude", "advanced", "opus"),
        ModelChoice("codex/advanced", "codex", "advanced", "gpt-5", unavailable = "signed-out"),
    )

    @Test fun aTurnSendsTheRuntimePickOrTheSharedClaudePick() {
        assertTrue(ChatTurns.picksRuntime("space", "assistant", null))
        assertTrue(ChatTurns.picksRuntime("todo", "planner", options))
        assertFalse(ChatTurns.picksRuntime("todo", "planner", null))
        assertEquals("claude/advanced", ChatTurns.model(true, "opus", "claude/advanced"))
        assertEquals("opus", ChatTurns.model(false, "opus", "claude/advanced"))
        assertNull(ChatTurns.model(true, "opus", ""))
        assertNull(ChatTurns.model(false, "", "claude/basic"))
    }

    @Test fun anotherRuntimeStartsANewConversation() {
        assertFalse(ChatTurns.switchesRuntime("", "claude/advanced", "claude"))
        assertTrue(ChatTurns.switchesRuntime("claude/basic", "codex/advanced", "claude"))
        assertTrue(ChatTurns.switchesRuntime("codex/basic", "", "claude"))
    }

    @Test fun aPastSessionShowsItsOwnRuntimeAndTier() {
        assertEquals("claude/advanced", ChatTurns.sessionChoice(options, "claude", "opus", "claude"))
        assertEquals("claude/advanced", ChatTurns.sessionChoice(options, null, "opus", "claude"))
        assertEquals("codex/o3", ChatTurns.sessionChoice(options, "codex", "o3", "claude"))
        assertEquals("", ChatTurns.sessionChoice(options, null, null, "claude"))
    }

    @Test fun aTeamMemberHasTheTeamsPermission() {
        val members = listOf(
            Member("coder", "Coder", agent = "todo/coder", permission = Permission.Edit),
            Member("far", "Far", agent = "david/todo/coder", permission = Permission.Full),
        )
        assertEquals("coder", ChatTurns.memberOf(members, "todo", "coder", null)?.role)
        assertEquals("far", ChatTurns.memberOf(members, "todo", "coder", "david")?.role)
        assertNull(ChatTurns.memberOf(members, "todo", "planner", null))
        assertNull(ChatTurns.memberOf(null, "todo", "coder", null))
        assertEquals("acceptEdits", ChatTurns.chatPermOfTeam(Permission.Edit))
        assertEquals("", ChatTurns.chatPermOfTeam(Permission.Ask))
        assertEquals("bypassPermissions", ChatTurns.chatPermOfTeam(Permission.Full))
        assertEquals(Permission.Full, ChatTurns.teamPermOfChat("bypassPermissions"))
        assertEquals(Permission.Edit, ChatTurns.teamPermOfChat("acceptEdits"))
        assertEquals(Permission.Ask, ChatTurns.teamPermOfChat("plan"))
    }

    @Test fun aRefusedCommandNeedsEveryPermissionAndAnEditOnlyEdits() {
        assertEquals("bypassPermissions", ChatTurns.retryPermission(listOf("Bash"), ""))
        assertEquals("acceptEdits", ChatTurns.retryPermission(listOf("Write"), ""))
        assertEquals("bypassPermissions", ChatTurns.retryPermission(listOf("Write"), "acceptEdits"))
    }

    @Test fun theTranscriptIsCutAtTheRunsOwnMessage() {
        val h = listOf("user:hi", "ai:hello", "user:[note]\nrun this", "ai:partial")
        val user = { m: String -> m.startsWith("user:") }
        val text = { m: String -> m.substringAfter(':') }
        assertEquals(h.take(2), ChatTurns.historyBeforeRun(h, "run this", user, text))
        assertEquals(h, ChatTurns.historyBeforeRun(h, "", user, text))
        assertEquals(h, ChatTurns.historyBeforeRun(h, "missing", user, text))
    }

    @Test fun runsAndWatchNewsDecode() {
        val runs = ChatRun.list("""{"ok":true,"runs":[{"id":"r2","agent":"space/assistant","sessionId":"s1","sid":null,"message":"","status":"running","trigger":"background"},{"id":"r1","agent":"space/assistant","sessionId":null,"sid":"s1","message":"hi","status":"done"},{"agent":"x"}]}""")
        assertEquals(listOf("r2", "r1"), runs.map { it.id })
        assertTrue(runs[0].running && runs[0].background)
        assertEquals("user", runs[1].trigger)
        assertTrue(runs[1].on("s1"))
        assertFalse(runs[1].on(null))
        val run = WatchNews.parse("""{"type":"run","run":{"id":"r3","agent":"a/b","sessionId":"s","message":"go","status":"running","trigger":"delegation"}}""") as WatchNews.Run
        assertEquals("delegation", run.run.trigger)
        val jobs = WatchNews.parse("""{"type":"jobs","agent":"a/b","sessionId":"s","jobs":[{"id":"j1","kind":"monitor","description":"ticks","status":"running","startedAt":1,"endedAt":null,"toolUseId":"t1"}]}""") as WatchNews.Jobs
        assertEquals("s", jobs.sessionId)
        assertEquals("t1", jobs.jobs.single().toolUseId)
        assertNull(WatchNews.parse("""{"type":"other"}"""))
        assertNull(WatchNews.parse("not json"))
    }

    @Test fun aJobListEndsItsBackgroundRows() {
        val steps = listOf(
            ChatStep("tool:t1", ChatStepKind.Tool, "Bash", state = ChatStepState.Background),
            ChatStep("tool:t2", ChatStepKind.Tool, "Monitor", state = ChatStepState.Background),
            ChatStep("tool:t3", ChatStepKind.Tool, "Bash", state = ChatStepState.Succeeded),
        )
        val jobs = listOf(
            ChatJob("j1", "bash", "sleep", "completed", 1, 2, "t1"),
            ChatJob("j2", "monitor", "ticks", "running", 1, null, "t2"),
            ChatJob("j3", "bash", "x", "failed", 1, 2, "t3"),
        )
        val next = ChatJob.apply(steps, jobs)
        assertEquals(listOf(ChatStepState.Succeeded, ChatStepState.Background, ChatStepState.Succeeded), next.map { it.state })
        assertSame(steps, ChatJob.apply(steps, listOf(jobs[1])))
        assertEquals(ChatStepState.Stopped, ChatJob.endState("killed"))
    }

    @Test fun aLinkedDraftJoinsWhatTheFieldHolds() {
        assertEquals("hi", ChatTurns.withDraft("", "hi"))
        assertEquals("hi", ChatTurns.withDraft("  ", "hi"))
        assertEquals("first\n\nhi", ChatTurns.withDraft("first", "hi"))
    }
}
