package dev.aispace.android.live

import dev.aispace.android.core.SpaceApi
import dev.aispace.android.core.TerminalKept
import dev.aispace.android.core.TerminalMachine
import dev.aispace.android.core.TerminalRoute
import dev.aispace.android.live.TerminalSession.State
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.IOException
import java.net.URI

/** A shell over a Space, a clock and a network the test moves by hand; the iPhone client's cases and this client's own. */
@OptIn(ExperimentalCoroutinesApi::class)
class TerminalSessionTests {
    private class Asked(val method: String, val path: String, val body: JSONObject, val headers: Map<String, String>)

    private class Socket(val events: TerminalTransport.Events) : TerminalSocket {
        val texts = mutableListOf<String>()
        val keys = mutableListOf<String>()
        var left = 0L
        override val waiting: Long get() = left
        var closed = false
        var dropped = false
        override fun send(text: String) { texts += text }
        override fun send(bytes: ByteArray) { keys += String(bytes) }
        override fun close() { closed = true }
        override fun drop() { dropped = true }

        fun says(text: String) = events.text(text)
        fun shell(text: String) = events.bytes(text.toByteArray())
        fun breaks() = events.gone(null, "", IOException("reset"))
        val pings get() = texts.count { it == TerminalRoute.ping }
    }

    private inner class World(private val scope: TestScope) : TerminalTransport {
        val answers = mutableListOf<Pair<Int, String>>()
        var offline = false
        val asked = mutableListOf<Asked>()
        val sockets = mutableListOf<Socket>()
        var screen = ""
        var napped = 0L

        override suspend fun request(method: String, path: String, json: JSONObject, headers: Map<String, String>): SpaceApi.Answer {
            asked += Asked(method, path, json, headers)
            if (offline) throw IOException("no network")
            val (status, body) = answers.removeFirstOrNull() ?: (200 to """{"ok":true,"id":"s1","ticket":"t"}""")
            return SpaceApi.Answer(status, body)
        }

        override suspend fun socket(url: URI, events: TerminalTransport.Events) = Socket(events).also { sockets += it }
        override fun now() = scope.testScheduler.currentTime + napped

        val session = session(null)

        /** A session of this world; with [kept], for a shell an earlier launch of the app opened. */
        fun session(kept: TerminalKept?) = TerminalSession(URI("https://space.example"), TerminalMachine("seoul"), this, scope.backgroundScope, kept).also { s ->
            s.onOutput = { screen += String(it) }
        }

        /** A shell that runs, on a Space that keeps it, or on an older one. */
        fun running(opened: String = keeps): Socket {
            answers += 200 to opened
            session.start(80, 24)
            scope.runCurrent()
            sockets[0].says("""{"type":"ready","id":"s1"}""")
            assertEquals(State.open, session.state)
            return sockets[0]
        }

        fun pass(ms: Long) {
            scope.advanceTimeBy(ms)
            scope.runCurrent()
        }
    }

    private val keeps = """{"ok":true,"id":"s1","ticket":"t1","resume":"the-key","keepMs":1800000}"""
    private val resumed = """{"type":"ready","id":"s1","resumed":true}"""

    @Test fun aBrokenConnectionGoesBackForTheSameShell() = runTest {
        val w = World(this)
        val first = w.running()
        assertTrue(w.asked[0].body.getBoolean("keep"))
        first.shell("12345")
        w.pass(250)
        // What was drawn is said, so the Space does not get ahead of a slow link.
        assertEquals("""{"type":"ack","offset":5}""", first.texts.last())
        w.session.send("ls".toByteArray())
        first.breaks()
        assertEquals(State.lost, w.session.state)
        assertEquals("12345", w.screen)
        // Typed into nothing: not sent now, and not later.
        w.session.send("rm".toByteArray())
        w.pass(500)
        assertEquals("POST /api/terminal/sessions/s1/resume", w.asked[1].let { "${it.method} ${it.path}" })
        assertEquals("the-key", w.asked[1].body.getString("key"))
        assertEquals(5, w.asked[1].body.getInt("offset"))
        val second = w.sockets[1]
        second.says(resumed)
        second.says("""{"type":"sync","offset":5}""")
        second.shell("678")
        assertEquals(State.open, w.session.state)
        assertEquals("12345678", w.screen)
        assertEquals(listOf("ls"), first.keys)
        assertTrue(second.keys.isEmpty())
        // What the old connection still has to say is not this shell's any more.
        first.shell("again")
        first.breaks()
        assertEquals("12345678", w.screen)
        assertEquals(State.open, w.session.state)
        // Counted on from where it was.
        second.breaks()
        w.pass(500)
        assertEquals(8, w.asked[2].body.getInt("offset"))
        // More was missed than the Space keeps: the screen starts anew, which is not output.
        val third = w.sockets[2]
        third.says(resumed)
        third.says("""{"type":"sync","offset":900,"screen":"<reset>"}""")
        third.shell("z")
        w.pass(250)
        assertTrue(w.screen.endsWith("<reset>z"))
        assertEquals("""{"type":"ack","offset":901}""", third.texts.last())
    }

    @Test fun aFloodOfOutputIsAcknowledgedAsItIsDrawn() = runTest {
        val w = World(this)
        val s = w.running()
        repeat(3) { s.events.bytes(ByteArray(40_000) { 'x'.code.toByte() }) }
        assertEquals("""{"type":"ack","offset":80000}""", s.texts.last())
        w.pass(250)
        assertEquals("""{"type":"ack","offset":120000}""", s.texts.last())
    }

    @Test fun aDeadConnectionIsNoticedWithinTenSeconds() = runTest {
        val w = World(this)
        val first = w.running()
        // A shell at its prompt says nothing; the Space answers the question whether it is there.
        w.pass(6_000)
        assertEquals(1, first.pings)
        first.says("""{"type":"pong"}""")
        w.pass(5_000)
        assertEquals(State.open, w.session.state)
        // Now nobody answers, and no error comes either.
        first.says("""{"type":"pong"}""")
        w.pass(10_200)
        assertEquals(State.lost, w.session.state)
        assertTrue(first.dropped)
    }

    @Test fun itTriesOnUntilTheSpaceAnswersAndAtOnceWhenWoken() = runTest {
        val w = World(this)
        w.running()
        w.offline = true
        w.sockets[0].breaks()
        w.pass(60_000)
        val tries = w.asked.size - 1
        assertTrue("$tries tries", tries in 6..9)
        assertEquals(State.lost, w.session.state)
        w.offline = false
        // The hub is there before its peer is.
        w.answers += 502 to """{"ok":false,"error":"peer unreachable"}"""
        w.session.wake()
        w.pass(0)
        assertEquals(tries + 2, w.asked.size)
        assertEquals(State.lost, w.session.state)
        w.pass(500)
        assertEquals(2, w.sockets.size)
        // A socket that never opens is given up too.
        w.pass(12_000)
        assertTrue(w.sockets[1].dropped)
        assertEquals(3, w.sockets.size)
        w.sockets[2].says(resumed)
        assertEquals(State.open, w.session.state)
    }

    @Test fun outOfSightNothingIsAskedOrTried() = runTest {
        val w = World(this)
        val first = w.running()
        w.session.rest()
        w.pass(120_000)
        assertEquals(0, first.pings)
        assertEquals(State.open, w.session.state)
        // Back in front it asks before it believes; an answer in time keeps the connection, and the looks go on.
        w.session.wake()
        assertEquals(1, first.pings)
        first.says("""{"type":"pong"}""")
        w.pass(6_000)
        assertEquals(2, first.pings)
        first.says("""{"type":"pong"}""")
        // The connection breaks in the background: said, and gone back for only when somebody looks.
        w.session.rest()
        first.breaks()
        w.pass(600_000)
        assertEquals(State.lost, w.session.state)
        assertEquals(1, w.asked.size)
        w.session.wake()
        w.pass(0)
        assertEquals(2, w.asked.size)
        // Away again while the socket is made: that one is let go, and the next look makes another.
        w.session.rest()
        assertTrue(w.sockets[1].dropped)
        w.pass(60_000)
        assertEquals(2, w.asked.size)
        w.session.wake()
        w.pass(0)
        w.sockets[2].says(resumed)
        assertEquals(State.open, w.session.state)
    }

    @Test fun afterASleepSilenceIsNoProof() = runTest {
        val w = World(this)
        val first = w.running()
        w.napped = 300_000
        w.pass(1_000)
        assertEquals(State.open, w.session.state)
        assertEquals(1, first.pings)
        w.pass(4_000)
        assertEquals(2, w.sockets.size)
    }

    @Test fun aShellThatEndedMeanwhileIsOver() = runTest {
        for (gone in listOf(404 to """{"ok":false,"error":"no such session"}""", 403 to """{"ok":false,"error":"not this session's key"}""")) {
            val w = World(this)
            val first = w.running()
            w.answers += gone
            first.breaks()
            w.pass(60_000)
            assertEquals(State.closed, w.session.state)
            // Asked once, and there is nothing left to end.
            assertEquals(2, w.asked.size)
            w.session.close()
            w.session.wake()
            w.pass(1_000)
            assertEquals(2, w.asked.size)
        }
    }

    @Test fun aShellTheSpaceEndedIsNotGoneBackFor() = runTest {
        // It ended; it was taken up somewhere else, and two must not pull it from each other.
        for (last in listOf("""{"type":"exit","code":0}""", """{"type":"closed","reason":"replaced"}""")) {
            val w = World(this)
            val s = w.running()
            s.shell("done")
            s.says(last)
            s.events.gone(1000, "exit", null)
            w.pass(30_000)
            assertEquals(State.closed, w.session.state)
            assertEquals(1, w.asked.size)
        }
        // Its last words came after it was gone back for: a build that finished in the tunnel.
        val w = World(this)
        w.running().breaks()
        w.pass(500)
        w.sockets[1].says(resumed)
        w.sockets[1].says("""{"type":"sync","offset":0}""")
        w.sockets[1].shell("built")
        w.sockets[1].says("""{"type":"exit","code":0}""")
        assertTrue(w.screen.startsWith("built"))
        assertEquals(State.closed, w.session.state)
    }

    @Test fun anOlderSpacesShellEndsWithItsConnection() = runTest {
        val w = World(this)
        val s = w.running("""{"ok":true,"id":"s1","ticket":"t1"}""")
        s.shell("$ ")
        w.pass(120_000)
        // It is not asked, and told nothing it does not know: a wrong guess would end the shell.
        w.session.wake()
        assertEquals(State.open, w.session.state)
        assertEquals(listOf(TerminalRoute.resize(80, 24)), s.texts)
        s.breaks()
        w.pass(30_000)
        assertEquals(State.closed, w.session.state)
        assertEquals(1, w.asked.size)
        // Ended by hand it is left, as before.
        val v = World(this)
        val t = v.running("""{"ok":true,"id":"s1","ticket":"t1"}""")
        v.session.close()
        v.pass(1_000)
        assertTrue(t.closed && t.texts.none { it == TerminalRoute.end })
        assertEquals(1, v.asked.size)
    }

    @Test fun aShellThatNeverCameIsNotWaitedFor() = runTest {
        val w = World(this)
        w.answers += 200 to keeps
        w.session.start(80, 24)
        w.pass(11_000)
        assertEquals(State.closed, w.session.state)
        assertTrue(w.sockets[0].dropped)
        assertEquals("DELETE /api/terminal/sessions/s1", w.asked.last().let { "${it.method} ${it.path}" })
        // Closed while its ticket was on its way: no socket is made.
        val v = World(this)
        v.answers += 200 to keeps
        v.session.start(80, 24)
        v.session.close()
        v.pass(1_000)
        assertTrue(v.sockets.isEmpty())
    }

    @Test fun thePassphraseIsAskedForAgainWithTheShellWaiting() = runTest {
        val w = World(this)
        var passphrase: String? = "old"
        val said = mutableListOf<String>()
        w.session.passphrase = { passphrase }
        w.session.onPassphrase = { said += it; passphrase = null }
        w.running().breaks()
        w.answers += 401 to """{"ok":false,"error":"passphrase wrong"}"""
        w.pass(60_000)
        assertEquals(listOf("passphrase wrong"), said)
        assertEquals(State.lost, w.session.state)
        assertEquals("passphrase wrong", w.session.needs)
        assertEquals(2, w.asked.size)
        passphrase = "open"
        w.session.wake()
        w.pass(0)
        assertEquals(mapOf(TerminalRoute.passphraseHeader to "open"), w.asked[2].headers)
        assertNull(w.session.needs)
        w.sockets[1].says(resumed)
        assertEquals(State.open, w.session.state)
    }

    @Test fun endingItEndsTheShellWhereverTheConnectionIs() = runTest {
        val w = World(this)
        val first = w.running()
        w.session.close()
        w.pass(1_000)
        // The word, then the close; not a connection let go, which the Space would keep the shell for.
        assertEquals(TerminalRoute.end, first.texts.last())
        assertTrue(first.closed)
        assertFalse(first.dropped)
        assertEquals(State.closed, w.session.state)
        assertEquals(1, w.asked.size)
        val v = World(this)
        v.running().breaks()
        v.session.close()
        v.pass(30_000)
        assertEquals(listOf("DELETE /api/terminal/sessions/s1"), v.asked.drop(1).map { "${it.method} ${it.path}" })
        assertEquals(State.closed, v.session.state)
    }

    @Test fun aLongPasteGoesOutInPartsAndATooLongOneNotAtAll() = runTest {
        val w = World(this)
        val s = w.running()
        val paste = "行".repeat(400_000)
        assertTrue(w.session.send(paste.toByteArray()))
        assertTrue(s.keys.size > 1 && s.keys.all { it.toByteArray().size <= 64 * 1024 })
        assertEquals(paste, s.keys.joinToString(""))
        val sent = s.keys.size
        assertFalse(w.session.send(ByteArray(8 * 1024 * 1024 + 1)))
        // Two that fit one by one, but the first is still going out.
        s.left = 5L * 1024 * 1024
        assertFalse(w.session.send(ByteArray(4 * 1024 * 1024)))
        assertEquals(sent, s.keys.size)
        assertEquals(State.open, w.session.state)
    }

    @Test fun aPasteThatStillGoesOutIsNoDeadConnection() = runTest {
        val w = World(this)
        val s = w.running()
        s.left = 1_000_000
        repeat(40) {
            s.left -= 20_000
            w.pass(1_000)
        }
        assertEquals(State.open, w.session.state)
        // It stands still: nobody takes it.
        w.pass(12_000)
        assertEquals(State.lost, w.session.state)
    }

    @Test fun aShellOfAnEarlierLaunchIsTakenUpAgain() = runTest {
        val w = World(this)
        val s = w.session(TerminalKept("s1", "the-key"))
        var kept: TerminalKept? = s.kept
        s.onKept = { kept = s.kept }
        s.start(90, 30)
        w.pass(0)
        assertEquals("POST /api/terminal/sessions/s1/resume", w.asked[0].let { "${it.method} ${it.path}" })
        // Nothing of it is on this screen yet: everything the Space still has is asked for.
        assertFalse(w.asked[0].body.has("offset"))
        assertEquals("the-key", w.asked[0].body.getString("key"))
        w.sockets[0].says(resumed)
        w.sockets[0].says("""{"type":"sync","offset":700,"screen":"<reset>"}""")
        w.sockets[0].shell("$ ")
        assertEquals(State.open, s.state)
        assertEquals("<reset>$ ", w.screen)
        assertEquals("s1", kept?.id)
        // The shell ends: nothing is left to remember.
        w.sockets[0].says("""{"type":"exit","code":0}""")
        assertEquals(State.closed, s.state)
        assertNull(kept)
    }

    @Test fun aNewLaunchAsksForThePassphraseWithTheShellWaiting() = runTest {
        val w = World(this)
        w.answers += 401 to """{"ok":false,"error":"passphrase required"}"""
        val s = w.session(TerminalKept("s1", "the-key"))
        var passphrase: String? = null
        val said = mutableListOf<String>()
        s.passphrase = { passphrase }
        s.onPassphrase = { said += it + " " + s.state }
        s.start(80, 24)
        w.pass(60_000)
        assertEquals(listOf("passphrase required lost"), said)
        assertEquals(1, w.asked.size)
        passphrase = "open"
        s.wake()
        w.pass(0)
        assertEquals("open", w.asked[1].headers["x-terminal-passphrase"])
        w.sockets[0].says(resumed)
        assertEquals(State.open, s.state)
    }

    @Test fun aShellThatEndedMeanwhileIsForgotten() = runTest {
        val w = World(this)
        w.answers += 404 to """{"ok":false,"error":"no such session"}"""
        val s = w.session(TerminalKept("s1", "the-key"))
        s.start(80, 24)
        w.pass(0)
        assertEquals(State.closed, s.state)
        assertNull(s.kept)
        assertEquals(1, w.asked.size)
    }
}
