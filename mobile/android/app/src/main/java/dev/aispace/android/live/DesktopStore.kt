package dev.aispace.android.live

import android.os.SystemClock
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import dev.aispace.android.core.Backoff
import dev.aispace.android.core.DeskChunks
import dev.aispace.android.core.DeskDirectOffer
import dev.aispace.android.core.DeskFrame
import dev.aispace.android.core.DeskFrameOrder
import dev.aispace.android.core.DeskHostMessage
import dev.aispace.android.core.DeskInfo
import dev.aispace.android.core.DeskInputRoute
import dev.aispace.android.core.DeskKeys
import dev.aispace.android.core.DeskMachine
import dev.aispace.android.core.DeskPrefs
import dev.aispace.android.core.DeskRules
import dev.aispace.android.core.DeskSend
import dev.aispace.android.core.DeskState
import dev.aispace.android.core.DeskStatus
import dev.aispace.android.core.DeskTicket
import dev.aispace.android.core.DesktopRoute
import dev.aispace.android.core.Silence
import dev.aispace.android.core.SourceRef
import dev.aispace.android.core.SpaceApi
import dev.aispace.android.core.SpaceApiError
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import org.json.JSONObject
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong

/**
 * Where the frames of a session go: the page's decoder (live/DesktopDecoder.kt). Called on the
 * socket's thread, in the order frames come; it acknowledges each frame once it is drawn or dropped,
 * which is what paces the host (docs/desktop.md#pacing).
 */
interface DeskSink {
    fun frame(frame: DeskFrame, host: DeskSinkHost)

    /** The source or the mode changed: drop what is in flight and set the decoder up afresh at the next keyframe. */
    fun restart()

    /**
     * A new session takes over: a frame of an earlier one still queued is dropped, never drawn on
     * the new one, and the decoder starts again at the new session's keyframe.
     */
    fun clear() {}
}

/** What a sink tells the session: a frame is done with, the decoder needs a keyframe, a picture was drawn. */
interface DeskSinkHost {
    fun ack(num: Long, bytes: Int)
    fun keyframe()
    fun drawn(width: Int, height: Int)
}

/** The choices remembered per machine, as one text kept on the phone per Space. */
interface DeskPrefsText {
    fun read(): String?
    fun write(text: String)

    companion object {
        fun memory(): DeskPrefsText = object : DeskPrefsText {
            private var text: String? = null
            override fun read() = text
            override fun write(text: String) {
                this.text = text
            }
        }
    }
}

/**
 * One machine's session on screen: what the host said (folded into [DeskInfo]), the cards over the
 * picture, and passing notes. Compose state, changed on the main thread.
 */
class DeskSession(val machine: String) {
    var info by mutableStateOf<DeskInfo?>(DeskInfo())
        internal set

    /** The picture is kept on screen while the session is opened again (a drop, a quality change). */
    var reconnecting by mutableStateOf(false)
        internal set

    /** Connecting has taken long enough to say that someone at the machine may have to allow it. */
    var slowConnect by mutableStateOf(false)
        internal set

    /** The machine asks for its passphrase; [PassAsk.error] what it said of the last one. */
    var needPass by mutableStateOf<PassAsk?>(null)
        internal set

    /** A passing note over the picture, until it times out. */
    var toast by mutableStateOf<DeskNote?>(null)
        internal set

    data class PassAsk(val error: String? = null)

    /** The card in the middle of the stage, one at a time, as the panel's viewer shows them. */
    sealed class Overlay {
        data class Connecting(val waiting: Boolean, val slow: Boolean) : Overlay()
        data class Closed(val reason: String?) : Overlay()
        data class Pass(val error: String?) : Overlay()
    }

    val overlay: Overlay?
        get() {
            needPass?.let { return Overlay.Pass(it.error) }
            val i = info
            return when {
                i?.state == DeskInfo.State.closed -> Overlay.Closed(i.note)
                !reconnecting && (i?.state == DeskInfo.State.connecting || (i?.state == DeskInfo.State.open && !i.drawn)) ->
                    Overlay.Connecting(waiting = i.state == DeskInfo.State.open, slow = slowConnect)
                else -> null
            }
        }

    /** Whether the session is under way (not ended): leaving it is asked about first. */
    val live: Boolean get() = info?.state != DeskInfo.State.closed && needPass == null
}

/** A note over the picture: which one, and its detail (a count, the host's words). */
data class DeskNote(val kind: Kind, val detail: String? = null, val n: Int = 0) {
    enum class Kind { unlocked, autoPictures, tooLargePictures, source, pasted, pasteCut, pasteEmpty }
}

/**
 * Remote Desktop on this phone (docs/desktop.md#the-viewer, src/web/remote-desktop/Desktop.tsx): the machines whose
 * screens can be viewed with their states, the recent sessions, and the one session on show. Opening a
 * session is the terminal's two requests: a one-time ticket (same origin, optional passphrase), then
 * a socket with the profile's cookies and the Space's origin. Binary frames go to the page's [sink];
 * the host's text messages are folded into the session's [DeskInfo].
 *
 * Kept while the app runs, per Space; a session ends when the page goes, the app goes to the
 * background, or the Space is signed out of ([leave]). A session that drops is opened again, the last
 * picture kept, after 1, 2, 4 and 8 s, inside the host's relock grace, then every 15 s for as long as it
 * is on show, and at once when the network changed ([wake]); an answer of the host's is never tried again.
 * The old one still has its place there until the host notices: it is ended once the new one has its
 * ticket, which is when the host no longer locks the screen for it. Passphrases stay in memory.
 *
 * The host says something every second and answers `ping`, so silence means something: after 4 s the
 * picture is no longer called live, after 8 s the connection is given up and the session opened again.
 * The machine the app was on when it went to the background is offered again ([last]).
 */
class DesktopStore(
    api: SpaceApi,
    scope: CoroutineScope,
    private val prefsText: DeskPrefsText = DeskPrefsText.memory(),
    /** The wait before a dropped session is tried again; a test holds it. */
    private val sleep: suspend (Long) -> Unit = { delay(it) },
    /** Milliseconds that go on while the phone sleeps. */
    private val now: () -> Long = { SystemClock.elapsedRealtime() },
    /** Makes the direct path of a session whose host offers one; null leaves every session on its socket. */
    private val direct: (() -> DeskDirectPath)? = null,
) : HubStore(api, scope) {
    var status by mutableStateOf<DeskStatus?>(null)
        private set

    /** Each usable peer's own status, by machine name; null for one that did not answer. */
    var peers by mutableStateOf<Map<String, DeskStatus?>>(emptyMap())
        private set

    var session by mutableStateOf<DeskSession?>(null)
        private set

    /** The machine whose session ended because the app went to the background. */
    var last by mutableStateOf<String?>(null)
        private set

    /** Prefs changed: the views that read them draw again. */
    var prefsTick by mutableStateOf(0)
        private set

    /** The page's decoder; frames that come while there is none are acknowledged and dropped. */
    @Volatile
    var sink: DeskSink? = null
        set(value) {
            field = value
            // A decoder that came late starts at a keyframe.
            if (value != null) link?.send(DeskSend.keyframe())
        }

    /** The text of the passphrase card, view state kept here as on the other pages. */
    var passDraft by mutableStateOf("")

    /** Leaving a live session is being asked about. */
    var confirmingLeave by mutableStateOf(false)

    private val passes = HashMap<String, String>()
    private var gen = 0
    private var link: DeskLink? = null

    /** A reconnection's old link, still drawing until the new session's ticket is in hand. */
    private var leaving: DeskLink? = null
    private var job: Job? = null
    private var slowJob: Job? = null
    private var retryJob: Job? = null
    private var toastJob: Job? = null

    /** While a dropped session is on its way back. */
    private var retries: Backoff? = null
    private var slow = DeskRules.SlowPath()
    private var unlockedSaid = false
    private var noticeSeen = 0
    private var notes = 0
    private var lastSource: SourceRef? = null

    /** The host's sessions this phone opened and has not ended: ended on [leave] by DELETE as well as `bye`. */
    private val opened = LinkedHashMap<String, DeskMachine>()

    /** The sessions that dropped and may still hold a place at their host. */
    private val dropped = LinkedHashMap<String, DeskMachine>()

    val machines: List<DeskMachine> get() = status?.machines ?: emptyList()

    fun machine(name: String): DeskMachine? = machines.firstOrNull { it.name == name }

    /** A machine's own status: this machine's, or the peer's fetched separately. */
    fun statusOf(m: DeskMachine): DeskStatus? = if (m.peer != null) peers[m.name] else status

    fun state(m: DeskMachine): DeskState = DeskRules.state(m, statusOf(m))

    val recent: List<DeskRules.RecentRow>
        get() = DeskRules.mergeRecent(machines.map { it.name to statusOf(it)?.recent })

    override suspend fun load() {
        val s = api.get(DesktopRoute.status, DeskStatus)
        status = s
        for (m in s.machines) {
            if (m.peer == null || !m.enabled || m.health != "ok") continue
            scope.launch {
                val p = try {
                    api.get(DesktopRoute.base(m), DeskStatus)
                } catch (e: CancellationException) {
                    throw e
                } catch (e: Exception) {
                    null
                }
                peers = peers + (m.name to p)
            }
        }
    }

    // ------------------------------------------------------------ choices

    fun prefs(machine: String): DeskPrefs = DeskPrefs.load(prefsText.read(), machine)

    fun setPrefs(machine: String, p: DeskPrefs) {
        prefsText.write(DeskPrefs.save(prefsText.read(), machine, p))
        prefsTick++
    }

    // ------------------------------------------------------------ opening and leaving

    /**
     * Opens a session on [name]. [keep] keeps the picture on screen (a quality change, or a drop's
     * [retry]); the new session is asked for before the old one lets go, so a screen the host
     * unlocked is not locked and unlocked again in between.
     */
    fun connect(name: String, keep: Boolean = false, quality: String? = null, retry: Boolean = false) {
        val m = machine(name) ?: return
        if (!retry) retries = null
        endLink(keepOld = keep)
        val g = gen
        val s = session?.takeIf { it.machine == name } ?: DeskSession(name)
        session = s
        last = null
        confirmingLeave = false
        s.needPass = null
        s.slowConnect = false
        slow = DeskRules.SlowPath()
        noticeSeen = 0
        if (!keep) {
            s.reconnecting = false
            unlockedSaid = false
            lastSource = null
        } else {
            s.reconnecting = true
        }
        val pass = passes[name]
        if (statusOf(m)?.passphrase == true && pass == null) {
            s.info = null
            dropOld()
            s.reconnecting = false
            s.needPass = DeskSession.PassAsk()
            return
        }
        if (!keep) s.info = DeskInfo()
        slowJob = scope.launch {
            delay(SLOW_CONNECT_MS)
            if (g == gen) s.slowConnect = true
        }
        val prefs = prefs(name)
        val body = DeskSend.sessionBody(DeskRules.sessionBody(quality ?: prefs.quality, statusOf(m), prefs, if (keep) lastSource else null))
        job = scope.launch {
            try {
                val headers = pass?.let { mapOf(DesktopRoute.passphraseHeader to it) } ?: emptyMap()
                val answer = api.answer("POST", DesktopRoute.sessions(m), body, headers)
                if (g != gen) return@launch
                when (val t = DeskTicket.read(answer.status, answer.body)) {
                    is DeskTicket.Ticket -> {
                        dropOld()
                        endDropped()
                        if (t.id.isNotEmpty()) opened[t.id] = m
                        val url = DesktopRoute.socket(m, t.ticket, api.base) ?: throw SpaceApiError.InvalidResponse
                        val l = DeskLink(g, m, t.id)
                        link = l
                        l.watch()
                        // What an earlier session left queued in the decoder is not drawn on this one.
                        sink?.clear()
                        l.attach(api.socket(url, l))
                    }
                    is DeskTicket.Passphrase -> {
                        passes.remove(name)
                        dropOld()
                        slowJob?.cancel()
                        s.info = null
                        s.reconnecting = false
                        retries = null
                        s.needPass = DeskSession.PassAsk(t.message.takeIf { it != "passphrase required" })
                    }
                    is DeskTicket.SignIn -> throw SpaceApiError.AuthenticationRequired
                    is DeskTicket.Refused -> throw DeskRefused(t.message, final = true)
                    is DeskTicket.Away -> {
                        // The place it wants may be the dropped session's own.
                        endDropped()
                        throw DeskRefused(t.message, final = false)
                    }
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                if (g != gen) return@launch
                dropOld()
                slowJob?.cancel()
                // A reopening that failed on the way (the path is still down) waits and tries again.
                val refused = e as? DeskRefused
                val final = refused?.final == true || e is SpaceApiError.AuthenticationRequired
                if (retry && retries != null && !final) {
                    retryLater(name, s.info ?: DeskInfo())
                    return@launch
                }
                retries = null
                s.reconnecting = false
                s.info = DeskInfo(state = DeskInfo.State.closed, note = refused?.message ?: HubStore.message(e))
            }
        }
    }

    /** The network is back or another one: a connection made over the last one is likely dead. */
    fun wake() {
        val s = session ?: return
        when (s.info?.state) {
            DeskInfo.State.open -> link?.suspect()
            DeskInfo.State.connecting -> {
                val again = retries != null
                retries?.reset()
                connect(s.machine, keep = again, retry = again)
            }
            else -> {}
        }
    }

    /** The passphrase card's answer: kept in memory for the machine, and the session opens with it. */
    fun submitPass() {
        val s = session ?: return
        val p = passDraft
        passDraft = ""
        if (p.isEmpty()) return
        passes[s.machine] = p
        connect(s.machine)
    }

    /** Opens the session again after it closed (the closed card's Reconnect). */
    fun reconnect() {
        session?.let { connect(it.machine) }
    }

    /** A new quality: a new session with it, the last picture kept until the new one draws. */
    fun changeQuality(q: String) {
        val s = session ?: return
        setPrefs(s.machine, prefs(s.machine).copy(quality = q))
        if (q != (s.info?.quality ?: prefs(s.machine).quality)) connect(s.machine, keep = true, quality = q)
    }

    /**
     * Leaves the session on purpose: `bye` before the socket closes (the host locks a screen it unlocked
     * at once), and the host's sessions this phone opened are ended with DELETE as well. Back to the machines,
     * where the machine is offered again when the app went [away] to the background.
     */
    fun leave(away: Boolean = false) {
        // The page leaves once more when it goes: nothing is open then and [last] stays.
        session?.let { last = if (away) it.machine else null }
        retries = null
        endLink(keepOld = false)
        session = null
        confirmingLeave = false
        passDraft = ""
        toastJob?.cancel()
        endDropped()
        val ended = opened.toList()
        opened.clear()
        for ((id, m) in ended) {
            // After the socket's own close, so the host records the end as the viewer's (`closed`), not `killed`.
            scope.launch {
                delay(DELETE_AFTER_MS)
                end(id, m)
            }
        }
    }

    private suspend fun end(id: String, m: DeskMachine) {
        try {
            api.answer("DELETE", DesktopRoute.session(m, id), JSONObject())
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
            // Already ended by `bye`, or the Space is out of reach: the host's idle limit ends it.
        }
    }

    private fun endDropped() {
        val ended = dropped.toList()
        dropped.clear()
        for ((id, m) in ended) scope.launch { end(id, m) }
    }

    /** The Space was signed out of or removed: everything ends and the passphrases are forgotten. */
    fun closeAll() {
        leave()
        last = null
        passes.clear()
        status = null
        peers = emptyMap()
    }

    // ------------------------------------------------------------ input and controls

    private val usable: Boolean
        get() {
            val s = session ?: return false
            val i = s.info ?: return false
            return i.input && !prefs(s.machine).viewOnly && i.state == DeskInfo.State.open && !i.stale && link != null
        }

    /** Input reaches the host now: the host takes it and the viewer has not turned it off. */
    val inputOn: Boolean get() = usable

    /** The buttons the machine holds, as last sent. */
    var buttons = 0
        private set

    fun pointer(x: Double, y: Double, buttons: Int) {
        this.buttons = buttons
        val l = link ?: return
        // A release of what the host holds goes even when input has just stopped, as a key-up does.
        if (!usable && (buttons != 0 || !l.pressed)) return
        if (l.input(DeskSend.pointer(x, y, buttons), l.holding, idle = buttons == 0)) l.pressed = buttons != 0
    }

    fun wheel(dx: Double, dy: Double) {
        if (usable) link?.input(DeskSend.wheel(dx, dy))
    }

    /**
     * Keys to the host. A key-up of a key the host holds goes even when input has just stopped
     * (view only, the session no longer open), so nothing stays pressed on the machine. They belong
     * together (one typed character, one combination) and go as one message where the host takes that,
     * so a release cannot come a second after its press on a path that lost a packet.
     */
    fun strokes(strokes: List<DeskKeys.Stroke>) {
        val l = link ?: return
        val on = usable
        val holding = l.holding
        val out = ArrayList<DeskKeys.Stroke>()
        for (k in strokes) {
            if (k.down) {
                if (!on) continue
                l.held[k.code] = k.key
            } else if (l.held.remove(k.code) == null && !on) {
                continue
            }
            out.add(k)
        }
        if (!l.groups || out.size == 1) return out.forEach { l.input(DeskSend.key(it.code, it.key, it.down), holding) }
        for (run in DeskKeys.groups(out)) l.input(DeskSend.keys(run), holding)
    }

    /** Lets go of every key the host holds (the keyboard put away, the view losing focus). */
    fun releaseKeys() {
        link?.releaseKeys()
    }

    /** Typed text: keys for what has a key, text for the rest; [held] the sticky modifiers. */
    fun type(text: String, held: List<String> = emptyList()) {
        if (!usable) return
        for (o in DeskKeys.type(text, held)) {
            when (o) {
                is DeskKeys.Out.Keys -> strokes(o.strokes)
                is DeskKeys.Out.Text -> for (part in o.text.chunked(DeskRules.MAX_TEXT)) link?.input(DeskSend.text(part))
            }
        }
    }

    /** A word an input method composed (你好), sent whole as `{type:"text"}`, never as the keys typed for it. */
    fun typeText(text: String) {
        if (!usable || text.isEmpty()) return
        for (part in text.chunked(DeskRules.MAX_TEXT)) link?.input(DeskSend.text(part))
    }

    /** The clipboard's text, typed by the host; cut at its limit. */
    fun paste(text: String?) {
        if (text.isNullOrEmpty()) return note(DeskNote.Kind.pasteEmpty)
        if (!usable) return
        val c = DeskRules.clipText(text)
        link?.input(DeskSend.text(c.text))
        note(if (c.cut) DeskNote.Kind.pasteCut else DeskNote.Kind.pasted, c.text.codePointCount(0, c.text.length).toString())
    }

    fun setMode(mode: String) {
        link?.send(DeskSend.mode(mode))
    }

    fun askSources() {
        link?.send(DeskSend.sources())
    }

    fun pickSource(ref: SourceRef) {
        val s = session ?: return
        link?.send(DeskSend.source(ref))
        // A display is remembered for the next session; a window's id does not outlive the window.
        if (ref is SourceRef.Display) setPrefs(s.machine, prefs(s.machine).copy(display = ref.id))
    }

    /** Locks the host's screen; the host ends the session (`locked by the viewer`). */
    fun lock() {
        if (usable) link?.send(DeskSend.lock())
    }

    fun setViewOnly(on: Boolean) {
        val s = session ?: return
        setPrefs(s.machine, prefs(s.machine).copy(viewOnly = on))
    }

    // ------------------------------------------------------------ the session's life

    private fun endLink(keepOld: Boolean) {
        gen++
        job?.cancel()
        job = null
        leaving?.close()
        leaving = null
        if (keepOld) leaving = link else link?.close()
        link = null
        slowJob?.cancel()
        retryJob?.cancel()
    }

    private fun dropOld() {
        leaving?.close()
        leaving = null
    }

    /** The next attempt to reopen a dropped session, for as long as it is on show. */
    private fun retryLater(name: String, i: DeskInfo) {
        val s = session ?: return
        val wait = (retries ?: Backoff.desktop().also { retries = it }).next()
        s.info = i.copy(state = DeskInfo.State.connecting)
        s.reconnecting = true
        retryJob?.cancel()
        val g = gen
        retryJob = scope.launch {
            sleep(wait)
            if (g == gen) connect(name, keep = true, retry = true)
        }
    }

    /** Everything that changes a session's info goes through here, on the main thread. */
    private fun changed(l: DeskLink, next: DeskInfo) {
        if (l.gen != gen) return
        val s = session ?: return
        if (next.state == DeskInfo.State.closed && !next.left && (next.drawn || retries != null) && DeskRules.reconnects(next.note, next.answered)) {
            link = null
            opened.remove(l.id)?.let { dropped[l.id] = it }
            retryLater(s.machine, next)
            return
        }
        if (next.drawn) retries = null
        s.info = next
        if (next.drawn && s.reconnecting) s.reconnecting = false
        if (next.state != DeskInfo.State.connecting) slowJob?.cancel()
        if (next.state == DeskInfo.State.closed) {
            s.reconnecting = false
            link = null
            opened.remove(l.id)
        }
        if (next.unlocked && !unlockedSaid) {
            unlockedSaid = true
            note(DeskNote.Kind.unlocked)
        }
        next.source?.let { lastSource = it }
        val n = next.notice
        if (n != null && n.n != noticeSeen) {
            noticeSeen = n.n
            if (n.kind == "mode") note(DeskNote.Kind.tooLargePictures)
            else if (DeskRules.sourceReason(n.reason) != null) note(DeskNote.Kind.source, n.reason)
        }
        // A path too thin for video switches to pictures once (docs/desktop.md#two-modes).
        if (slow.feed(next.mode, machine(s.machine)?.peer != null || next.path == "channel", next.held, next.targetKbps, "pictures" in next.modes)) {
            note(DeskNote.Kind.autoPictures)
            setMode("pictures")
        }
    }

    private fun note(kind: DeskNote.Kind, detail: String? = null) {
        val s = session ?: return
        s.toast = DeskNote(kind, detail, ++notes)
        toastJob?.cancel()
        toastJob = scope.launch {
            delay(TOAST_MS)
            s.toast = null
        }
    }

    /**
     * One socket of a session. Binary frames go to the sink on the socket's thread; text messages,
     * the open and the close are handed to the main thread. A link whose [gen] is not the store's is old.
     */
    private inner class DeskLink(val gen: Int, val machine: DeskMachine, val id: String) : WebSocketListener(), DeskSinkHost {
        /**
         * The socket, set once by whichever comes first: [attach] when it is opened, or [onOpen] on
         * OkHttp's reader thread, which can deliver frames (and so acks) before [attach] runs.
         */
        private val socketRef = java.util.concurrent.atomic.AtomicReference<WebSocket?>(null)
        val socket: WebSocket? get() = socketRef.get()

        fun attach(ws: WebSocket) {
            socketRef.compareAndSet(null, ws)
        }

        /** Keys sent down and not yet up, by DOM code: let go before `bye` (main thread). */
        val held = LinkedHashMap<String, String>()

        /** A mouse button is down at the host, as last sent (main thread). */
        var pressed = false

        val holding: Boolean get() = held.isNotEmpty() || pressed

        /** The direct path, from the host's offer until either side leaves it (main thread, save [ack]). */
        @Volatile
        private var direct: DeskDirectPath? = null

        /** The frames come on it. */
        @Volatile
        private var viaDirect = false
        private val chunks = DeskChunks()
        private var directBegan = false
        private val order = DeskFrameOrder()
        private val route = DeskInputRoute()

        /** The host takes key events that belong together in one message. */
        val groups: Boolean get() = ready?.keys == true
        private var ready: DeskHostMessage.Ready? = null

        private val ackLock = Any()
        private var lastAck = 0L
        private val drawnCount = AtomicInteger(0)
        private val drawnSize = AtomicLong(-1)
        private var drawnSince = 0L
        private var info = DeskInfo()
        private var notices = 0

        @Volatile
        private var closed = false

        /** When a message last came, set on the socket's thread: a main thread that is late is no silence. */
        @Volatile
        private var heardAt = now()
        private val silence = Silence(ASK_MS, DEAD_MS, heardAt)

        /** The picture is not called live now: the next message says otherwise at once. */
        @Volatile
        private var stale = false

        private fun hear() {
            heardAt = now()
            if (stale) scope.launch { look() }
        }

        private fun listen() {
            if (heardAt != silence.heard) silence.hear(heardAt)
        }

        /** Whether anybody is still there, once a second for as long as the session is open or being opened. */
        fun watch() {
            scope.launch {
                while (true) {
                    delay(1_000)
                    if (closed) return@launch
                    look()
                }
            }
        }

        private fun look() {
            if (closed) return
            listen()
            val at = now()
            when (silence.look(at)) {
                Silence.Verdict.Fine -> {}
                Silence.Verdict.Ask -> send(DeskSend.ping())
                Silence.Verdict.Dead -> return drop()
            }
            val s = DeskRules.stale(info, at - silence.heard)
            stale = s
            if (s == info.stale) return
            info = info.copy(stale = s)
            changed(this, info)
        }

        /** The network changed: a host that lives answers a ping, so the connection has a few seconds to show that it does. */
        fun suspect() {
            listen()
            silence.suspect(now())
            send(DeskSend.ping())
        }

        /** Nobody answers: the connection is given up, which reopens the session as any drop does. */
        private fun drop() {
            closed = true
            dropDirect()
            info = info.copy(state = DeskInfo.State.closed, stale = false, note = info.note ?: "dropped")
            changed(this, info)
            socket?.cancel()
        }

        /** Whether [text] was queued on the socket. */
        fun send(text: String): Boolean = !closed && socket?.send(text) == true

        /** Input on the path that is its own now; [holding] before this message, [idle] for a pointer that only moves. */
        fun input(text: String, holding: Boolean = this.holding, idle: Boolean = false): Boolean {
            if (closed) return false
            val d = direct
            if (d != null && route.goesDirect(viaDirect, holding, now()) && d.input(text)) return true
            route.wentOnSocket(idle, now())
            return send(text)
        }

        fun releaseKeys() {
            val keys = held.toList()
            held.clear()
            for ((code, key) in keys) input(DeskSend.key(code, key, false), holding = true)
        }

        private fun openDirect(offer: DeskDirectOffer) {
            if (direct != null || closed) return
            val d = this@DesktopStore.direct?.invoke() ?: return
            direct = d
            d.onOffer = { sdp -> send(DeskSend.rtc(sdp)) }
            d.onChunk = { c -> chunk(c) }
            d.start(offer)
        }

        private fun dropDirect() {
            viaDirect = false
            direct?.close()
            direct = null
        }

        private fun chunk(bytes: ByteArray) {
            if (closed) return
            hear()
            val r = chunks.push(bytes)
            val f = r.frame?.let { DeskFrame.decode(it) }
            // The host begins on this path with a keyframe: one that begins otherwise lost it.
            val beheaded = f != null && !directBegan && !f.key
            if (f != null) directBegan = true
            if ((r.lost > 0 || beheaded) && info.mode == "video" && order.lost(now())) {
                sink?.restart()
                send(DeskSend.keyframe())
            }
            if (f != null) frame(f)
        }

        private fun frame(f: DeskFrame) {
            // One that was still on its way on the path just left is older than what is shown.
            if (!order.fresh(f.num)) return
            if (f.kind == DeskFrame.VIDEO && order.asksAgain(f.key, now())) send(DeskSend.keyframe())
            val s = sink
            if (s == null || closed) ack(f.num, f.data.size) else s.frame(f, this)
        }

        /**
         * Leave on purpose: held keys let go, then `bye`, then the socket closes. OkHttp writes
         * queued messages before the close frame, also on a socket still opening, so `bye` goes out
         * even before the host's first message.
         */
        fun close() {
            if (closed) return
            dropDirect()
            releaseKeys()
            socket?.send(DeskSend.bye())
            closed = true
            info = info.copy(left = true)
            socket?.close(1000, "closed")
        }

        // DeskSinkHost: any thread. An ack counts only once it was sent: one that could not go is
        // sent again with the next frame's number, which acknowledges everything up to it.
        override fun ack(num: Long, bytes: Int) {
            synchronized(ackLock) {
                if (num <= lastAck) return
                val text = DeskSend.ack(num, bytes)
                // On the path the frames come on, so the delay the host measures is that path's.
                if ((viaDirect && direct?.acknowledge(text) == true) || send(text)) lastAck = num
            }
        }

        override fun keyframe() {
            // On the direct path the one asked for may be lost as well.
            if (viaDirect) order.asked(now())
            send(DeskSend.keyframe())
        }

        override fun drawn(width: Int, height: Int) {
            drawnCount.incrementAndGet()
            // The info changes only with the first picture and with a new size.
            val size = (width.toLong() shl 32) or height.toLong()
            if (drawnSize.getAndSet(size) == size) return
            scope.launch {
                info = info.copy(drawn = true, frameWidth = width, frameHeight = height)
                changed(this@DeskLink, info)
            }
        }

        override fun onOpen(webSocket: WebSocket, response: Response) {
            attach(webSocket)
            scope.launch {
                if (socket !== webSocket) return@launch
                info = info.copy(state = DeskInfo.State.open)
                changed(this@DeskLink, info)
            }
        }

        override fun onMessage(webSocket: WebSocket, text: String) {
            hear()
            val m = DeskHostMessage.read(text) ?: return
            // A new source or mode: what is still in flight is dropped before the frames that follow.
            if (m is DeskHostMessage.Source || m is DeskHostMessage.Mode) sink?.restart()
            scope.launch {
                if (socket !== webSocket) return@launch
                when (m) {
                    is DeskHostMessage.Ready -> {
                        ready = m
                        m.direct?.let { openDirect(it) }
                    }
                    is DeskHostMessage.Rtc -> direct?.accept(m.sdp)
                    is DeskHostMessage.Via -> if (m.direct) viaDirect = direct != null else dropDirect()
                    else -> {}
                }
                var next = info.apply(m, notices)
                if (info.isNotice(m)) notices++
                if (m is DeskHostMessage.Stats) {
                    val now = System.nanoTime()
                    val drawn = drawnCount.getAndSet(0)
                    if (drawnSince != 0L) next = next.copy(drawnFps = Math.round(drawn * 1e9 / maxOf(1L, now - drawnSince)).toInt())
                    drawnSince = now
                }
                info = next
                changed(this@DeskLink, info)
            }
        }

        override fun onMessage(webSocket: WebSocket, bytes: ByteString) {
            hear()
            val f = DeskFrame.decode(bytes.toByteArray()) ?: return
            frame(f)
        }

        override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
            webSocket.close(1000, null)
            ended(webSocket, reason)
        }

        override fun onClosed(webSocket: WebSocket, code: Int, reason: String) = ended(webSocket, reason)

        override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) =
            ended(webSocket, if (response?.code == 401 || response?.code == 403) HubStore.message(SpaceApiError.AuthenticationRequired) else "")

        private fun ended(webSocket: WebSocket, reason: String) {
            scope.launch {
                if (socket !== webSocket || info.state == DeskInfo.State.closed) return@launch
                closed = true
                dropDirect()
                info = info.copy(state = DeskInfo.State.closed, stale = false, note = info.note ?: reason.ifEmpty { null })
                changed(this@DeskLink, info)
            }
        }
    }

    companion object {
        /** After this long connecting, say that someone at the machine may have to allow sharing. */
        const val SLOW_CONNECT_MS = 3000L
        const val TOAST_MS = 4000L

        /** How long DELETE waits behind `bye` and the socket's close on leaving. */
        const val DELETE_AFTER_MS = 1000L

        /** Silent this long, the host is asked; silent this long, the connection is dead. */
        private const val ASK_MS = 2_000L
        private const val DEAD_MS = 8_000L
    }
}

/** The host's words instead of a ticket; [final] when they are an answer, which trying again does not change. */
private class DeskRefused(message: String, val final: Boolean) : Exception(message)
