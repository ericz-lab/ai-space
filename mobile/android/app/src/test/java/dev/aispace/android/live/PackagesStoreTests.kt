package dev.aispace.android.live

import dev.aispace.android.core.CookieSource
import dev.aispace.android.core.SpaceApi
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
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

/** The Packages page against a scripted Space: each change's method, path, headers and body, and the refusals shown. */
class PackagesStoreTests {
    private lateinit var server: MockWebServer
    private val seen: MutableList<RecordedRequest> = Collections.synchronizedList(ArrayList())
    private val bodies: MutableList<ByteArray> = Collections.synchronizedList(ArrayList())

    /** Answers by `METHOD path`; a test may change one before it asks. */
    private val answers: MutableMap<String, MockResponse> = Collections.synchronizedMap(HashMap())

    private fun ok(body: String = """{"ok":true}""") = MockResponse().setBody(body)

    @Before fun start() {
        answers["GET /api/panel/package-catalogue"] = ok(
            """{"ok":true,"spaceId":"abc","apps":[{"app":"clock","title":"Clock","version":"1.1.0","state":"running",
               "runtime":{"state":"running","kind":"process","mode":"on-demand","declaredMode":"on-demand"}}],"remotes":[]}""",
        )
        answers["GET /api/panel/connections"] = ok(
            """{"ok":true,"connections":[{"id":"c1","remoteSpaceId":"abcdef01","direction":"incoming","apps":["clock"],"enabled":true,"connected":false,"scopes":["manage","panel"]}]}""",
        )
        answers["GET /api/panel/packages"] = ok("""{"ok":true,"operations":[{"id":"op0","app":"clock","version":"1.0.0","state":"retired"}]}""")
        server = MockWebServer()
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                seen.add(request)
                bodies.add(request.body.readByteArray())
                return answers["${request.method} ${request.path}"]
                    ?: MockResponse().setResponseCode(404).setBody("""{"ok":false,"error":"not found"}""")
            }
        }
        server.start()
    }

    @After fun stop() = server.shutdown()

    private val main = Dispatchers.Default.limitedParallelism(1)

    private fun last(method: String, path: String): Pair<RecordedRequest, String> {
        val i = seen.indexOfLast { it.method == method && it.path == path }
        assertTrue("$method $path was not asked", i >= 0)
        return seen[i] to String(bodies[i])
    }

    private fun json(s: String) = JSONObject(s).toString()

    private fun origin() = server.url("/").toString().removeSuffix("/")

    @Test fun readsTheCatalogueConnectionsAndRetainedVersions() = runBlocking(main) {
        val scope = CoroutineScope(SupervisorJob() + main)
        val store = PackagesStore(SpaceApi(server.url("/").toUri(), CookieSource.none), scope)
        store.refresh()
        assertTrue(store.loaded)
        assertEquals(listOf("clock"), store.local.map { it.app })
        assertEquals(listOf("manage", "panel"), store.links.single().scopes)
        assertEquals(listOf("op0"), store.operations.map { it.id })
        scope.cancel()
    }

    @Test fun controlsAProcessAndItsModeAndShowsARefusal() = runBlocking(main) {
        val scope = CoroutineScope(SupervisorJob() + main)
        val store = PackagesStore(SpaceApi(server.url("/").toUri(), CookieSource.none), scope)
        store.refresh()
        answers["POST /api/panel/packages/apps/clock/runtime"] = ok("""{"ok":true,"runtime":{"state":"stopped"}}""")
        store.control("clock", "stop")
        val (r, body) = last("POST", "/api/panel/packages/apps/clock/runtime")
        assertEquals(json("""{"action":"stop"}"""), json(body))
        assertEquals(origin(), r.getHeader("Origin"))
        store.setMode(store.local.single(), "background")
        assertEquals(json("""{"mode":"background"}"""), json(last("POST", "/api/panel/packages/apps/clock/runtime").second))
        store.setMode(store.local.single(), "on-demand")
        assertEquals(json("""{"mode":"default"}"""), json(last("POST", "/api/panel/packages/apps/clock/runtime").second))
        assertNull(store.saveError)
        answers["POST /api/panel/packages/apps/clock/runtime"] = MockResponse().setResponseCode(409).setBody("""{"ok":false,"error":"clock is paused"}""")
        store.control("clock", "start")
        assertEquals("clock is paused (HTTP 409)", store.saveError)
        scope.cancel()
    }

    @Test fun rollsBackAndUninstallsThroughTheLifecycle() = runBlocking(main) {
        val scope = CoroutineScope(SupervisorJob() + main)
        val store = PackagesStore(SpaceApi(server.url("/").toUri(), CookieSource.none), scope)
        answers["POST /api/panel/packages/apps/clock/rollback"] = ok("""{"ok":true,"change":{"state":"done"}}""")
        store.rollback("clock", "op0")
        val (r, body) = last("POST", "/api/panel/packages/apps/clock/rollback")
        assertEquals(json("""{"operationId":"op0"}"""), json(body))
        assertNotNull(r.getHeader("idempotency-key"))
        assertNull(store.saveError)
        // A lifecycle refusal names the change's own error.
        answers["DELETE /api/panel/packages/apps/clock"] = MockResponse().setResponseCode(409).setBody("""{"ok":false,"change":{"state":"failed","error":"package is busy"}}""")
        store.remove("clock")
        val (d, _) = last("DELETE", "/api/panel/packages/apps/clock")
        assertEquals(origin(), d.getHeader("Origin"))
        assertEquals("package is busy (HTTP 409)", store.saveError)
        scope.cancel()
    }

    @Test fun installsAPackageFileAndFollowsOneStillInstalling() = runBlocking(main) {
        val scope = CoroutineScope(SupervisorJob() + main)
        val store = PackagesStore(SpaceApi(server.url("/").toUri(), CookieSource.none), scope)
        answers["POST /api/panel/packages"] = MockResponse().setResponseCode(202).setBody("""{"ok":true,"operation":{"state":"installing"}}""")
        assertTrue(store.install(byteArrayOf(1, 2, 3), upgrade = false, unsigned = true))
        val (r, _) = last("POST", "/api/panel/packages")
        assertEquals(listOf<Byte>(1, 2, 3), bodies[seen.indexOf(r)].toList())
        assertEquals("application/octet-stream", r.getHeader("Content-Type"))
        assertEquals("true", r.getHeader("x-space-allow-unsigned"))
        assertNull(r.getHeader("x-space-upgrade"))
        assertEquals(origin(), r.getHeader("Origin"))
        val key = r.getHeader("idempotency-key")!!
        // Still installing: remembered, and asked after until it settles.
        assertEquals(key, store.pending?.id)
        assertEquals("installing", store.pendingState)
        // Another store for the same Space (the page opened again) still has it.
        assertEquals(key, PackagesStore(SpaceApi(server.url("/").toUri(), CookieSource.none), scope).pending?.id)
        assertFalse(store.install(byteArrayOf(4), upgrade = false, unsigned = false))
        answers["GET /api/panel/packages"] = ok("""{"ok":true,"operations":[{"id":"$key","app":"clock","version":"1.2.0","state":"installed"}]}""")
        store.check()
        assertNull(store.pending)
        assertNull(PackagesStore(SpaceApi(server.url("/").toUri(), CookieSource.none), scope).pending)

        // An upgrade the Space refuses: the error is shown and, settled, nothing is left pending.
        answers["POST /api/panel/packages"] = MockResponse().setResponseCode(409).setBody("""{"ok":false,"change":{"state":"failed","error":"same version"}}""")
        assertFalse(store.install(byteArrayOf(9), upgrade = true, unsigned = false))
        assertEquals("true", last("POST", "/api/panel/packages").first.getHeader("x-space-upgrade"))
        assertEquals("same version (HTTP 409)", store.saveError)
        assertNull(store.pending)
        scope.cancel()
    }

    @Test fun changesAConnectionsNameScopesTrustAndRemovesIt() = runBlocking(main) {
        val scope = CoroutineScope(SupervisorJob() + main)
        val store = PackagesStore(SpaceApi(server.url("/").toUri(), CookieSource.none), scope)
        store.refresh()
        val link = store.links.single()
        answers["PATCH /api/panel/connections/c1"] = ok("""{"ok":true,"connection":{}}""")
        store.setAlias(link, " seoul ")
        assertEquals(json("""{"alias":"seoul"}"""), json(last("PATCH", "/api/panel/connections/c1").second))
        store.setAlias(link, "")
        assertEquals("""{"alias":null}""", last("PATCH", "/api/panel/connections/c1").second)
        store.setScope(link, "tasks", true)
        assertEquals("""{"scopes":["panel","tasks","manage"]}""", last("PATCH", "/api/panel/connections/c1").second)
        store.setScope(link, "manage", false)
        assertEquals("""{"scopes":["panel"]}""", last("PATCH", "/api/panel/connections/c1").second)
        store.setFullTrust(link, true)
        assertEquals("""{"fullTrust":true}""", last("PATCH", "/api/panel/connections/c1").second)
        store.setShared(link, "notes", true)
        assertEquals("""{"apps":["clock","notes"]}""", last("PATCH", "/api/panel/connections/c1").second)
        assertNull(store.saveError)
        answers["PATCH /api/panel/connections/c1"] = MockResponse().setResponseCode(400).setBody("""{"ok":false,"error":"alias must be a peer name"}""")
        store.setAlias(link, "Bad Name")
        assertEquals("alias must be a peer name (HTTP 400)", store.saveError)

        answers["DELETE /api/panel/connections/c1"] = ok("""{"ok":true,"connection":{}}""")
        store.removeConnection(link)
        assertEquals(origin(), last("DELETE", "/api/panel/connections/c1").first.getHeader("Origin"))
        assertNull(store.saveError)
        scope.cancel()
    }

    @Test fun makesAConnectionAndShowsItsTokenOnce() = runBlocking(main) {
        val scope = CoroutineScope(SupervisorJob() + main)
        val store = PackagesStore(SpaceApi(server.url("/").toUri(), CookieSource.none), scope)
        answers["POST /api/panel/connections"] = ok("""{"ok":true,"connection":{"id":"c2"},"token":"secret-token"}""")
        assertTrue(store.addConnection("remote-id", outgoing = false, url = "", tokenEnv = ""))
        assertEquals(json("""{"remoteSpaceId":"remote-id","direction":"incoming","apps":[]}"""), json(last("POST", "/api/panel/connections").second))
        assertEquals("secret-token", store.invite)
        answers["POST /api/panel/connections"] = MockResponse().setResponseCode(400).setBody("""{"ok":false,"error":"tokenEnv is required"}""")
        assertFalse(store.addConnection("remote-id", outgoing = true, url = "https://hub.example", tokenEnv = ""))
        assertEquals("tokenEnv is required (HTTP 400)", store.saveError)
        scope.cancel()
    }
}
