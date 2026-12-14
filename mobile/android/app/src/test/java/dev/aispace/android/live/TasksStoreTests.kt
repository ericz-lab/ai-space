package dev.aispace.android.live

import dev.aispace.android.core.CookieSource
import dev.aispace.android.core.SpaceApi
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.util.Collections

/** The Tasks page on a hub: this Space's tasks beside each peer's, read, opened and changed through the hub. */
class TasksStoreTests {
    private lateinit var server: MockWebServer
    private val requests: MutableList<String> = Collections.synchronizedList(ArrayList())
    private val bodies: MutableMap<String, String> = Collections.synchronizedMap(HashMap())
    private val origins: MutableMap<String, String?> = Collections.synchronizedMap(HashMap())

    private fun task(id: String, app: String, model: String? = null) =
        """{"id":"$id","app":"$app","name":"$id","enabled":true,"schedule":{"kind":"manual"},"modelSelectable":true,"target":{"kind":"agent"},
           "overrides":{${model?.let { "\"model\":\"$it\"" } ?: ""}},"state":{"lastStatus":"ok"}}"""

    @Before fun start() {
        server = MockWebServer()
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val line = "${request.method} ${request.path}"
                requests.add(line)
                bodies[line] = request.body.readUtf8()
                origins[line] = request.getHeader("Origin")
                return when (line) {
                    "GET /api/tasks" -> MockResponse().setBody("""{"ok":true,"tasks":[${task("h1", "todo")}]}""")
                    "GET /api/tasks/models" -> MockResponse().setBody("""{"ok":true,"models":[]}""")
                    "GET /api/apps?all=1" -> MockResponse().setBody("""{"apps":[{"name":"todo","title":"Todo"},{"name":"reader","id":"seoul/reader","title":"Reader"}]}""")
                    "GET /api/peers" -> MockResponse().setBody("""{"peers":[{"name":"seoul"},{"name":"david"},{"name":"old"},{"name":"locked"}]}""")
                    "GET /api/peers/seoul/tasks" -> MockResponse().setBody("""{"ok":true,"tasks":[${task("p1", "reader")}]}""")
                    "GET /api/peers/david/tasks" -> MockResponse().setResponseCode(502).setBody("""{"ok":false,"error":"peer david unreachable: timeout"}""")
                    "GET /api/peers/old/tasks" -> MockResponse().setResponseCode(404).setBody("""{"ok":false,"error":"not found"}""")
                    "GET /api/peers/locked/tasks" -> MockResponse().setBody("""{"ok":false,"error":"tasks scope not granted"}""")
                    "GET /api/peers/seoul/tasks/p1/runs?limit=20" -> MockResponse().setBody("""{"ok":true,"runs":[{"id":7,"startedAt":1765000000000,"endedAt":1765000001000,"status":"ok"}]}""")
                    "GET /api/peers/seoul/tasks/models" -> MockResponse().setBody(
                        """{"ok":true,"models":[{"value":"codex/basic","runtime":"codex","tier":"basic","model":"sol","capabilities":{"agent":true,"complete":true}}]}""",
                    )
                    "PATCH /api/peers/seoul/tasks/p1/model" -> MockResponse().setBody("""{"ok":true,"task":${task("p1", "reader", "codex/basic")}}""")
                    "PATCH /api/peers/seoul/tasks/p2/model" -> MockResponse().setResponseCode(400).setBody("""{"ok":false,"error":"unknown model"}""")
                    else -> MockResponse().setResponseCode(404).setBody("""{"ok":false,"error":"not found"}""")
                }
            }
        }
        server.start()
    }

    @After fun stop() = server.shutdown()

    /** The stores change their state on one thread, as on the main thread in the app. */
    private val main = Dispatchers.Default.limitedParallelism(1)

    private suspend fun settled(store: TasksStore) = withTimeout(5000) {
        while (store.peers.any { it.isLoading }) delay(10)
    }

    @Test fun readsEachPeersTasksBesideThisSpacesAndSaysWhyOneHasNone() = runBlocking(main) {
        val scope = CoroutineScope(SupervisorJob() + main)
        val store = TasksStore(SpaceApi(server.url("/").toUri(), CookieSource.none), scope)
        store.refresh()
        settled(store)
        assertTrue(store.loaded)
        assertEquals(listOf("h1"), store.tasks.map { it.id })
        // The peers by name, each with its tasks or why there are none.
        assertEquals(listOf("david", "locked", "old", "seoul"), store.peers.map { it.peer })
        val byName = store.peers.associateBy { it.peer }
        assertEquals("peer david unreachable: timeout", byName["david"]?.error)
        assertEquals("tasks scope not granted", byName["locked"]?.error)
        assertTrue(byName["old"]!!.old)
        assertEquals(listOf("p1"), byName["seoul"]?.tasks?.map { it.id })
        // A peer's app takes its title from the hub's `<peer>/<app>` label, its icon from the peer.
        val group = store.groups(byName["seoul"]!!).single()
        assertEquals("Reader", store.title(group.app, group.peer))
        assertEquals("/api/peers/seoul/apps/reader/icon", store.icon(group.app, group.peer))
        assertEquals(2, store.counts.total)
        assertEquals("h1", store.task("h1")?.id)
        assertNull(store.task("h1", "seoul"))
        scope.cancel()
    }

    @Test fun opensAPeersTaskThroughTheHubAndChangesItsModelThere() = runBlocking(main) {
        val scope = CoroutineScope(SupervisorJob() + main)
        val store = TasksStore(SpaceApi(server.url("/").toUri(), CookieSource.none), scope)
        store.refresh()
        settled(store)
        store.loadRuns("p1", "seoul")
        assertEquals(listOf(7), store.runs["seoul/p1"]?.map { it.id })
        store.loadOptions("seoul")
        assertEquals(listOf("codex/basic"), store.options("seoul").map { it.value })
        assertTrue(store.options(null).isEmpty())

        store.setModel("p1", "codex/basic", "seoul")
        val line = "PATCH /api/peers/seoul/tasks/p1/model"
        assertEquals(JSONObject().put("model", "codex/basic").toString(), bodies[line])
        // The hub forwards this change only from the Space's own origin.
        assertEquals(server.url("/").toString().removeSuffix("/"), origins[line])
        assertEquals("codex/basic", store.task("p1", "seoul")?.overrides?.model)
        assertNull(store.saveError)

        store.setModel("p2", null, "seoul")
        assertEquals("""{"model":null}""", bodies["PATCH /api/peers/seoul/tasks/p2/model"])
        assertEquals("unknown model (HTTP 400)", store.saveError)
        scope.cancel()
    }
}
