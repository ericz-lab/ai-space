package dev.aispace.android.core

import kotlinx.coroutines.runBlocking
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import okhttp3.mockwebserver.SocketPolicy
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Before
import org.junit.Test
import java.io.IOException
import java.net.SocketTimeoutException
import java.security.cert.CertificateException
import java.util.concurrent.atomic.AtomicInteger
import javax.net.ssl.SSLHandshakeException
import javax.net.ssl.SSLPeerUnverifiedException

class PageTriesTests {
    private val soon = PageTries.Verdict.Again(500)

    @Test fun aSilentTryEndsAndTheNextOneHasItsOwnTime() {
        val t = PageTries(100_000)
        assertEquals(PageTries.Verdict.Wait, t.look(102_000))
        assertEquals(PageTries.Verdict.Wait, t.look(104_500))
        assertEquals(soon, t.look(105_000))
        assertEquals(2, t.number)
        // The wait before it does not count.
        assertEquals(PageTries.Verdict.Wait, t.look(107_000))
        assertEquals(PageTries.Verdict.Wait, t.look(109_900))
        assertEquals(soon, t.look(110_500))
        // Nor does clearing the old connections away, which takes longer.
        t.opened(114_500)
        assertEquals(PageTries.Verdict.Wait, t.look(115_000))
    }

    @Test fun whatComesPutsTheEndOff() {
        val t = PageTries(0)
        for (s in 1..20) { t.hear(s * 1_000L); assertEquals(PageTries.Verdict.Wait, t.look(s * 1_000L + 500)) }
        assertEquals(PageTries.Verdict.Wait, t.look(23_000))
        assertEquals(soon, t.look(25_000))
    }

    @Test fun aPhoneThatSleptStartsAnew() {
        val t = PageTries(0)
        assertEquals(PageTries.Verdict.Wait, t.look(1_000))
        t.hear(1_000)
        assertEquals(soon, t.look(5_000))
    }

    @Test fun theTriesEnd() {
        val t = PageTries(0)
        assertEquals(
            listOf(soon, soon, PageTries.Verdict.Again(1_000), PageTries.Verdict.Again(1_000), PageTries.Verdict.Again(2_000), PageTries.Verdict.GiveUp),
            PageTries.ends.map { t.over(0) },
        )
        assertEquals(PageTries.Verdict.GiveUp, t.over(0))
    }
}

/** A remote Space's requests over a network that swallows answers. */
class RemoteApiTests {
    private lateinit var server: MockWebServer
    private val asked = AtomicInteger()
    private var swallow = 0
    private var answer = MockResponse().setBody("""{"ok":true}""").setHeader("Content-Type", "application/json")

    @Before fun start() {
        server = MockWebServer()
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse =
                if (asked.getAndIncrement() < swallow) MockResponse().setSocketPolicy(SocketPolicy.NO_RESPONSE) else answer
        }
        server.start()
    }

    @After fun stop() = server.shutdown()

    private fun api(remote: Boolean = true) =
        SpaceApi(server.url("/").toUri(), CookieSource.none, quietMs = 400, isRemote = remote, readEnds = longArrayOf(300, 300, 300))

    @Test fun whichFailuresAreTheNetworks() {
        for (e in listOf(SocketTimeoutException(), IOException("reset"), SSLHandshakeException("connection closed"))) {
            assertTrue(WeakNetwork.isLost(e))
            assertFalse(WeakNetwork.isUntrusted(e))
        }
        for (e in listOf(SSLPeerUnverifiedException("host"), SSLHandshakeException("chain").also { it.initCause(CertificateException("no")) })) {
            assertTrue(WeakNetwork.isUntrusted(e))
            assertFalse(WeakNetwork.isLost(e))
        }
        assertFalse(WeakNetwork.isLost(SpaceApiError.InvalidResponse))
    }

    @Test fun aSwallowedReadIsAskedAgainOverANewConnection() = runBlocking {
        swallow = 2
        assertEquals("""{"ok":true}""", api().text("/api/x"))
        assertEquals(listOf(0, 0, 0), List(3) { server.takeRequest().sequenceNumber })
    }

    @Test fun aReadIsGivenUpAfterItsTries() = runBlocking {
        swallow = 99
        try { api().text("/api/x"); fail() } catch (e: IOException) {}
        assertEquals(3, asked.get())
    }

    @Test fun aWriteIsSentOnceWhateverBecomesOfIt() = runBlocking {
        swallow = 99
        try { api().send("POST", "/api/x", JSONObject()); fail() } catch (e: IOException) {}
        assertEquals(1, asked.get())
        // Nor by OkHttp itself, down a connection the Space closed under it.
        asked.set(0)
        swallow = 0
        val api = api()
        answer = answer.clone().setSocketPolicy(SocketPolicy.DISCONNECT_AFTER_REQUEST)
        try { api.send("POST", "/api/x", JSONObject()); fail() } catch (e: IOException) {}
        assertEquals(1, asked.get())
    }

    @Test fun renewingLeavesTheOldConnectionsBehind() = runBlocking {
        val api = api()
        api.text("/api/x")
        api.text("/api/x")
        api.renewConnections()
        api.text("/api/x")
        assertEquals(listOf(0, 1, 0), List(3) { server.takeRequest().sequenceNumber })
        // A Space saved by its address keeps them.
        val typed = api(remote = false)
        typed.text("/api/x")
        typed.renewConnections()
        typed.text("/api/x")
        assertEquals(listOf(0, 1), List(2) { server.takeRequest().sequenceNumber })
    }

    @Test fun aRemovedDeviceIsHeardOfOnce() = runBlocking {
        val told = AtomicInteger()
        val api = api().also { it.onUnpaired = { told.incrementAndGet() } }
        answer = answer.clone().setResponseCode(401).setBody("""{"ok":false,"auth":"unpaired","error":"connect this device first"}""")
        try { api.text("/api/x"); fail() } catch (e: SpaceApiError.AuthenticationRequired) {}
        assertEquals(1, told.get())
        assertEquals(SpaceState.Unpaired, api.probe())
        // Another 401 says nothing of the device, and a Space saved by its address has no such word.
        answer = answer.clone().setBody("""{"ok":false}""")
        try { api.send("POST", "/api/x", JSONObject()) } catch (e: SpaceApiError.AuthenticationRequired) {}
        assertEquals(2, told.get())
    }

    @Test fun aRouteThatIsNotOpenToADeviceIsNoSignIn() = runBlocking {
        answer = answer.clone().setResponseCode(403).setBody("""{"ok":false,"error":"not over remote access: do this on the computer"}""")
        try { api().text("/api/x"); fail() } catch (e: SpaceApiError.Http) { assertEquals(403, e.code) }
        try { api(remote = false).text("/api/x"); fail() } catch (e: SpaceApiError.Http) { assertEquals(403, e.code) }
    }

    @Test fun theProbeSaysWhereTheSpaceStands() = runBlocking {
        answer = answer.clone().setBody("""{"ok":true,"layout":{}}""")
        assertEquals(SpaceState.Ready, api().probe())
        answer = answer.clone().setResponseCode(502)
        assertTrue(api().probe() is SpaceState.Unreachable)
    }
}
