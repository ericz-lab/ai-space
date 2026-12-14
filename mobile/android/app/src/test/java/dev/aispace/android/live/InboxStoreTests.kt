package dev.aispace.android.live

import dev.aispace.android.core.CookieSource
import dev.aispace.android.core.InboxFilter
import dev.aispace.android.core.InboxSummary
import dev.aispace.android.core.SpaceApi
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.runBlocking
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.util.Collections
import java.util.concurrent.ConcurrentHashMap

/** The inbox's store against a scripted Space: the focus filter, an older Space's refusal of it, quiet apps. */
class InboxStoreTests {
    private lateinit var server: MockWebServer
    private val answers = ConcurrentHashMap<String, (RecordedRequest) -> MockResponse>()
    private val paths: MutableList<String> = Collections.synchronizedList(ArrayList())
    private val bodies: MutableList<String> = Collections.synchronizedList(ArrayList())

    private val thread = """{"thread":"n1","app":"feed","level":"info","text":"hello","unread":true}"""

    @Before fun start() {
        server = MockWebServer()
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                paths.add("${request.method} ${request.path}")
                if (request.method != "GET") bodies.add(request.body.clone().readUtf8())
                return answers["${request.method} ${request.path}"]?.invoke(request)
                    ?: MockResponse().setResponseCode(404).setBody("""{"ok":false,"error":"not found"}""")
            }
        }
        server.start()
    }

    @After fun stop() { server.shutdown() }

    private fun json(body: String, code: Int = 200) = MockResponse().setResponseCode(code).setHeader("content-type", "application/json").setBody(body)
    private fun store(scope: CoroutineScope) = InboxStore(SpaceApi(server.url("/").toUri(), CookieSource.none), scope)

    @Test fun opensOnFocusAndReadsTheQuietApps() = runBlocking {
        answers["GET /api/inbox?filter=focus&limit=200"] = { json("""{"ok":true,"items":[$thread],"summary":{"unread":1,"open":0},"quiet":["news"]}""") }
        val store = store(this)
        assertEquals(InboxFilter.focus, store.filter)
        store.refresh()
        assertEquals(listOf("GET /api/inbox?filter=focus&limit=200"), paths.toList())
        assertEquals(listOf("n1"), store.items.map { it.thread })
        assertEquals(listOf("news"), store.quiet)
        assertFalse(store.focusRefused)
        assertEquals(InboxFilter.entries, store.filters)
    }

    @Test fun anOlderSpaceRefusingFocusShowsAllWithoutAnError() = runBlocking {
        answers["GET /api/inbox?filter=focus&limit=200"] = { json("""{"ok":false,"error":"filter must be one of all, unread, open, done"}""", 400) }
        answers["GET /api/inbox?filter=all&limit=200"] = { json("""{"ok":true,"items":[$thread],"summary":{"unread":1,"open":0}}""") }
        val store = store(this)
        store.refresh()
        assertNull(store.error)
        assertTrue(store.loaded)
        assertEquals(InboxFilter.all, store.filter)
        assertTrue(store.focusRefused)
        assertFalse(InboxFilter.focus in store.filters)
        assertEquals(listOf("n1"), store.items.map { it.thread })
        // No `quiet` in the answer: the controls stay hidden.
        assertNull(store.quiet)
        // Focus is not asked again for the store's lifetime.
        paths.clear()
        store.refresh()
        assertEquals(listOf("GET /api/inbox?filter=all&limit=200"), paths.toList())
    }

    @Test fun anotherRefusalOfFocusIsShownAsItIs() = runBlocking {
        answers["GET /api/inbox?filter=focus&limit=200"] = { json("""{"ok":false,"error":"limit must be a number"}""", 400) }
        val store = store(this)
        store.refresh()
        assertNotNull(store.error)
        assertEquals(InboxFilter.focus, store.filter)
        assertFalse(store.focusRefused)
    }

    @Test fun quietingAnAppShowsTheNewCountsAndReadsAgain() = runBlocking {
        answers["GET /api/inbox?filter=focus&limit=200"] = { json("""{"ok":true,"items":[$thread],"summary":{"unread":9,"open":2},"quiet":[]}""") }
        answers["POST /api/inbox/quiet"] = { json("""{"ok":true,"quiet":["feed"],"summary":{"unread":1,"open":2}}""") }
        val store = store(this)
        store.refresh()
        assertEquals(emptyList<String>(), store.quiet)
        answers["GET /api/inbox?filter=focus&limit=200"] = { json("""{"ok":true,"items":[],"summary":{"unread":1,"open":2},"quiet":["feed"]}""") }
        paths.clear()
        store.setQuiet("feed", true)
        assertEquals(listOf("POST /api/inbox/quiet", "GET /api/inbox?filter=focus&limit=200"), paths.toList())
        val sent = JSONObject(bodies.single())
        assertEquals("feed", sent.getString("app"))
        assertTrue(sent.getBoolean("quiet"))
        assertEquals(listOf("feed"), store.quiet)
        assertEquals(InboxSummary(1, 2), store.summary)
        assertTrue(store.items.isEmpty())
        assertNull(store.saveError)
    }

    @Test fun aSpaceWithoutTheQuietRouteLosesTheControlsNotAnError() = runBlocking {
        // No route for the change: the scripted Space answers 404 to the POST.
        answers["GET /api/inbox?filter=focus&limit=200"] = { json("""{"ok":true,"items":[$thread],"summary":{"unread":1,"open":0}}""") }
        val store = store(this)
        store.refresh()
        store.setQuiet("feed", true)
        assertNull(store.saveError)
        assertNull(store.quiet)
    }
}
