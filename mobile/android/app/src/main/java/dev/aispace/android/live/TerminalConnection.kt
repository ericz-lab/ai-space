package dev.aispace.android.live

import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import dev.aispace.android.R
import dev.aispace.android.core.Backoff
import dev.aispace.android.core.Silence
import dev.aispace.android.core.SpaceApi
import dev.aispace.android.core.SpaceApiError
import dev.aispace.android.core.TerminalControl
import dev.aispace.android.core.TerminalInput
import dev.aispace.android.core.TerminalKept
import dev.aispace.android.core.TerminalMachine
import dev.aispace.android.core.TerminalNotice
import dev.aispace.android.core.TerminalResume
import dev.aispace.android.core.TerminalRoute
import dev.aispace.android.core.TerminalTicket
import dev.aispace.android.terminal.RemoteTerminalSession
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import okio.ByteString.Companion.toByteString
import org.json.JSONObject
import java.net.URI
import java.util.UUID

/** The session's socket: OkHttp's in the app, a scripted one in the tests. */
interface TerminalSocket {
    fun send(text: String)
    fun send(bytes: ByteArray)

    /** How many bytes of what was sent have not gone out yet. */
    val waiting: Long

    /** Closes it once what was sent has gone out. */
    fun close()

    /** Lets go of it at once: nobody may be there to say goodbye to. */
    fun drop()
}

/** What a session needs of the outside; the tests script it. Everything is called, and calls back, on the main thread. */
interface TerminalTransport {
    suspend fun request(method: String, path: String, json: JSONObject, headers: Map<String, String>): SpaceApi.Answer
    suspend fun socket(url: URI, events: Events): TerminalSocket

    /** Milliseconds that go on while the phone sleeps. */
    fun now(): Long

    interface Events {
        fun text(text: String)
        fun bytes(bytes: ByteArray)

        /** The socket ended, said once: with the far end's [code] and [reason], or with neither when the connection just broke. */
        fun gone(code: Int?, reason: String, error: Throwable?)
    }
}

/** The Space over its [SpaceApi]; the socket's callbacks are posted to the main thread in the order they come. */
class SpaceTerminalTransport(private val api: SpaceApi) : TerminalTransport {
    private val main = Handler(Looper.getMainLooper())

    override suspend fun request(method: String, path: String, json: JSONObject, headers: Map<String, String>) =
        api.answer(method, path, json, headers, within = TerminalSession.ANSWER)

    override suspend fun socket(url: URI, events: TerminalTransport.Events): TerminalSocket {
        val socket = api.socket(url, Listener(events))
        return object : TerminalSocket {
            override fun send(text: String) { socket.send(text) }
            override fun send(bytes: ByteArray) { socket.send(bytes.toByteString()) }
            override val waiting: Long get() = socket.queueSize()
            override fun close() { socket.close(1000, null) }
            override fun drop() = socket.cancel()
        }
    }

    override fun now(): Long = SystemClock.elapsedRealtime()

    private inner class Listener(private val events: TerminalTransport.Events) : WebSocketListener() {
        private var over = false

        override fun onMessage(webSocket: WebSocket, text: String) {
            main.post { events.text(text) }
        }

        override fun onMessage(webSocket: WebSocket, bytes: ByteString) {
            val data = bytes.toByteArray()
            main.post { events.bytes(data) }
        }

        override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
            // Answer the Space's close so the socket finishes.
            webSocket.close(1000, null)
            gone(code, reason, null)
        }

        override fun onClosed(webSocket: WebSocket, code: Int, reason: String) = gone(code, reason, null)
        override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) = gone(null, "", t)

        private fun gone(code: Int?, reason: String, error: Throwable?) {
            main.post {
                if (!over) events.gone(code, reason, error)
                over = true
            }
        }
    }
}

/**
 * One shell on one machine, over the Space's terminal routes (docs/terminal.md): a request for a
 * one-time ticket, then a socket. Binary frames are bytes each way; text frames are the Space's
 * control messages and this side's.
 *
 * A phone loses its connection all the time. A Space that keeps the shell for its client meanwhile gives a
 * key for it ([TerminalKept]): the session notices a dead connection, says so ([State.lost]) and takes the
 * same shell up again with what it missed. With an older Space, which gives none, a lost connection is the
 * session's end. The key is held here and, for a shell found again after the system ended the app, where
 * [onKept] puts it: a session made with a key in hand goes back for that shell instead of opening one.
 *
 * Main thread only.
 */
class TerminalSession(
    private val space: URI,
    val machine: TerminalMachine,
    private val transport: TerminalTransport,
    private val scope: CoroutineScope,
    kept: TerminalKept? = null,
) {
    enum class State { connecting, open, lost, closed }

    var state by mutableStateOf(State.connecting)
        private set

    /** While [State.lost]: what the person has to do before the shell can be had again. */
    var needs by mutableStateOf<String?>(null)
        private set

    /** Bytes from the shell, and the lines this side writes about the session. */
    var onOutput: (ByteArray) -> Unit = {}

    /**
     * The machine asked for its passphrase, or refused the one given. While [State.lost] the shell waits for
     * [wake]; otherwise the session is over.
     */
    var onPassphrase: (String) -> Unit = {}

    /** By machine and in memory only ([TerminalStore]): asked for at every request. */
    var passphrase: () -> String? = { null }
    var onClosed: () -> Unit = {}

    /** The shell was asked for (at the window's first size); a session starts once. */
    var started = false
        private set

    /** What takes the shell up again; null before there is one, with an older Space, and once it ended. */
    var kept: TerminalKept? = kept
        private set(value) {
            if (field === value) return
            field = value
            onKept()
        }
    var onKept: () -> Unit = {}

    private var socket: TerminalSocket? = null
    private var size: Pair<Int, Int> = 80 to 24

    /** How much of the shell's output is on this session's screen; null before its first frame. */
    private var offset: Long? = null
    private var acked = 0L
    private val waits = Backoff.live()
    private var silence = Silence(ASK, ANSWER, 0)

    /** What was still to go out at the last look. */
    private var waiting = 0L

    /** The app is out of sight: nothing is asked and nothing is tried until [wake]. */
    private var resting = false

    /** Raised by everything that makes an earlier request, socket or timer moot. */
    private var turn = 0
    private var work: Job? = null
    private var watch: Job? = null
    private var ackLater: Job? = null

    /** When the request on its way was sent; null while the next one is waited for. */
    private var askedAt: Long? = null

    /** Opens the shell at this window size. Once: a session that ended stays ended. */
    fun start(cols: Int, rows: Int) {
        if (started || state == State.closed) return
        started = true
        size = cols to rows
        if (kept != null) comeBack() else begin { open(it) }
    }

    /**
     * Keys pressed while the connection is lost go nowhere: a command that runs minutes after it was typed is
     * worse. False when this is more than a terminal takes: nothing of it was sent.
     */
    fun send(bytes: ByteArray): Boolean {
        val s = socket.takeIf { state == State.open }
        if (!TerminalInput.fits(bytes.size, s?.waiting ?: 0)) return false
        if (s != null) for (part in TerminalInput.parts(bytes)) s.send(part)
        return true
    }

    fun resize(cols: Int, rows: Int) {
        if (size == cols to rows) return
        size = cols to rows
        if (state == State.open) socket?.send(TerminalRoute.resize(cols, rows))
    }

    /** The app is looked at again, or the network changed: do not wait for a timer to find out. */
    fun wake() {
        val rested = resting
        resting = false
        when (state) {
            State.lost -> {
                // A try that just began is left alone; an older one may hang on a network that is gone.
                if (askedAt?.let { transport.now() - it < 1_000 } == true) return
                waits.reset()
                comeBack()
            }
            State.open -> {
                if (kept == null) return
                silence.suspect(transport.now())
                socket?.send(TerminalRoute.ping)
                if (rested) look(again = true, turn)
            }
            else -> {}
        }
    }

    /**
     * The app went out of sight. The open connection stays as long as it lasts, and is not asked about; a lost
     * one is made again on [wake], not by a phone in a pocket.
     */
    fun rest() {
        resting = true
        if (state == State.lost) quiet()
    }

    /** Ends the session; the shell goes with it. */
    fun close() {
        if (state == State.closed) return
        val k = kept
        val s = socket
        if (state == State.open && s != null) {
            socket = null
            // The word goes out before the close, or the Space would keep the shell for us.
            if (k != null) s.send(TerminalRoute.end)
            s.close()
        } else if (k != null) {
            end(k)
        }
        finish()
    }

    // Opening and coming back

    private fun begin(body: suspend (Int) -> Unit) {
        quiet()
        val mine = turn
        work = scope.launch { body(mine) }
    }

    private fun body(): JSONObject = JSONObject().put("cols", size.first).put("rows", size.second)
    private fun headers(): Map<String, String> = passphrase()?.let { mapOf(TerminalRoute.passphraseHeader to it) } ?: emptyMap()

    private suspend fun open(turn: Int) {
        val answer = try {
            transport.request("POST", TerminalRoute.sessions(machine), body().put("keep", true), headers())
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            if (turn == this.turn) fail(HubStore.message(e))
            return
        }
        // Closed meanwhile: a ticket nobody uses expires by itself.
        if (turn != this.turn) return
        when (val t = TerminalTicket.read(answer.status, answer.body)) {
            is TerminalTicket.Ticket -> {
                kept = t.kept
                connect(t.ticket, again = false, turn)
            }
            is TerminalTicket.Passphrase -> {
                fail(t.message)
                onPassphrase(t.message)
            }
            is TerminalTicket.SignIn -> fail(HubStore.message(SpaceApiError.AuthenticationRequired))
            is TerminalTicket.Refused -> fail(t.message)
        }
    }

    private fun comeBack() = begin { back(it) }

    /** A ticket for the shell that waits, then a socket; again and again until the Space says the shell is gone. */
    private suspend fun back(turn: Int) {
        val k = kept ?: return
        askedAt = transport.now()
        needs = null
        val asked = body().put("key", k.key)
        offset?.let { asked.put("offset", it) }
        val answer = try {
            val r = transport.request("POST", TerminalRoute.resume(machine, k.id), asked, headers())
            TerminalResume.read(r.status, r.body)
        } catch (e: CancellationException) {
            throw e
        } catch (e: SpaceApiError.AuthenticationRequired) {
            TerminalResume.SignIn
        } catch (e: Exception) {
            TerminalResume.Later
        }
        if (turn != this.turn) return
        when (answer) {
            is TerminalResume.Ticket -> connect(answer.ticket, again = true, turn)
            is TerminalResume.Later -> later()
            is TerminalResume.SignIn -> {
                later()
                needs = HubStore.message(SpaceApiError.AuthenticationRequired)
            }
            is TerminalResume.Passphrase -> {
                askedAt = null
                // Also for a shell of before the app was ended: it waits, there is no new one to open.
                state = State.lost
                needs = answer.message
                onPassphrase(answer.message)
            }
            is TerminalResume.Gone -> {
                kept = null
                over(TerminalNotice.dim(HubText.get(R.string.terminal_gone_meanwhile)))
            }
        }
    }

    /** [again]: the shell is known to run, so a socket that does not get there is tried again. */
    private suspend fun connect(ticket: String, again: Boolean, turn: Int) {
        val url = TerminalRoute.socket(machine, ticket, space) ?: return finish()
        silence = Silence(ASK, ANSWER, transport.now())
        val s = transport.socket(url, Frames(again, turn))
        if (turn != this.turn) return s.drop()
        socket = s
        waiting = 0
        look(again, turn)
    }

    private inner class Frames(private val again: Boolean, private val turn: Int) : TerminalTransport.Events {
        /** The first frame is the Space's `ready`; until it comes the socket may still be refused. */
        private var opened = false
        private val isCurrent get() = turn == this@TerminalSession.turn

        override fun text(text: String) {
            if (heard()) control(text)
        }

        override fun bytes(bytes: ByteArray) {
            if (heard()) output(bytes)
        }

        override fun gone(code: Int?, reason: String, error: Throwable?) {
            if (isCurrent) broke(code, reason, error, opened, again)
        }

        private fun heard(): Boolean {
            if (!isCurrent) return false
            silence.hear(transport.now())
            if (opened) return true
            opened = true
            askedAt = null
            if (offset == null) offset = 0
            waits.reset()
            state = State.open
            // The window may have changed while the ticket was on its way.
            socket?.send(TerminalRoute.resize(size.first, size.second))
            return true
        }
    }

    private fun output(bytes: ByteArray) {
        onOutput(bytes)
        if (kept == null) return
        val drawn = (offset ?: 0) + bytes.size
        offset = drawn
        if (drawn - acked >= ACK_BYTES) return ack()
        if (ackLater != null) return
        val turn = this.turn
        ackLater = scope.launch {
            delay(ACK_LATER)
            if (turn == this@TerminalSession.turn) ack()
        }
    }

    /** What has been drawn: a Space too far ahead of it waits, and what is not told would be sent again. */
    private fun ack() {
        ackLater?.cancel()
        ackLater = null
        val drawn = offset ?: return
        if (drawn <= acked) return
        acked = drawn
        socket?.send(TerminalRoute.ack(drawn))
    }

    private fun control(text: String) {
        when (val c = TerminalControl.read(text)) {
            is TerminalControl.Sync -> {
                offset = c.offset
                acked = c.offset
                c.screen?.let { write(it) }
            }
            is TerminalControl.Exit -> {
                val how = c.code?.let { HubText.get(R.string.terminal_exited_code, it) } ?: HubText.get(R.string.terminal_exited_signal)
                over(TerminalNotice.dim(how) + (c.detail?.let { TerminalNotice.red(it) } ?: ""))
            }
            is TerminalControl.Error -> write(TerminalNotice.red(c.message))
            is TerminalControl.Closed -> over(TerminalNotice.dim(why(c.reason)))
            is TerminalControl.Ready, null -> {}
        }
    }

    private fun why(reason: String): String = HubText.get(
        when (reason) {
            "idle" -> R.string.terminal_closed_idle
            "killed" -> R.string.terminal_closed_killed
            "shutdown" -> R.string.terminal_closed_shutdown
            "dropped" -> R.string.terminal_closed_dropped
            "replaced" -> R.string.terminal_closed_replaced
            else -> R.string.terminal_closed
        },
    )

    // The connection

    /**
     * One look a second at whether anybody is there, once the socket is made: at a socket that does not
     * open, and at the open one of a shell that can be had again. For any other a wrong guess would end the shell.
     */
    private fun look(again: Boolean, turn: Int) {
        watch?.cancel()
        watch = scope.launch {
            while (true) {
                delay(1_000)
                if (turn != this@TerminalSession.turn || (state == State.open && (kept == null || resting))) return@launch
                // A question stands behind a paste that is still going out: as long as it moves, somebody takes it.
                val left = socket?.waiting ?: 0
                if (left < waiting) silence.hear(transport.now())
                waiting = left
                when (silence.look(transport.now())) {
                    Silence.Verdict.Fine -> {}
                    Silence.Verdict.Ask -> if (state == State.open) socket?.send(TerminalRoute.ping)
                    Silence.Verdict.Dead ->
                        return@launch if (state == State.open || again) lose() else giveUp(HubText.get(R.string.terminal_no_answer))
                }
            }
        }
    }

    /** The socket is gone without the Space having said that the session is over; [code] is null when no close frame came. */
    private fun broke(code: Int?, reason: String, error: Throwable?, opened: Boolean, again: Boolean) {
        if (kept != null && (opened || again)) return lose()
        if (code == null) {
            val lost = HubText.get(R.string.terminal_connection_lost)
            return if (opened) over(TerminalNotice.dim(lost)) else giveUp(error?.let { HubStore.message(it) } ?: lost)
        }
        over(if (code != 1000 && reason.isNotEmpty() && reason !in TerminalNotice.knownReasons) TerminalNotice.dim(reason) else "")
    }

    /** The connection is dead: let the socket go and go back for the shell. */
    private fun lose() {
        quiet()
        later()
    }

    private fun later() {
        state = State.lost
        if (resting) return quiet()
        val wait = waits.next()
        begin { turn ->
            delay(wait)
            if (turn == this.turn) back(turn)
        }
    }

    /** Should the shell run all the same, it is not to wait for anybody. One request; the Space's own limit is the rest. */
    private fun end(kept: TerminalKept) {
        val headers = headers()
        scope.launch {
            try {
                transport.request("DELETE", TerminalRoute.session(machine, kept.id), JSONObject(), headers)
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
            }
        }
    }

    // Ends

    /** The shell never came. */
    private fun giveUp(message: String) {
        kept?.let { end(it) }
        fail(message)
    }

    private fun fail(message: String) = over(TerminalNotice.red(message))

    private fun over(text: String) {
        if (text.isNotEmpty()) write(text)
        finish()
    }

    private fun finish() {
        if (state == State.closed) return
        quiet()
        kept = null
        needs = null
        state = State.closed
        onClosed()
    }

    /** No request, socket or timer of an earlier turn says anything more. */
    private fun quiet() {
        turn += 1
        askedAt = null
        work?.cancel()
        watch?.cancel()
        ackLater?.cancel()
        ackLater = null
        socket?.drop()
        socket = null
    }

    private fun write(text: String) {
        onOutput(text.toByteArray(Charsets.UTF_8))
    }

    companion object {
        /** How long a request, or a socket that was opened, may stay without an answer, in milliseconds. */
        const val ANSWER = 10_000L
        private const val ASK = 5_000L
        private const val ACK_BYTES = 64 * 1024
        private const val ACK_LATER = 200L
    }
}

/**
 * One session's terminal on screen: the emulator with its scrollback, kept while the session's
 * tab exists, and the wiring between it and the session's socket. Shown with `TerminalSurface`.
 */
class TerminalTab(
    val title: String,
    val session: TerminalSession,
    /** Where an address tapped on the screen goes (the system browser). */
    val openLink: (URI) -> Unit,
) {
    val id: UUID = UUID.randomUUID()

    /** A paste was more than the terminal takes: said over it until it is closed. */
    var pasteTooLong by mutableStateOf(false)

    /**
     * The shell opens at the size the view really has: the emulator reports it after its first
     * layout, and every later change goes to the Space as a resize.
     */
    val screen = RemoteTerminalSession(
        onInput = { bytes -> if (!session.send(bytes)) pasteTooLong = true },
        onResize = { cols, rows ->
            if (!session.started) session.start(cols, rows) else session.resize(cols, rows)
        },
    )

    init {
        session.onOutput = { bytes -> screen.feed(bytes) }
        screen.onLink = openLink
    }

    fun focus() = screen.focus()

    /** Types a line into the shell, as the keyboard would. */
    fun type(line: String) {
        session.send((line + "\r").toByteArray(Charsets.UTF_8))
    }
}
