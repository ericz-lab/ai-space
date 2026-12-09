package dev.aispace.android.live

import dev.aispace.android.core.AppStoreTests
import dev.aispace.android.core.CookieSource
import dev.aispace.android.core.SpaceApi
import dev.aispace.android.core.SpaceApiError
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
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
import org.junit.Assert.fail
import org.junit.Before
import org.junit.Test
import java.util.Collections
import java.util.concurrent.ConcurrentHashMap

/** The App Store's changes against a scripted Space: the owner's yes, progress, refusals, batches, uninstall. */
@OptIn(ExperimentalCoroutinesApi::class)
class CatalogStoreTests {
    private lateinit var server: MockWebServer
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default.limitedParallelism(1))
    private val answers = ConcurrentHashMap<String, (RecordedRequest) -> MockResponse>()
    private val requests: MutableList<RecordedRequest> = Collections.synchronizedList(ArrayList())
    private val bodies: MutableList<String> = Collections.synchronizedList(ArrayList())

    @Before fun start() {
        server = MockWebServer()
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                requests.add(request)
                val body = request.body.clone().readUtf8()
                if (request.method != "GET") bodies.add("${request.method} ${request.path} $body")
                val path = request.path!!.substringBefore('?')
                return answers["${request.method} $path"]?.invoke(request)
                    ?: MockResponse().setResponseCode(404).setBody("""{"ok":false,"error":"not found"}""")
            }
        }
        server.start()
        answers["GET /api/app-catalog"] = { json(AppStoreTests.VIEW) }
    }

    @After fun stop() {
        scope.cancel()
        server.shutdown()
    }

    private val api by lazy { SpaceApi(server.url("/").toUri(), CookieSource.none) }
    private fun store() = CatalogStore(api, scope)
    private fun json(body: String, code: Int = 200) = MockResponse().setResponseCode(code).setBody(body)
    private suspend fun <T> on(block: () -> T): T = withContext(scope.coroutineContext) { block() }

    private suspend fun until(what: String, ms: Long = 4000, ok: () -> Boolean) {
        try {
            withTimeout(ms) { while (!on(ok)) delay(10) }
        } catch (e: Exception) {
            throw AssertionError("timed out waiting for $what (sent $bodies)")
        }
    }

    @Test fun anUntrustedPublisherIsAskedAboutThenTheInstallIsSentAgainWithTrust() = runBlocking {
        var tries = 0
        answers["POST /api/app-catalog/notes/install"] = {
            tries += 1
            if (tries == 1) json("""{"ok":false,"code":"trust-required","error":"not trusted","publisher":{"id":"p","name":"Pub","keyId":"k1"}}""", 409)
            else json("""{"ok":true}""")
        }
        val s = store()
        val changes = ArrayList<String>()
        on { s.onChange = { changes.add("${it.app}:${it.action}") } }
        on { s.install("notes", dev.aispace.android.core.StoreRequest(withSource = true)) }
        until("the trust question") { s.ask != null }
        assertEquals("Pub", on { s.ask!!.publisher.name })
        on { s.ask!!.resolve(true) }
        until("the end of the change") { !s.busy }
        assertEquals(listOf("notes:installed"), changes)
        assertNull(on { s.err })
        assertEquals(listOf("notes"), on { s.done })
        val sent = bodies.filter { it.startsWith("POST /api/app-catalog/notes/install") }
        assertEquals(2, sent.size)
        val second = JSONObject(sent[1].substringAfter("install "))
        assertTrue(second.getBoolean("trust") && second.getBoolean("withSource"))
        // The catalogue is read again after the change.
        assertNotNull(on { s.view })
    }

    @Test fun aNoToTrustSendsNothingMore() = runBlocking {
        answers["POST /api/app-catalog/notes/install"] = {
            json("""{"ok":false,"code":"trust-required","error":"not trusted","publisher":{"id":"p","name":"Pub","keyId":"k1"}}""", 409)
        }
        val s = store()
        on { s.install("notes") }
        until("the trust question") { s.ask != null }
        on { s.ask!!.resolve(false) }
        until("the end of the change") { !s.busy }
        assertEquals(1, bodies.count { it.contains("/install") })
        assertNull(on { s.err })
        assertTrue(on { s.done }.isEmpty())
    }

    @Test fun changedSourceIsReplacedOnlyAfterTheOwnerSaysSo() = runBlocking {
        answers["POST /api/app-catalog/clock/upgrade"] = { r ->
            if (r.body.clone().readUtf8().contains("replaceSource")) json("""{"ok":true}""")
            else json("""{"ok":false,"code":"source-modified","error":"changed"}""", 409)
        }
        // The progress route is followed while the change runs.
        answers["GET /api/app-catalog/progress"] = { json("""{"progress":[{"app":"clock","kind":"upgrade","stage":"download","received":5,"total":10}]}""") }
        val s = store()
        on { s.showing() }
        on { s.upgrade("clock") }
        until("the source question") { s.askSource != null }
        until("the progress") { s.progress?.percent == 50 }
        assertEquals("upgrade", on { s.working?.how })
        on { s.askSource!!.resolve(true) }
        until("the end of the change") { !s.busy }
        assertNull(on { s.working })
        assertNull(on { s.progress })
        assertTrue(bodies.last { it.contains("/upgrade") }.contains("\"replaceSource\":true"))
        assertEquals(listOf("clock"), on { s.done })
    }

    @Test fun batchInstallStopsAtTheFirstRefusalAndUpdateAllGoesOn() = runBlocking {
        answers["POST /api/app-catalog/a/install"] = { json("""{"ok":true}""") }
        answers["POST /api/app-catalog/b/install"] = { json("""{"ok":false,"error":"download failed"}""", 502) }
        answers["POST /api/app-catalog/c/install"] = { json("""{"ok":true}""") }
        val s = store()
        val installed = ArrayList<String>()
        on { s.installPicked(listOf("a", "b", "c")) { installed.add(it) } }
        until("the batch") { !s.busy }
        assertEquals(listOf("a"), installed)
        assertEquals("b: download failed", on { s.err })
        assertFalse(bodies.any { it.contains("/c/install") })

        answers["POST /api/app-catalog/a/upgrade"] = { json("""{"ok":false,"error":"no release"}""", 404) }
        answers["POST /api/app-catalog/b/upgrade"] = { json("""{"ok":false,"error":"bad signature"}""", 502) }
        answers["POST /api/app-catalog/c/upgrade"] = { json("""{"ok":true}""") }
        on { s.updateAll(listOf("a", "b", "c")) }
        until("update all") { !s.busy }
        assertEquals("a: no release\nb: bad signature", on { s.err })
        assertTrue(on { s.done }.contains("c"))
    }

    @Test fun aRemovalGoesThroughThePackageLifecycle() = runBlocking {
        answers["DELETE /api/panel/packages/apps/clock"] = { json("""{"ok":true}""") }
        val s = store()
        var after = false
        on { s.remove("clock") { after = true } }
        until("the removal") { !s.busy }
        assertTrue(after)
        assertTrue(bodies.any { it.startsWith("DELETE /api/panel/packages/apps/clock") })
        assertFalse(requests.any { it.path!!.startsWith("/api/app-catalog/progress") })
    }

    @Test fun uninstallFallsBackToThePackageLifecycleForAPackageApp() = runBlocking {
        answers["DELETE /api/apps/clock"] = { json("""{"ok":false,"error":"use the package lifecycle API to uninstall this application"}""", 409) }
        answers["DELETE /api/panel/packages/apps/clock"] = { json("""{"ok":true}""") }
        answers["DELETE /api/peers/seoul/apps/clock"] = { json("""{"ok":false,"error":"use the package lifecycle API to uninstall this application"}""", 409) }
        val admin = AppAdmin(api)
        admin.uninstall("clock", null)
        assertTrue(bodies.any { it.startsWith("DELETE /api/panel/packages/apps/clock") })
        // A peer's app is not uninstalled on this Space by mistake.
        try {
            admin.uninstall("clock", "seoul")
            fail("a peer's refusal is shown")
        } catch (e: SpaceApiError.Http) {
            assertEquals(409, e.code)
        }
        assertEquals(1, bodies.count { it.startsWith("DELETE /api/panel/packages/apps/clock") })
    }

    @Test fun addingAndCreatingAppsAnswerWhatWasMade() = runBlocking {
        answers["POST /api/apps"] = { json("""{"ok":true,"app":{"id":"docs","name":"docs"}}""") }
        answers["POST /api/studio/apps"] = { r ->
            if (r.body.clone().readUtf8().contains("taken")) json("""{"ok":false,"error":"an app named taken already exists"}""", 409)
            else json("""{"ok":true,"dir":"/w/apps/tally","build":{"app":"tally","version":"0.1.0"}}""")
        }
        answers["GET /api/app-catalog/updates"] = { json("""{"ok":true,"count":2,"apps":[]}""") }
        val admin = AppAdmin(api)
        assertEquals("docs", admin.addLink(" https://docs.example "))
        assertTrue(bodies.any { it.contains("\"link\":\"https://docs.example\"") })
        assertEquals("tally", admin.create("tally", "Tally", "Count things").app)
        try {
            admin.create("taken", "", "x")
            fail("a refusal is thrown")
        } catch (e: SpaceApiError.Http) {
            assertEquals("an app named taken already exists", e.msg)
        }
        assertEquals(2, admin.updates())
        assertEquals(0, admin.welcomeOffers())
    }

    @Test fun aChangeWhoseAnswerIsLostIsFollowedToItsEndBeforeTheNext() = runBlocking {
        // A proxy's time limit answers in its own words while the Space goes on installing.
        answers["POST /api/app-catalog/notes/install"] = { MockResponse().setResponseCode(524).setBody("A timeout occurred") }
        answers["POST /api/app-catalog/clock/upgrade"] = { json("""{"ok":true}""") }
        val reads = java.util.concurrent.atomic.AtomicInteger(0)
        answers["GET /api/app-catalog/progress"] = {
            if (reads.incrementAndGet() <= 2) json("""{"progress":[{"app":"notes","kind":"install","stage":"download","received":5,"total":10}]}""")
            else json("""{"progress":[]}""")
        }
        // The catalog then shows notes installed.
        answers["GET /api/app-catalog"] = {
            json(AppStoreTests.VIEW.replace(Regex("\"name\":\"notes\"(.*?)\"state\":\"available\"", RegexOption.DOT_MATCHES_ALL)) { m ->
                m.value.replace("\"state\":\"available\"", "\"installed\":{\"version\":\"1.0.0\",\"origin\":\"package\"},\"state\":\"installed\"")
            })
        }
        val s = store()
        on { s.lostPollMs = 20 }
        val changes = ArrayList<String>()
        on { s.onChange = { changes.add("${it.app}:${it.action}") } }
        on { s.installPicked(listOf("notes")) }
        until("the batch") { !s.busy }
        assertEquals(listOf("notes:installed"), changes)
        assertNull(on { s.err })
        assertTrue(reads.get() >= 3)

        // A lost answer of a change that did not land is a failure, said once it is known.
        answers["POST /api/app-catalog/clock/upgrade"] = { MockResponse().setResponseCode(502).setBody("<html>bad gateway</html>") }
        on { s.updateAll(listOf("clock")) }
        until("update all") { !s.busy }
        assertTrue(on { s.err }!!.startsWith("clock: "))
    }

    @Test fun theStepIsReadOnlyWhileAStorePageShowsIt() = runBlocking {
        val gate = java.util.concurrent.CountDownLatch(1)
        answers["POST /api/app-catalog/notes/install"] = { gate.await(5, java.util.concurrent.TimeUnit.SECONDS); json("""{"ok":true}""") }
        answers["GET /api/app-catalog/progress"] = { json("""{"progress":[]}""") }
        val s = store()
        on { s.install("notes") }
        delay(1200)
        assertFalse(requests.any { it.path!!.startsWith("/api/app-catalog/progress") })
        val gone = on { s.showing() }
        until("a read of the step") { requests.any { it.path!!.startsWith("/api/app-catalog/progress") } }
        on { gone() }
        gate.countDown()
        until("the end of the change") { !s.busy }
    }
}
