package dev.aispace.android.live

import dev.aispace.android.core.CookieSource
import dev.aispace.android.core.PeerReach
import dev.aispace.android.core.ServiceAction
import dev.aispace.android.core.SpaceApi
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.runBlocking
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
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

/** Settings › Status's store against a scripted Space: the routes read side by side, a failed one alone, the service action. */
class StatusStoreTests {
    private lateinit var server: MockWebServer
    private val answers = ConcurrentHashMap<String, (RecordedRequest) -> MockResponse>()
    private val paths: MutableList<String> = Collections.synchronizedList(ArrayList())
    private val bodies: MutableList<String> = Collections.synchronizedList(ArrayList())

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
        answers["GET /api/mesh"] = { json("""{"ok":true,"available":true,"self":{"name":"seoul","dnsName":"seoul.ts.internal","addresses":["100.64.0.1"],"online":true,"tags":[]},"nodes":[{"name":"macbook","dnsName":"macbook.ts.internal","addresses":["100.64.0.2"],"online":true,"tags":[],"path":"relay"}],"connections":[]}""") }
        answers["GET /api/panel/connections"] = { json("""{"ok":true,"spaceId":"s","connections":[{"id":"c1","remoteSpaceId":"aaaaaaaa","direction":"outgoing","url":"http://macbook.ts.internal:8700","enabled":true,"remoteName":"macbook","via":"endpoint","mesh":{"node":"macbook","path":"relay"}}]}""") }
        answers["GET /api/space/uptime"] = { json("""{"ok":true,"uptime":{"startedAt":"2026-12-08T00:00:00.000Z","currentMs":60000,"totalMs":120000,"firstStartedAt":"2026-12-01T00:00:00.000Z","restarts":1}}""") }
        answers["GET /api/model/status"] = { json("""{"ok":true,"fallback":{},"servesPeers":[],"machines":[{"machine":"","runtime":"claude","kind":"claude","installed":true,"used":true}]}""") }
        answers["GET /api/speech"] = { json("""{"ok":true,"configured":true,"warnings":[],"default":{"asr":"vs"},"fallback":{},"providers":[{"provider":"vs","kind":"speech-server","capabilities":["transcribe"],"selfHosted":true,"where":"david","located":true,"roles":["asr"],"used":true}],"usage24h":{"calls":0,"audioSeconds":0,"chars":0,"costUsd":0}}""") }
    }

    @After fun stop() { server.shutdown() }

    private fun json(body: String, code: Int = 200) = MockResponse().setResponseCode(code).setHeader("content-type", "application/json").setBody(body)
    private fun store(scope: CoroutineScope) = StatusStore(SpaceApi(server.url("/").toUri(), CookieSource.none), scope)

    @Test fun readsEveryRoute() = runBlocking {
        val store = store(this)
        store.refresh()
        val r = store.report!!
        assertEquals(
            setOf("GET /api/mesh", "GET /api/panel/connections", "GET /api/space/uptime", "GET /api/model/status", "GET /api/speech"),
            paths.toSet(),
        )
        assertEquals(listOf("seoul", "macbook"), r.mesh!!.all.map { it.name })
        assertEquals(PeerReach.MeshRelay, r.reach("macbook"))
        assertEquals(120000.0, r.uptime!!.totalMs, 0.0)
        assertEquals("claude", r.runtimes!!.cells.single().runtime)
        assertEquals("vs", r.speech!!.providers.single().provider)
        assertTrue(store.loaded)
        assertNull(store.error)
    }

    @Test fun aFailedRouteLeavesOnlyItsGroupOut() = runBlocking {
        // An older Space without uptime or speech; a session the mesh refuses.
        answers.remove("GET /api/space/uptime")
        answers.remove("GET /api/speech")
        answers["GET /api/mesh"] = { json("""{"ok":false,"error":"unauthorized"}""", 401) }
        val store = store(this)
        store.refresh()
        val r = store.report!!
        assertNull(r.mesh)
        assertNull(r.uptime)
        assertNull(r.speech)
        assertNotNull(r.runtimes)
        assertEquals(1, r.connections.size)
        assertNull(store.error)
    }

    @Test fun aServiceActionPostsItsAction() = runBlocking {
        answers["POST /api/apps/todo/service"] = { json("""{"ok":true,"service":{"app":"todo","supervisor":"space"}}""") }
        val store = store(this)
        assertTrue(store.control("todo", ServiceAction.restart))
        assertEquals(listOf("POST /api/apps/todo/service"), paths.filter { it.startsWith("POST") })
        assertEquals(listOf("""{"action":"restart"}"""), bodies)
        assertNull(store.controlError)
        assertNull(store.busyApp)
    }

    @Test fun aRefusalIsShown() = runBlocking {
        answers["POST /api/apps/todo/service"] = { json("""{"ok":false,"error":"todo is supervised by the operator: run systemctl --user stop todo"}""", 409) }
        val store = store(this)
        assertFalse(store.control("todo", ServiceAction.stop))
        assertEquals("""{"action":"stop"}""", bodies.single())
        val error = store.controlError!!
        assertTrue(error, error.startsWith("todo: "))
        assertTrue(error, error.contains("supervised by the operator"))
        assertTrue(error, error.contains("409"))
        assertNull(store.busyApp)

        // The next action that is taken clears it.
        answers["POST /api/apps/todo/service"] = { json("""{"ok":true}""") }
        assertTrue(store.control("todo", ServiceAction.start))
        assertNull(store.controlError)
    }
}
