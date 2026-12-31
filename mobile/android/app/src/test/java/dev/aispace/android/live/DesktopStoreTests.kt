package dev.aispace.android.live

import dev.aispace.android.core.CookieSource
import dev.aispace.android.core.DeskFrame
import dev.aispace.android.core.DeskInfo
import dev.aispace.android.core.DeskState
import dev.aispace.android.core.SpaceApi
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import okio.ByteString
import okio.ByteString.Companion.toByteString
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.ConcurrentHashMap

/** The store against a scripted Space: the status, the passphrase, a session's ticket and socket, leaving. */
@OptIn(ExperimentalCoroutinesApi::class)
class DesktopStoreTests {
    private lateinit var server: MockWebServer
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default.limitedParallelism(1))

    /** Answers by method and path; the socket's upgrade on its own. */
    private val answers = ConcurrentHashMap<String, () -> MockResponse>()
    // Copy-on-write: the checks iterate them while the server's threads add to them (a synchronized
    // list's iterator is not, and its ConcurrentModificationException read as a timeout: the flake).
    private val requests: MutableList<RecordedRequest> = CopyOnWriteArrayList()

    /** What the viewer sent on the socket, as text. */
    private val sent: MutableList<String> = CopyOnWriteArrayList()

    @Before fun start() {
        server = MockWebServer()
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                requests.add(request)
                val path = request.path!!.substringBefore('?')
                return answers["${request.method} $path"]?.invoke() ?: MockResponse().setResponseCode(404).setBody("""{"ok":false,"error":"not found"}""")
            }
        }
        server.start()
    }

    @After fun stop() {
        scope.cancel()
        server.shutdown()
    }

    private fun store() = DesktopStore(SpaceApi(server.url("/").toUri(), CookieSource.none), scope)

    private suspend fun until(what: String, ms: Long = 4000, ok: () -> Boolean) {
        try {
            withTimeout(ms) { while (!ok()) delay(10) }
        } catch (e: kotlinx.coroutines.TimeoutCancellationException) {
            throw AssertionError("timed out waiting for $what (requests ${requests.map { "${it.method} ${it.path}" }}, sent $sent)")
        }
    }

    /** Runs on the store's own thread, as the page's calls run on the main thread. */
    private suspend fun <T> on(block: () -> T): T = withContext(scope.coroutineContext) { block() }

    private fun json(body: String) = { MockResponse().setBody(body) }

    private val status = """
        {"ok":true,"enabled":true,"encoder":"x264enc","modes":["video","pictures"],"platform":"linux","passphrase":false,
         "qualities":["auto","smooth"],"sources":["displays"],
         "machines":[{"name":"here","enabled":true,"health":"ok"},{"name":"david","peer":"david","enabled":true,"health":"ok","link":"mesh-direct"},{"name":"off","peer":"off","enabled":false,"health":"ok"}],
         "recent":[{"id":"r1","startedAt":1000,"endedAt":2000,"reason":"idle"}]}
    """.trimIndent()

    @Test fun readsTheMachinesAndEachPeersStatus() = runBlocking {
        answers["GET /api/desktop"] = json(status)
        answers["GET /api/peers/david/desktop"] = json("""{"ok":true,"enabled":true,"platform":"darwin","locked":true,"unlock":true,"recent":[{"id":"r2","startedAt":3000}]}""")
        val store = store()
        withContext(scope.coroutineContext) { store.refresh() }
        until("the peer's status") { store.peers.containsKey("david") }
        assertEquals(listOf("here", "david", "off"), store.machines.map { it.name })
        assertEquals(DeskState.ready, store.state(store.machine("here")!!))
        assertEquals(DeskState.lockedAuto, store.state(store.machine("david")!!))
        assertEquals(DeskState.off, store.state(store.machine("off")!!))
        // A machine that is off is not asked.
        assertTrue(requests.none { it.path!!.startsWith("/api/peers/off") })
        assertEquals(listOf("david/r2", "here/r1"), store.recent.map { "${it.machine}/${it.record.id}" })
    }

    @Test fun asksForThePassphraseAndSendsIt() = runBlocking {
        answers["GET /api/desktop"] = json(status.replace("\"passphrase\":false", "\"passphrase\":true"))
        answers["POST /api/desktop/sessions"] = { MockResponse().setResponseCode(401).setBody("""{"ok":false,"error":"passphrase wrong"}""") }
        val store = store()
        withContext(scope.coroutineContext) { store.refresh() }
        until("the status") { store.status != null }
        on { store.connect("here") }
        // The machine wants a passphrase and none is known: the card, no request yet.
        val s = store.session!!
        assertEquals(DeskSession.Overlay.Pass(null), s.overlay)
        assertTrue(requests.none { it.method == "POST" })
        on {
            store.passDraft = "secret"
            store.submitPass()
        }
        until("the wrong passphrase") { s.needPass?.error != null }
        assertEquals("passphrase wrong", s.needPass?.error)
        val post = requests.first { it.method == "POST" }
        assertEquals("secret", post.getHeader("x-desktop-passphrase"))
        assertEquals("auto", org.json.JSONObject(post.body.readUtf8()).getString("quality"))
        assertTrue(!s.live)
    }

    @Test fun opensASessionAcknowledgesFramesAndLeavesCleanly() = runBlocking {
        answers["GET /api/desktop"] = json(status)
        answers["POST /api/desktop/sessions"] = json("""{"ok":true,"id":"s1","ticket":"t1","expiresIn":30,"modes":["video","pictures"],"quality":"auto"}""")
        answers["DELETE /api/desktop/sessions/s1"] = json("""{"ok":true}""")
        answers["GET /api/desktop/ws"] = {
            MockResponse().withWebSocketUpgrade(object : WebSocketListener() {
                override fun onOpen(webSocket: WebSocket, response: Response) {
                    webSocket.send("""{"type":"ready","mode":"pictures","modes":["video","pictures"],"width":640,"height":400,"input":true,"quality":"auto","path":"local","display":1}""")
                    webSocket.send(DeskFrame.encode(DeskFrame.PICTURE, true, 1, 0.0, byteArrayOf(-1, -40, -1)).toByteString())
                    webSocket.send(DeskFrame.encode(DeskFrame.PICTURE, false, 2, 0.0, byteArrayOf(-1, -40, -1)).toByteString())
                }

                override fun onMessage(webSocket: WebSocket, text: String) {
                    sent.add(text)
                }

                override fun onMessage(webSocket: WebSocket, bytes: ByteString) {}

                override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                    webSocket.close(1000, null)
                }
            })
        }
        val store = store()
        withContext(scope.coroutineContext) { store.refresh() }
        until("the status") { store.status != null }
        on { store.setPrefs("here", store.prefs("here").copy(display = 1)) }
        on { store.connect("here") }
        val s = store.session!!
        until("the host's ready") { s.info?.state == DeskInfo.State.open && s.info?.width == 640 }
        val upgrade = requests.first { it.path!!.startsWith("/api/desktop/ws") }
        assertEquals("/api/desktop/ws?ticket=t1", upgrade.path)
        val post = requests.first { it.method == "POST" }
        assertEquals(1, org.json.JSONObject(post.body.readUtf8()).getInt("display"))
        // No decoder on show: each frame is acknowledged as it comes, which keeps the host sending.
        until("the acks") { sent.count { it.contains("\"ack\"") } >= 2 }
        assertEquals(listOf(1L, 2L), sent.filter { it.contains("\"ack\"") }.map { org.json.JSONObject(it).getLong("num") })
        assertTrue(store.inputOn)
        on { store.pointer(0.25, 0.5, 1) }
        on { store.type("Hi你") }
        until("the input") { sent.any { it.contains("\"text\"") } }
        assertTrue(sent.any { it.contains("\"pointer\"") && it.contains("\"buttons\":1") })
        // "H" is Shift and KeyH, "i" is KeyI; "你" has no key and goes as text.
        val keys = sent.filter { it.contains("\"key\"") }.map { org.json.JSONObject(it) }.filter { it.getBoolean("down") }.map { it.getString("code") }
        assertEquals(listOf("ShiftLeft", "KeyH", "KeyI"), keys)
        assertEquals("你", org.json.JSONObject(sent.first { it.contains("\"text\"") }).getString("text"))
        // View only: nothing more goes.
        on { store.setViewOnly(true) }
        val before = sent.size
        on { store.pointer(0.1, 0.1, 0) }
        assertEquals(before, sent.size)
        on { store.leave() }
        assertNull(store.session)
        until("bye and DELETE") { sent.any { it.contains("\"bye\"") } && requests.any { it.method == "DELETE" } }
        assertEquals("/api/desktop/sessions/s1", requests.first { it.method == "DELETE" }.path)
    }

    @Test fun aRefusedTicketClosesWithTheHostsWords() = runBlocking {
        answers["GET /api/desktop"] = json(status)
        answers["POST /api/peers/david/desktop/sessions"] = { MockResponse().setResponseCode(429).setBody("""{"ok":false,"error":"too many tries"}""") }
        val store = store()
        withContext(scope.coroutineContext) { store.refresh() }
        until("the status") { store.status != null }
        on { store.connect("david") }
        val s = store.session!!
        until("the closed card") { s.info?.state == DeskInfo.State.closed }
        assertNotNull(s.overlay as? DeskSession.Overlay.Closed)
        assertTrue(s.info?.note.orEmpty().contains("too many tries"))
        assertTrue(!s.live)
    }

    @Test fun aDroppedSessionIsTriedOnAndItsPlaceGivenBack() = runBlocking {
        answers["GET /api/desktop"] = json(status)
        val host = CopyOnWriteArrayList<WebSocket>()
        val pinged = java.util.concurrent.atomic.AtomicInteger(0)
        var ids = 0
        // What the ticket's route says before it gives one again.
        val refusals = java.util.concurrent.ConcurrentLinkedQueue<MockResponse>()
        answers["POST /api/desktop/sessions"] = {
            refusals.poll() ?: MockResponse().setBody("""{"ok":true,"id":"s${++ids}","ticket":"t"}""")
        }
        answers["GET /api/desktop/ws"] = {
            MockResponse().withWebSocketUpgrade(object : WebSocketListener() {
                override fun onOpen(webSocket: WebSocket, response: Response) {
                    host.add(webSocket)
                    webSocket.send("""{"type":"ready","mode":"pictures","modes":["pictures"],"width":640,"height":400,"input":true,"quality":"auto","path":"local","display":1}""")
                    webSocket.send(DeskFrame.encode(DeskFrame.PICTURE, true, 1, 0.0, byteArrayOf(-1, -40, -1)).toByteString())
                }

                override fun onMessage(webSocket: WebSocket, text: String) {
                    if (text.contains("\"ping\"")) pinged.incrementAndGet()
                }
            })
        }
        val asked = CopyOnWriteArrayList<Long>()
        val gate = kotlinx.coroutines.channels.Channel<Unit>()
        val store = DesktopStore(SpaceApi(server.url("/").toUri(), CookieSource.none), scope, sleep = {
            asked.add(it / 1000)
            gate.receive()
        })
        store.sink = object : DeskSink {
            override fun frame(frame: DeskFrame, host: DeskSinkHost) {
                host.ack(frame.num, frame.data.size)
                host.drawn(640, 400)
            }
            override fun restart() {}
        }
        withContext(scope.coroutineContext) { store.refresh() }
        on { store.connect("here") }
        val s = store.session!!
        until("the first picture") { s.info?.drawn == true }
        repeat(3) { refusals.add(MockResponse().setResponseCode(502)) }
        refusals.add(MockResponse().setResponseCode(429).setBody("""{"ok":false,"error":"2 desktop sessions already open; close one first"}"""))
        repeat(2) { refusals.add(MockResponse().setResponseCode(502)) }
        host[0].close(1001, null)
        for (n in 1..7) {
            until("wait $n") { asked.size == n }
            assertTrue(s.reconnecting && s.info?.state == DeskInfo.State.connecting)
            gate.send(Unit)
        }
        // It goes on past the relock grace; the full house gave the dropped session's place back.
        until("the second session") { host.size == 2 && s.info?.drawn == true && !s.reconnecting }
        assertEquals(listOf(1L, 2L, 4L, 8L, 15L, 15L, 15L), asked.toList())
        until("the first one's end") { requests.any { it.method == "DELETE" } }
        assertEquals(listOf("/api/desktop/sessions/s1"), requests.filter { it.method == "DELETE" }.map { it.path })
        // Open while the network changes: the host is asked whether it is there.
        on { store.wake() }
        until("the ping") { pinged.get() == 1 }
        // Dropped again, and the network came back: no waiting.
        host[1].close(1001, null)
        until("the wait") { asked.size == 8 }
        on { store.wake() }
        until("the third session") { host.size == 3 && s.info?.drawn == true && !s.reconnecting }
        until("the second one's end") { requests.any { it.method == "DELETE" && it.path == "/api/desktop/sessions/s2" } }
        // A refusal is an answer: it is said, not asked again.
        refusals.add(MockResponse().setResponseCode(404).setBody("""{"ok":false,"error":"desktop is not enabled"}"""))
        host[2].close(1001, null)
        until("the wait") { asked.size == 9 }
        gate.send(Unit)
        until("the closed card") { s.info?.state == DeskInfo.State.closed }
        assertEquals("desktop is not enabled", s.info?.note)
        assertTrue(!s.reconnecting && asked.size == 9)
    }

    @Test fun aComposedWordPasteAndLockGoToTheHost() = runBlocking {
        answers["GET /api/desktop"] = json(status)
        answers["POST /api/desktop/sessions"] = json("""{"ok":true,"id":"s2","ticket":"t2","expiresIn":30,"modes":["pictures"],"quality":"auto"}""")
        answers["DELETE /api/desktop/sessions/s2"] = json("""{"ok":true}""")
        answers["GET /api/desktop/ws"] = {
            MockResponse().withWebSocketUpgrade(object : WebSocketListener() {
                override fun onOpen(webSocket: WebSocket, response: Response) {
                    webSocket.send("""{"type":"ready","mode":"pictures","modes":["pictures"],"width":640,"height":400,"input":true,"quality":"auto","path":"local","display":1}""")
                }

                override fun onMessage(webSocket: WebSocket, text: String) {
                    sent.add(text)
                    // The host locks its screen and ends the session, as src/space/desktop does.
                    if (text.contains("\"lock\"")) {
                        webSocket.send("""{"type":"closed","reason":"locked by the viewer"}""")
                        webSocket.close(1000, "locked by the viewer")
                    }
                }

                override fun onMessage(webSocket: WebSocket, bytes: ByteString) {}
            })
        }
        val store = store()
        withContext(scope.coroutineContext) { store.refresh() }
        until("the status") { store.status != null }
        on { store.connect("here") }
        val s = store.session!!
        until("the host's ready") { s.info?.state == DeskInfo.State.open && s.info?.input == true }
        // A composed word is one text message: no Latin keys, no Backspace.
        on { store.typeText("你好") }
        until("the word") { sent.any { it.contains("\"text\"") } }
        assertEquals(listOf("你好"), sent.filter { it.contains("\"text\"") }.map { org.json.JSONObject(it).getString("text") })
        assertTrue(sent.none { it.contains("\"key\"") })
        // Paste: the clipboard's text typed by the host, said in a note; an empty clipboard sends nothing.
        on { store.paste("hello world") }
        until("the paste") { sent.count { it.contains("\"text\"") } == 2 }
        assertEquals("hello world", org.json.JSONObject(sent.last { it.contains("\"text\"") }).getString("text"))
        assertEquals(DeskNote.Kind.pasted, s.toast?.kind)
        on { store.paste("") }
        assertEquals(DeskNote.Kind.pasteEmpty, s.toast?.kind)
        assertEquals(2, sent.count { it.contains("\"text\"") })
        // Lock and disconnect: the host locks and closes with its reason, and the page says why; no retry.
        on { store.lock() }
        until("the close") { s.info?.state == DeskInfo.State.closed }
        assertTrue(sent.any { it == """{"type":"lock"}""" })
        assertEquals(dev.aispace.android.core.DeskWhy.lockedByViewer, dev.aispace.android.core.DeskRules.reason(s.info?.note).why)
        delay(300)
        assertEquals(1, requests.count { it.path!!.startsWith("/api/desktop/ws") })
    }

    @Test fun heldKeysAreLetGoBeforeByeAndANewSessionClearsTheDecoder() = runBlocking {
        answers["GET /api/desktop"] = json(status)
        answers["POST /api/desktop/sessions"] = json("""{"ok":true,"id":"s3","ticket":"t3","expiresIn":30,"modes":["pictures"],"quality":"auto"}""")
        answers["DELETE /api/desktop/sessions/s3"] = json("""{"ok":true}""")
        answers["GET /api/desktop/ws"] = {
            MockResponse().withWebSocketUpgrade(object : WebSocketListener() {
                override fun onOpen(webSocket: WebSocket, response: Response) {
                    webSocket.send("""{"type":"ready","mode":"pictures","modes":["pictures"],"width":640,"height":400,"input":true,"quality":"auto","path":"local","display":1}""")
                }

                override fun onMessage(webSocket: WebSocket, text: String) {
                    sent.add(text)
                }

                override fun onMessage(webSocket: WebSocket, bytes: ByteString) {}

                override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                    webSocket.close(1000, null)
                }
            })
        }
        val clears = java.util.concurrent.atomic.AtomicInteger(0)
        val store = store()
        store.sink = object : DeskSink {
            override fun frame(frame: DeskFrame, host: DeskSinkHost) = host.ack(frame.num, frame.data.size)
            override fun restart() {}
            override fun clear() {
                clears.incrementAndGet()
            }
        }
        withContext(scope.coroutineContext) { store.refresh() }
        until("the status") { store.status != null }
        on { store.connect("here") }
        val s = store.session!!
        until("the host's ready") { s.info?.state == DeskInfo.State.open && s.info?.input == true }
        assertEquals(1, clears.get())
        // A hardware key held down, then input turned off: its key-up still reaches the host.
        on { store.strokes(listOf(dev.aispace.android.core.DeskKeys.Stroke("ControlLeft", "Control", true), dev.aispace.android.core.DeskKeys.Stroke("KeyA", "a", true))) }
        on { store.setViewOnly(true) }
        on { store.strokes(listOf(dev.aispace.android.core.DeskKeys.Stroke("KeyA", "a", false))) }
        // Down is not sent while view only.
        on { store.strokes(listOf(dev.aispace.android.core.DeskKeys.Stroke("KeyB", "b", true))) }
        // Leaving lets go of what is still held (Ctrl), then says bye.
        on { store.leave() }
        until("bye") { sent.any { it.contains("\"bye\"") } }
        val keys = sent.filter { it.contains("\"key\"") }.map { org.json.JSONObject(it) }.map { "${it.getString("code")}:${it.getBoolean("down")}" }
        assertEquals(listOf("ControlLeft:true", "KeyA:true", "KeyA:false", "ControlLeft:false"), keys)
        assertTrue(sent.indexOfLast { it.contains("\"key\"") } < sent.indexOfFirst { it.contains("\"bye\"") })
    }
}
