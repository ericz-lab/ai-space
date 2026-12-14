package dev.aispace.android.live

import dev.aispace.android.core.AgentFacts
import dev.aispace.android.core.ChatJob
import dev.aispace.android.core.ChatRun
import dev.aispace.android.core.ChatSessionInfo
import dev.aispace.android.core.ChatStepState
import dev.aispace.android.core.CookieSource
import dev.aispace.android.core.ModelChoice
import dev.aispace.android.core.SpaceApi
import dev.aispace.android.core.WatchNews
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import org.junit.After
import org.junit.Assert.*
import org.junit.Before
import org.junit.Test
import java.util.concurrent.CopyOnWriteArrayList

/**
 * The chat's picks, its restored and followed runs, and the watch stream's news, against a scripted
 * Space answering by path (src/web/Chat.tsx).
 */
class ChatStoreRunsTests {
    private lateinit var server: MockWebServer
    private val routes = HashMap<String, () -> MockResponse>()
    private val seen = CopyOnWriteArrayList<RecordedRequest>()

    @Before fun start() {
        server = MockWebServer()
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                seen.add(request)
                val key = "${request.method} ${request.path}"
                return routes[key]?.invoke() ?: MockResponse().setResponseCode(404).setBody("{\"error\":\"no route $key\"}")
            }
        }
        server.start()
    }

    @After fun stop() { server.shutdown() }

    private fun store(scope: CoroutineScope, prefs: ChatPrefs = ChatPrefs.Memory()) =
        ChatStore(SpaceApi(server.url("/").toUri(), CookieSource.none), "/api/agents/todo/coder", scope, prefs)

    private fun json(body: String) = MockResponse().setBody(body)
    private fun events(vararg lines: String) = MockResponse().setHeader("x-run-id", "run-new")
        .setBody(lines.mapIndexed { i, l -> "id: ${i + 1}\ndata: $l\n\n" }.joinToString(""))

    private suspend fun until(what: () -> Boolean) = withTimeout(5000) { while (!what()) delay(5) }
    private fun body(method: String, path: String) = seen.last { it.method == method && it.path == path }.body.readUtf8()

    private val options = listOf(ModelChoice("claude/basic", "claude", "basic", "haiku"), ModelChoice("codex/advanced", "codex", "advanced", "gpt"))

    @Test fun aTurnGoesWithThePickedRuntimeTierAndPermission() = runBlocking {
        routes["POST /api/agents/todo/coder/chat"] = { events("""{"type":"done"}""") }
        val prefs = ChatPrefs.Memory()
        val store = store(this, prefs)
        store.bind(AgentFacts("todo", "coder", "claude", options), "todo/coder", null)
        store.pickBaseModel("claude/basic")
        assertTrue(store.pickPermission("acceptEdits"))
        store.send("hello")
        until { !store.isRunning }
        val sent = body("POST", "/api/agents/todo/coder/chat")
        assertTrue(sent, sent.contains("\"model\":\"claude/basic\""))
        assertTrue(sent, sent.contains("\"permissionMode\":\"acceptEdits\""))
        assertTrue(sent.contains("\"interactive\":true"))
        // Remembered on the phone: the runtime pick per agent, the permission per Space.
        assertEquals("claude/basic", prefs.get("chat-base-model:todo/coder"))
        assertEquals("acceptEdits", prefs.get("chat-perm"))
        val again = store(this, prefs)
        again.bind(AgentFacts("todo", "coder", "claude", options), "todo/coder", null)
        assertEquals("claude/basic", again.baseModel)
        assertEquals("acceptEdits", again.permission)
    }

    @Test fun anAgentWithoutOptionsSendsTheSharedClaudePickAndDefaultsSendNothing() = runBlocking {
        routes["POST /api/agents/todo/coder/chat"] = { events("""{"type":"done"}""") }
        val store = store(this)
        store.bind(AgentFacts("todo", "coder", null, null), "todo/coder", null)
        store.send("first")
        until { !store.isRunning }
        val first = body("POST", "/api/agents/todo/coder/chat")
        assertFalse(first.contains("\"model\""))
        assertFalse(first.contains("permissionMode"))
        store.pickModel("opus")
        store.send("second")
        until { !store.isRunning }
        assertTrue(body("POST", "/api/agents/todo/coder/chat").contains("\"model\":\"opus\""))
    }

    @Test fun anotherRuntimeStartsANewConversation() = runBlocking {
        routes["POST /api/agents/todo/coder/chat"] = { events("""{"type":"system","subtype":"init","session_id":"s1"}""", """{"type":"done"}""") }
        val store = store(this)
        store.bind(AgentFacts("todo", "coder", "claude", options), "todo/coder", null)
        store.send("hi")
        until { !store.isRunning }
        assertEquals("s1", store.sessionID)
        store.pickBaseModel("claude/basic")
        assertEquals("s1", store.sessionID)
        store.pickBaseModel("codex/advanced")
        assertNull(store.sessionID)
        assertTrue(store.bubbles.isEmpty())
    }

    @Test fun aTeamMembersPermissionIsTheTeamsAndAChangeWritesTheTeam() = runBlocking {
        routes["GET /api/team"] = { json("""{"ok":true,"members":[{"role":"coder","title":"Coder","agent":"todo/coder","permission":"full"}]}""") }
        routes["PUT /api/team"] = { json("""{"ok":true,"members":[{"role":"coder","title":"Coder","agent":"todo/coder","permission":"edit"}]}""") }
        routes["POST /api/agents/todo/coder/chat"] = { events("""{"type":"done"}""") }
        val store = store(this)
        store.bind(AgentFacts("todo", "coder", null, null), "todo/coder", null)
        store.loadTeam()
        assertEquals("bypassPermissions", store.turnPermission)
        store.send("go")
        until { !store.isRunning }
        assertTrue(body("POST", "/api/agents/todo/coder/chat").contains("\"permissionMode\":\"bypassPermissions\""))
        assertTrue(store.pickPermission("acceptEdits"))
        assertTrue(body("PUT", "/api/team").contains("\"permission\":\"edit\""))
        assertEquals("acceptEdits", store.turnPermission)
        // The menu's own value is left as it was.
        assertEquals("", store.permission)
    }

    @Test fun aRefusedTeamChangeSaysWhy() = runBlocking {
        routes["GET /api/team"] = { json("""{"ok":true,"members":[{"role":"coder","title":"Coder","agent":"todo/coder","permission":"ask"}]}""") }
        routes["PUT /api/team"] = { MockResponse().setResponseCode(403).setBody("""{"ok":false,"error":"owner only"}""") }
        val store = store(this)
        store.bind(AgentFacts("todo", "coder", null, null), "todo/coder", null)
        store.loadTeam()
        assertFalse(store.pickPermission("bypassPermissions"))
        assertNotNull(store.permError)
        assertEquals("", store.turnPermission)
    }

    @Test fun grantAndRetryWritesATeamMembersPermissionToTheTeamThenRetries() = runBlocking {
        routes["GET /api/team"] = { json("""{"ok":true,"members":[{"role":"coder","title":"Coder","agent":"todo/coder","permission":"ask"}]}""") }
        routes["PUT /api/team"] = { json("""{"ok":true,"members":[{"role":"coder","title":"Coder","agent":"todo/coder","permission":"full"}]}""") }
        routes["POST /api/agents/todo/coder/chat"] = { events("""{"type":"done"}""") }
        val prefs = ChatPrefs.Memory()
        val store = store(this, prefs)
        store.bind(AgentFacts("todo", "coder", null, null), "todo/coder", null)
        store.loadTeam()
        // Bash was refused: Full is asked of the team, then the turn is tried again with it.
        store.grantAndRetry(listOf("Bash"), "retry please")
        until { !store.isRunning }
        assertTrue(body("PUT", "/api/team").contains("\"permission\":\"full\""))
        val retried = body("POST", "/api/agents/todo/coder/chat")
        assertTrue(retried, retried.contains("\"permissionMode\":\"bypassPermissions\""))
        assertTrue(retried.contains("retry please"))
        // The phone's own pick is not touched for a member.
        assertNull(prefs.get("chat-perm"))
        assertTrue(seen.indexOfFirst { it.method == "PUT" } < seen.indexOfFirst { it.method == "POST" })
    }

    @Test fun grantAndRetryRefusedByTheTeamDoesNotRetry() = runBlocking {
        routes["GET /api/team"] = { json("""{"ok":true,"members":[{"role":"coder","title":"Coder","agent":"todo/coder","permission":"ask"}]}""") }
        routes["PUT /api/team"] = { MockResponse().setResponseCode(403).setBody("""{"ok":false,"error":"owner only"}""") }
        val store = store(this)
        store.bind(AgentFacts("todo", "coder", null, null), "todo/coder", null)
        store.loadTeam()
        store.grantAndRetry(listOf("Write"), "retry please")
        assertNotNull(store.permError)
        assertTrue(seen.none { it.method == "POST" })
    }

    @Test fun grantAndRetryForAnAgentOutsideTheTeamPicksOnThePhone() = runBlocking {
        routes["GET /api/team"] = { json("""{"ok":true,"members":[]}""") }
        routes["POST /api/agents/todo/coder/chat"] = { events("""{"type":"done"}""") }
        val prefs = ChatPrefs.Memory()
        val store = store(this, prefs)
        store.bind(AgentFacts("todo", "coder", null, null), "todo/coder", null)
        store.loadTeam()
        store.grantAndRetry(listOf("Write"), "retry please")
        until { !store.isRunning }
        assertEquals("acceptEdits", prefs.get("chat-perm"))
        assertTrue(body("POST", "/api/agents/todo/coder/chat").contains("\"permissionMode\":\"acceptEdits\""))
        // A second refusal goes on to Full.
        store.grantAndRetry(listOf("Write"), "retry again")
        until { !store.isRunning }
        assertEquals("bypassPermissions", prefs.get("chat-perm"))
        assertTrue(seen.none { it.method == "PUT" })
    }

    @Test fun aRunningRunComesBackWhenTheChatOpens() = runBlocking {
        routes["GET /api/agents/todo/coder/runs?recent=1800"] = {
            json("""{"ok":true,"runs":[{"id":"r9","agent":"todo/coder","sessionId":"s9","sid":"s9","message":"build it","status":"running"}]}""")
        }
        routes["GET /api/agents/todo/coder/sessions/s9"] = {
            json("""{"ok":true,"messages":[{"role":"user","text":"earlier"},{"role":"ai","text":"done before"},{"role":"user","text":"build it"},{"role":"ai","text":"half"}]}""")
        }
        routes["GET /api/agents/todo/coder/runs/r9/events?after=0"] = {
            json("id: 1\ndata: {\"type\":\"assistant\",\"message\":{\"content\":[{\"type\":\"text\",\"text\":\"built\"}]}}\n\nid: 2\ndata: {\"type\":\"done\"}\n\n")
        }
        val store = store(this)
        store.restore()
        until { !store.isRunning }
        assertEquals(listOf("earlier", "done before", "build it", "built"), store.bubbles.map { it.text })
        assertEquals("s9", store.sessionID)
        // Once per app run: opening again restores nothing more.
        val before = seen.size
        store.restore()
        assertEquals(before, seen.size)
    }

    @Test fun aBackgroundRunComesBackWithoutAMessageOfThePersons() = runBlocking {
        routes["GET /api/agents/todo/coder/runs?recent=1800"] = {
            json("""{"ok":true,"runs":[{"id":"rb","agent":"todo/coder","sessionId":"s1","message":"","status":"running","trigger":"background"}]}""")
        }
        routes["GET /api/agents/todo/coder/sessions/s1"] = { json("""{"ok":true,"messages":[{"role":"user","text":"watch it"},{"role":"ai","text":"watching"}]}""") }
        routes["GET /api/agents/todo/coder/runs/rb/events?after=0"] = {
            json("id: 1\ndata: {\"type\":\"assistant\",\"message\":{\"content\":[{\"type\":\"text\",\"text\":\"tick seen\"}]}}\n\nid: 2\ndata: {\"type\":\"done\"}\n\n")
        }
        val store = store(this)
        store.restore()
        until { !store.isRunning && store.bubbles.size == 3 }
        assertEquals(listOf("watch it", "watching", "tick seen"), store.bubbles.map { it.text })
        assertTrue(store.bubbles.last().background)
    }

    @Test fun aTurnStartedElsewhereIsFollowedAfterTheTranscript() = runBlocking {
        routes["GET /api/agents/todo/coder/sessions/s1"] = { json("""{"ok":true,"messages":[{"role":"user","text":"hi"},{"role":"ai","text":"hello"}]}""") }
        routes["GET /api/agents/todo/coder/runs?recent=0"] = { json("""{"ok":true,"runs":[]}""") }
        val store = store(this)
        store.open(ChatSessionInfo("s1"))
        assertEquals(2, store.bubbles.size)
        // An order's turn on this session: the transcript is read again (now with a turn that came and went), then the run.
        routes["GET /api/agents/todo/coder/sessions/s1"] = {
            json("""{"ok":true,"messages":[{"role":"user","text":"hi"},{"role":"ai","text":"hello"},{"role":"user","text":"from phone two"},{"role":"ai","text":"ok"},{"role":"user","text":"order text"}]}""")
        }
        routes["GET /api/agents/todo/coder/runs/ro/events?after=0"] = {
            json("id: 1\ndata: {\"type\":\"assistant\",\"message\":{\"content\":[{\"type\":\"text\",\"text\":\"on it\"}]}}\n\nid: 2\ndata: {\"type\":\"done\"}\n\n")
        }
        store.onNews(WatchNews.Run(ChatRun("ro", "todo/coder", sessionId = "s1", message = "order text", status = "running")))
        until { store.bubbles.size == 6 && !store.isRunning }
        assertEquals(listOf("hi", "hello", "from phone two", "ok", "order text", "on it"), store.bubbles.map { it.text })
        // The same run's news again is not a new turn; another session's is not this one's.
        store.onNews(WatchNews.Run(ChatRun("ro", "todo/coder", sessionId = "s1", message = "order text", status = "running")))
        store.onNews(WatchNews.Run(ChatRun("rx", "todo/coder", sessionId = "other", message = "x", status = "running")))
        delay(100)
        assertEquals(6, store.bubbles.size)
        assertFalse(store.isRunning)
    }

    @Test fun aTurnThatEndedUnseenReloadsTheTranscript() = runBlocking {
        routes["GET /api/agents/todo/coder/sessions/s1"] = { json("""{"ok":true,"messages":[{"role":"user","text":"hi"}]}""") }
        routes["GET /api/agents/todo/coder/runs?recent=0"] = { json("""{"ok":true,"runs":[]}""") }
        val store = store(this)
        store.open(ChatSessionInfo("s1"))
        routes["GET /api/agents/todo/coder/sessions/s1"] = { json("""{"ok":true,"messages":[{"role":"user","text":"hi"},{"role":"ai","text":"answered elsewhere"}]}""") }
        store.onNews(WatchNews.Run(ChatRun("rd", "todo/coder", sessionId = "s1", message = "hi", status = "done")))
        until { store.bubbles.size == 2 }
        assertEquals("answered elsewhere", store.bubbles.last().text)
    }

    @Test fun theJobListMarksTheConversationsBackgroundRows() = runBlocking {
        routes["POST /api/agents/todo/coder/chat"] = {
            events(
                """{"type":"system","subtype":"init","session_id":"s1"}""",
                """{"type":"assistant","message":{"content":[{"type":"tool_use","id":"t1","name":"Bash","input":{"command":"sleep 9","run_in_background":true}}]}}""",
                """{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"t1","content":"started"}]}}""",
                """{"type":"done"}""",
            )
        }
        val store = store(this)
        store.send("go")
        until { !store.isRunning }
        assertEquals(ChatStepState.Background, store.bubbles.last().steps.single().state)
        store.onNews(WatchNews.Jobs("todo/coder", "other", listOf(ChatJob("j", "bash", "sleep", "completed", 1, 2, "t1"))))
        assertTrue(store.jobs.isEmpty())
        store.onNews(WatchNews.Jobs("todo/coder", "s1", listOf(ChatJob("j", "bash", "sleep", "completed", 1, 2, "t1"))))
        assertEquals(1, store.jobs.size)
        assertEquals(ChatStepState.Succeeded, store.bubbles.last().steps.single().state)
    }

    @Test fun aRunningTurnFoundOnAnOpenedSessionIsFollowed() = runBlocking {
        routes["GET /api/agents/todo/coder/sessions/s2"] = { json("""{"ok":true,"messages":[{"role":"user","text":"a"},{"role":"ai","text":"b"},{"role":"user","text":"c"}]}""") }
        routes["GET /api/agents/todo/coder/runs?recent=0"] = { json("""{"ok":true,"runs":[{"id":"rr","agent":"todo/coder","sessionId":"s2","message":"c","status":"running"}]}""") }
        routes["GET /api/agents/todo/coder/runs/rr/events?after=0"] = {
            json("id: 1\ndata: {\"type\":\"approval_request\",\"id\":\"q\",\"tool\":\"Bash\",\"title\":\"rm x\"}\n\n").setBodyDelay(0, java.util.concurrent.TimeUnit.MILLISECONDS)
        }
        val store = store(this)
        store.open(ChatSessionInfo("s2"))
        until { store.bubbles.size == 4 }
        assertEquals(listOf("a", "b", "c"), store.bubbles.take(3).map { it.text })
        assertTrue(store.isRunning)
        // The stream ended without done: the store reconnects; stop the test's turn by cancelling.
        store.cancel()
    }

    @Test fun aRestoreThatWaitsWhileANewChatStartsLeavesItAlone() = runBlocking {
        routes["GET /api/agents/todo/coder/runs?recent=1800"] = {
            json("""{"ok":true,"runs":[{"id":"r9","agent":"todo/coder","sessionId":"s9","sid":"s9","message":"build it","status":"running"}]}""")
                .setHeadersDelay(300, java.util.concurrent.TimeUnit.MILLISECONDS)
        }
        routes["GET /api/agents/todo/coder/sessions/s9"] = { json("""{"ok":true,"messages":[]}""") }
        val store = store(this)
        val restoring = launch { store.restore() }
        delay(50)
        store.newChat()
        restoring.join()
        delay(100)
        assertTrue(store.bubbles.isEmpty())
        assertFalse(store.isRunning)
        assertNull(store.sessionID)
    }

    @Test fun watchNewsDroppedOnTheWayIsTakenWhenItsSessionOpensAgain() = runBlocking {
        routes["GET /api/agents/todo/coder/sessions/s1"] = { json("""{"ok":true,"messages":[{"role":"user","text":"hi"}]}""") }
        routes["GET /api/agents/todo/coder/sessions/s2"] = { json("""{"ok":true,"messages":[{"role":"user","text":"other"}]}""") }
        routes["GET /api/agents/todo/coder/runs?recent=0"] = { json("""{"ok":true,"runs":[]}""") }
        val store = store(this)
        store.open(ChatSessionInfo("s1"))
        // A turn starts on s1; its transcript is slow, and the person opens s2 meanwhile.
        routes["GET /api/agents/todo/coder/sessions/s1"] = {
            json("""{"ok":true,"messages":[{"role":"user","text":"hi"},{"role":"user","text":"order text"}]}""").setHeadersDelay(300, java.util.concurrent.TimeUnit.MILLISECONDS)
        }
        store.onNews(WatchNews.Run(ChatRun("ro", "todo/coder", sessionId = "s1", message = "order text", status = "running")))
        delay(50)
        store.open(ChatSessionInfo("s2"))
        delay(400)
        assertFalse(store.isRunning)
        // Back on s1, the run still going is found and followed.
        routes["GET /api/agents/todo/coder/runs?recent=0"] = { json("""{"ok":true,"runs":[{"id":"ro","agent":"todo/coder","sessionId":"s1","message":"order text","status":"running"}]}""") }
        routes["GET /api/agents/todo/coder/runs/ro/events?after=0"] = {
            json("id: 1\ndata: {\"type\":\"assistant\",\"message\":{\"content\":[{\"type\":\"text\",\"text\":\"on it\"}]}}\n\nid: 2\ndata: {\"type\":\"done\"}\n\n")
        }
        store.open(ChatSessionInfo("s1"))
        until { store.bubbles.lastOrNull()?.text == "on it" && !store.isRunning }
    }

    @Test fun aChatWriteRefusedWithA403CarriesTheSpacesWords() = runBlocking {
        routes["PUT /api/team"] = { MockResponse().setResponseCode(403).setBody("""{"ok":false,"error":"the team is the owner's"}""") }
        routes["POST /api/x"] = { MockResponse().setResponseCode(302).setHeader("Location", "/login") }
        val api = SpaceApi(server.url("/").toUri(), CookieSource.none)
        try {
            api.call("PUT", "/api/team", org.json.JSONObject())
            fail("a 403 is a refusal")
        } catch (e: dev.aispace.android.core.SpaceApiError.Http) {
            assertEquals(403, e.code)
            assertEquals("the team is the owner's", e.msg)
        }
        try {
            api.call("POST", "/api/x", org.json.JSONObject())
            fail("a redirect is a sign-in")
        } catch (e: dev.aispace.android.core.SpaceApiError.AuthenticationRequired) {
        }
    }
}
