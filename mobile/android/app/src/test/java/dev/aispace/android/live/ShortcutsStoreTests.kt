package dev.aispace.android.live

import dev.aispace.android.core.CookieSource
import dev.aispace.android.core.Hub
import dev.aispace.android.core.JSONValue
import dev.aispace.android.core.OmniboxTests
import dev.aispace.android.core.ShortcutAction
import dev.aispace.android.core.ShortcutGuess
import dev.aispace.android.core.ShortcutRun
import dev.aispace.android.core.SpaceApi
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.net.URI
import java.util.Collections

/** The Shortcuts page's store, a run card's retry and reset, and the command box's model reading. */
class ShortcutsStoreTests {
    private lateinit var server: MockWebServer
    private val requests: MutableList<String> = Collections.synchronizedList(ArrayList())

    @Before fun start() {
        server = MockWebServer()
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                requests.add("${request.method} ${request.path}")
                return when (request.path) {
                    "/api/shortcuts/actions" -> MockResponse().setBody("""{"ok":true,"actions":[${OmniboxTests.ACTION}]}""")
                    "/api/shortcuts/runs?limit=30" -> MockResponse().setBody(
                        """{"ok":true,"runs":[{"id":4,"title":"Create todo","status":"error","effect":"write","action":"todo/create","peer":"seoul",
                            "createdAt":"2026-12-08T01:00:00.000Z","args":{"title":"Report"},"error":"down"}]}""",
                    )
                    else -> MockResponse().setResponseCode(404).setBody("""{"ok":false,"error":"not found"}""")
                }
            }
        }
        server.start()
    }

    @After fun stop() = server.shutdown()

    @Test fun readsTheActionsAndRecentRunsAndKeepsANewRunOnTop() = runBlocking {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        val store = ShortcutsStore(SpaceApi(server.url("/").toUri(), CookieSource.none), scope)
        store.refresh()
        assertTrue(store.loaded)
        assertEquals(listOf("todo/create"), store.actions.map { it.id })
        val run = store.runs.single()
        assertEquals("seoul", store.action(run)?.peer)
        store.update(run.copy(status = "ok"))
        assertEquals("ok", store.runs.single().status)
        store.update(run.copy(id = 5, status = "running"))
        assertEquals(listOf(5L, 4L), store.runs.map { it.id })
        scope.cancel()
    }

    private val api = SpaceApi(URI("https://space.example/"), CookieSource.none)
    private val action = Hub.decode(OmniboxTests.ACTION, ShortcutAction)

    @Test fun aFailedRunIsRetriedAndANewFormStartsAfresh() = runBlocking {
        val failed = Hub.decode(
            """{"id":4,"title":"Create todo","status":"error","effect":"write","action":"todo/create","peer":"seoul","createdAt":"2026-12-08T01:00:00.000Z","error":"down","timezone":"Asia/Seoul"}""",
            ShortcutRun,
        )
        val paths = ArrayList<String>()
        val bodies = ArrayList<JSONObject>()
        val told = ArrayList<String>()
        val execution = ShortcutExecution(api, action, emptyMap(), this, send = { path, body ->
            paths.add(path)
            bodies.add(body)
            """{"run":{"id":${if (path.endsWith("/retry")) 4 else 6},"title":"Create todo","status":"ok","effect":"write","createdAt":"2026-12-08T01:00:01.000Z"}}"""
        }, initial = failed, onRun = { told.add("${it.id}:${it.status}") })
        assertEquals("Asia/Seoul", execution.timezone)
        assertTrue(execution.canRetry)
        // A failed write's form is offered again, with what can be changed.
        assertTrue(execution.offersSubmit)
        execution.retry()
        while (execution.busy) delay(5)
        assertEquals(listOf("/api/shortcuts/runs/4/retry"), paths)
        assertEquals(listOf("4:ok"), told)
        // A write that went through is not sent again from its form; New starts over with a new request id.
        assertFalse(execution.offersSubmit)
        assertFalse(execution.canSubmit)
        execution.reset()
        assertNull(execution.run)
        execution.values = execution.values + ("title" to "Another")
        execution.submit()
        while (execution.busy) delay(5)
        execution.reset()
        execution.values = execution.values + ("title" to "Third")
        execution.submit()
        while (execution.busy) delay(5)
        assertEquals(3, paths.size)
        assertTrue(bodies[1].getString("requestId") != bodies[2].getString("requestId"))
        assertEquals("Asia/Seoul", bodies[1].getString("timezone"))
        assertEquals(listOf("4:ok", "6:ok", "6:ok"), told)
    }

    @Test fun aRunningRunIsFollowedUntilItEnds() = runBlocking {
        val running = Hub.decode(
            """{"id":8,"title":"Nightly","status":"running","effect":"run","action":"tasks/run","createdAt":"2026-12-08T01:00:00.000Z"}""",
            ShortcutRun,
        )
        var reads = 0
        val execution = ShortcutExecution(api, null, scope = this, get = { path ->
            assertEquals("/api/shortcuts/runs/8", path)
            reads += 1
            """{"run":{"id":8,"title":"Nightly","status":"${if (reads < 2) "running" else "ok"}","effect":"run","createdAt":"2026-12-08T01:00:00.000Z"}}"""
        }, initial = running)
        while (execution.run?.status == "running") delay(20)
        assertEquals(2, reads)
        assertEquals("ok", execution.run?.status)
        assertFalse(execution.canRetry)
    }

    @Test fun aLongerSentenceIsReadByTheModelAfterAPause() = runBlocking {
        val sent = ArrayList<String>()
        val store = OmniboxStore(api) { path, body ->
            sent.add("$path ${body.getString("text")}")
            """{"ok":true,"interpretation":{"kind":"action","key":"model:seoul:todo/create","action":${OmniboxTests.ACTION},"args":{"title":"Report"}}}"""
        }
        store.interpret("weather")
        assertFalse(store.guessing)
        val job = launch { store.interpret("add a todo called report") }
        delay(100)
        assertTrue(store.guessing)
        assertTrue(sent.isEmpty())
        job.join()
        assertEquals(listOf("/api/shortcuts/interpret add a todo called report"), sent)
        assertEquals("add a todo called report", store.guessText)
        assertEquals(JSONValue.Str("Report"), (store.guess as ShortcutGuess.Action).args["title"])
        assertFalse(store.guessing)
        // Typing on drops the request before it is sent.
        val first = launch { store.interpret("add a todo called alpha") }
        delay(100)
        first.cancel()
        store.interpret("add a todo called beta")
        assertEquals("/api/shortcuts/interpret add a todo called beta", sent.last())
        assertEquals(2, sent.size)
    }

    @Test fun aSpaceWithoutAModelSaysNothing() = runBlocking {
        val store = OmniboxStore(api) { _, _ -> throw dev.aispace.android.core.SpaceApiError.Http(503, "no model service") }
        store.interpret("add a todo called report")
        assertNull(store.guess)
        assertEquals("add a todo called report", store.guessText)
        assertFalse(store.guessing)
    }
}
