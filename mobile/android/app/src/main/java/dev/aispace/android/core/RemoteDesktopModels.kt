package dev.aispace.android.core

import org.json.JSONArray
import org.json.JSONObject
import java.net.URI
import java.nio.ByteBuffer
import java.time.Instant

/**
 * Remote Desktop: another machine's screen as a stream (docs/desktop.md). The shapes of its
 * routes and its socket, as src/space/desktop/protocol.ts and api.ts send them and the panel's
 * viewer (src/web/remote-desktop/Desktop.tsx, desktop-rules.ts) reads them. Fields a host that predates them
 * leaves out are optional.
 */

/** A machine whose screen may be viewed: the Space's own, or a peer's. */
data class DeskMachine(
    val name: String,
    /** Set for a peer; its routes are under `/api/peers/<peer>/desktop`. */
    val peer: String? = null,
    val enabled: Boolean = false,
    val health: String = "ok",
    /** How a peer is reached: `mesh-direct`, `mesh-relay` or `hub`; null when unknown. */
    val link: String? = null,
) {
    val id: String get() = peer ?: ""

    companion object : JsonReader<DeskMachine> {
        override fun from(o: JSONObject): DeskMachine? {
            val name = o.str("name") ?: return null
            if (!o.isNullOrAbsent("peer") && o.str("peer") == null) return null
            return DeskMachine(name, o.str("peer"), o.bool("enabled") ?: false, o.str("health") ?: "ok", o.str("link"))
        }
    }
}

/** One audit row: a session that ran or still runs. Times are epoch milliseconds. */
data class DeskRecord(
    val id: String,
    val startedAt: Double = 0.0,
    val endedAt: Double? = null,
    val reason: String? = null,
    val path: String = "",
    val mode: String = "",
    val frames: Int = 0,
    val bytes: Double = 0.0,
) {
    val started: Instant get() = Times.fromMillis(startedAt)

    companion object : JsonReader<DeskRecord> {
        override fun from(o: JSONObject): DeskRecord? {
            val id = o.str("id") ?: return null
            return DeskRecord(
            id = id,
            startedAt = o.dbl("startedAt") ?: 0.0,
            endedAt = o.dbl("endedAt"),
            reason = o.str("reason"),
            path = o.str("path") ?: "",
            mode = o.str("mode") ?: "",
            frames = o.int("frames") ?: 0,
            bytes = o.dbl("bytes") ?: 0.0,
            )
        }
    }
}

/** `GET /api/desktop`, or a peer's: what this host offers and whether it can be used now. */
data class DeskStatus(
    val enabled: Boolean = false,
    val probing: Boolean = false,
    val encoder: String? = null,
    val modes: List<String> = emptyList(),
    val missing: List<String> = emptyList(),
    val viewOnly: Boolean = false,
    val passphrase: Boolean = false,
    val platform: String? = null,
    /** The host's system has a desktop host, enabled or not; null from an older host. */
    val supported: Boolean? = null,
    /** The screen's lock: true, false, or null for unknown. */
    val locked: Boolean? = null,
    val unlock: Boolean = false,
    /** A session shows the lock screen, and the password is typed there (Linux on X11). */
    val lockShown: Boolean = false,
    /** The viewer's lock locks this screen (Linux); null from an older host. */
    val lockable: Boolean? = null,
    val qualities: List<String>? = null,
    /** The panel asking is on this very machine. */
    val here: Boolean = false,
    /** What a viewer may pick besides the main display (`displays`, `windows`); null where nothing is offered. */
    val sources: List<String>? = null,
    /** macOS: the program the grants go to. */
    val program: String? = null,
    val machines: List<DeskMachine> = emptyList(),
    val recent: List<DeskRecord> = emptyList(),
) {
    companion object : JsonReader<DeskStatus> {
        override fun from(o: JSONObject) = DeskStatus(
            enabled = o.bool("enabled") ?: false,
            probing = o.bool("probing") ?: false,
            encoder = o.str("encoder"),
            modes = o.strings("modes") ?: emptyList(),
            missing = o.strings("missing") ?: emptyList(),
            viewOnly = o.bool("viewOnly") ?: false,
            passphrase = o.bool("passphrase") ?: false,
            platform = o.str("platform"),
            supported = o.bool("supported"),
            locked = o.bool("locked"),
            unlock = o.bool("unlock") ?: false,
            lockShown = o.bool("lockShown") ?: false,
            lockable = o.bool("lockable"),
            qualities = o.strings("qualities"),
            here = o.bool("here") ?: false,
            sources = o.strings("sources"),
            program = o.str("program"),
            machines = Json.lossy(o.arr("machines"), DeskMachine),
            recent = Json.lossy(o.arr("recent"), DeskRecord),
        )
    }
}

/** The desktop's routes (src/space/desktop/api.ts). */
object DesktopRoute {
    const val status = "/api/desktop"
    const val passphraseHeader = "x-desktop-passphrase"

    fun base(machine: DeskMachine): String {
        val peer = machine.peer ?: return "/api/desktop"
        return "/api/peers/${Urls.encodeComponent(peer)}/desktop"
    }

    fun sessions(machine: DeskMachine): String = base(machine) + "/sessions"
    fun session(machine: DeskMachine, id: String): String = sessions(machine) + "/" + Urls.encodeComponent(id)

    /** The session's socket on the Space's own address, with the one-time ticket. */
    fun socket(machine: DeskMachine, ticket: String, space: URI): URI? {
        val authority = space.rawAuthority ?: return null
        val scheme = if (space.scheme?.lowercase() == "http") "ws" else "wss"
        return Urls.parse("$scheme://$authority${base(machine)}/ws?ticket=${Urls.encodeComponent(ticket)}")
    }
}

/** What the Space answered to the request that opens a session. */
sealed class DeskTicket {
    data class Ticket(val id: String, val ticket: String, val quality: String?) : DeskTicket()

    /** The machine wants its passphrase (`passphrase required`), or the one given was wrong. */
    data class Passphrase(val message: String) : DeskTicket()
    data object SignIn : DeskTicket()
    data class Refused(val message: String) : DeskTicket()

    /** Nobody could say (the way to the machine is down), or there is no room now: worth another try. */
    data class Away(val message: String) : DeskTicket()

    companion object {
        fun read(status: Int, body: String): DeskTicket {
            val o = Json.obj(body)
            val message = o?.str("error")
            return when {
                status in 200..299 -> {
                    val ticket = o?.str("ticket")
                    if (!ticket.isNullOrEmpty() && o.bool("ok") != false) Ticket(o.str("id") ?: "", ticket, o.str("quality"))
                    else Refused(message ?: "no ticket")
                }
                status == 401 && message?.startsWith("passphrase") == true -> Passphrase(message)
                status in 300..399 || status == 401 -> SignIn
                status == 403 && message == null -> SignIn
                SpaceCheck.isAway(status) -> Away(message ?: "HTTP $status")
                else -> Refused(message ?: "HTTP $status")
            }
        }
    }
}

/**
 * The socket's binary frame (protocol.ts): 1 byte kind (1 H.264 access unit, 2 JPEG), 1 byte flags
 * (bit 0 keyframe), 4 bytes frame number, 8 bytes capture time (float64), the payload; big-endian.
 */
class DeskFrame(val kind: Int, val key: Boolean, val num: Long, val time: Double, val data: ByteArray) {
    companion object {
        const val VIDEO = 1
        const val PICTURE = 2
        const val HEADER = 14

        fun decode(bytes: ByteArray): DeskFrame? {
            if (bytes.size < HEADER) return null
            val b = ByteBuffer.wrap(bytes)
            val kind = b.get(0).toInt() and 0xff
            val key = (b.get(1).toInt() and 1) == 1
            val num = b.getInt(2).toLong() and 0xffffffffL
            val time = b.getDouble(6)
            return DeskFrame(kind, key, num, time, bytes.copyOfRange(HEADER, bytes.size))
        }

        /** The other way, for tests and fixtures. */
        fun encode(kind: Int, key: Boolean, num: Long, time: Double, data: ByteArray): ByteArray {
            val b = ByteBuffer.allocate(HEADER + data.size)
            b.put(kind.toByte()).put(if (key) 1 else 0).putInt(num.toInt()).putDouble(time).put(data)
            return b.array()
        }
    }
}

/** A display the host can show: its size in points and in pixels. */
data class SourceDisplay(val id: Long, val name: String, val width: Int, val height: Int, val pixelWidth: Int, val pixelHeight: Int, val main: Boolean) {
    companion object : JsonReader<SourceDisplay> {
        override fun from(o: JSONObject): SourceDisplay? {
            val id = o.long("id") ?: return null
            return SourceDisplay(
            id = id, name = o.str("name") ?: "",
            width = o.int("width") ?: 0, height = o.int("height") ?: 0,
            pixelWidth = o.int("pixelWidth") ?: 0, pixelHeight = o.int("pixelHeight") ?: 0,
            main = o.bool("main") ?: false,
            )
        }
    }
}

/** A window the host can show; its title is sent only to the viewer that asked. */
data class SourceWindow(val id: Long, val app: String, val title: String, val width: Int, val height: Int, val onScreen: Boolean) {
    companion object : JsonReader<SourceWindow> {
        override fun from(o: JSONObject): SourceWindow? {
            val id = o.long("id") ?: return null
            return SourceWindow(
            id = id, app = o.str("app") ?: "", title = o.str("title") ?: "",
            width = o.int("width") ?: 0, height = o.int("height") ?: 0, onScreen = o.bool("onScreen") ?: false,
            )
        }
    }
}

/** What a session captures: a display or one window, by the host's ids. */
sealed class SourceRef {
    data class Display(val id: Long) : SourceRef()
    data class Window(val id: Long) : SourceRef()

    companion object {
        fun of(o: JSONObject): SourceRef? =
            o.long("window")?.let { Window(it) } ?: o.long("display")?.let { Display(it) }
    }
}

/** Host → viewer, the socket's text frames. */
sealed class DeskHostMessage {
    data class Ready(
        val mode: String,
        val modes: List<String>,
        val width: Int,
        val height: Int,
        val encoder: String?,
        val input: Boolean,
        val quality: String?,
        val path: String?,
        val unlocked: Boolean?,
        val sourceWidth: Int?,
        val sourceHeight: Int?,
        val source: SourceRef?,
        /** The host takes key events that belong together in one message ([DeskSend.keys]). */
        val keys: Boolean = false,
        /** The direct path, where the host offers one. */
        val direct: DeskDirectOffer? = null,
    ) : DeskHostMessage()

    /** The host's answer to the viewer's offer for the direct path. */
    data class Rtc(val sdp: String) : DeskHostMessage()

    /** What carries the frames from now on; [reason] when the direct path did not come up or was left. */
    data class Via(val direct: Boolean, val reason: String?) : DeskHostMessage()

    data class Mode(val mode: String, val reason: String?) : DeskHostMessage()
    data class Sources(val displays: List<SourceDisplay>, val windows: List<SourceWindow>?, val windowsNeed: String?, val windowsError: String?) : DeskHostMessage()
    data class Source(val source: SourceRef, val width: Int, val height: Int, val sourceWidth: Int?, val sourceHeight: Int?, val reason: String?) : DeskHostMessage()
    data class Stats(val fps: Double, val kbps: Double, val delayMs: Double?, val held: Double, val targetKbps: Double?) : DeskHostMessage()
    data class Closed(val reason: String) : DeskHostMessage()
    data class Error(val error: String) : DeskHostMessage()

    companion object {
        fun read(text: String): DeskHostMessage? {
            val o = Json.obj(text) ?: return null
            return when (o.str("type")) {
                "ready" -> Ready(
                    mode = o.str("mode") ?: "video",
                    modes = o.strings("modes") ?: emptyList(),
                    width = o.int("width") ?: 0,
                    height = o.int("height") ?: 0,
                    encoder = o.str("encoder"),
                    input = o.bool("input") ?: false,
                    quality = o.str("quality"),
                    path = o.str("path"),
                    unlocked = o.bool("unlocked"),
                    sourceWidth = o.int("sourceWidth")?.takeIf { it > 0 },
                    sourceHeight = o.int("sourceHeight")?.takeIf { it > 0 },
                    source = SourceRef.of(o),
                    keys = o.bool("keys") ?: false,
                    direct = o.obj("udp")?.let { u ->
                        val servers = u.arr("iceServers")
                        DeskDirectOffer((0 until (servers?.length() ?: 0)).mapNotNull { servers?.optJSONObject(it)?.str("urls") }, u.bool("input") ?: false)
                    },
                )
                "rtc" -> o.str("sdp")?.takeIf { it.isNotEmpty() }?.let { Rtc(it) }
                "via" -> Via(o.str("via") == "udp", o.str("reason"))
                "mode" -> o.str("mode")?.let { Mode(it, o.str("reason")) }
                "sources" -> Sources(
                    Json.lossy(o.arr("displays"), SourceDisplay),
                    o.arr("windows")?.let { Json.lossy(it, SourceWindow) },
                    o.str("windowsNeed"),
                    o.str("windowsError"),
                )
                "source" -> SourceRef.of(o)?.let {
                    Source(it, o.int("width") ?: 0, o.int("height") ?: 0, o.int("sourceWidth")?.takeIf { w -> w > 0 }, o.int("sourceHeight")?.takeIf { h -> h > 0 }, o.str("reason"))
                }
                "stats" -> Stats(o.dbl("fps") ?: 0.0, o.dbl("kbps") ?: 0.0, o.dbl("delayMs"), o.dbl("held") ?: 0.0, o.dbl("targetKbps"))
                "closed" -> Closed(o.str("reason") ?: "")
                "error" -> Error(o.str("error") ?: "")
                else -> null
            }
        }
    }
}

/** Viewer → host, as JSON text frames (protocol.ts `ViewerMessage`). */
object DeskSend {
    fun ack(num: Long, bytes: Int): String = JSONObject().put("type", "ack").put("num", num).put("bytes", bytes).toString()
    fun keyframe(): String = """{"type":"keyframe"}"""
    fun mode(mode: String): String = JSONObject().put("type", "mode").put("mode", mode).toString()

    /** [x] and [y] are fractions of the picture (0 to 1); [buttons] the DOM bitmask (1 left, 2 right, 4 middle). */
    fun pointer(x: Double, y: Double, buttons: Int): String =
        JSONObject().put("type", "pointer").put("x", x.coerceIn(0.0, 1.0)).put("y", y.coerceIn(0.0, 1.0)).put("buttons", buttons).toString()

    /** Pixels, as a browser's wheel: dy > 0 scrolls down. */
    fun wheel(dx: Double, dy: Double): String = JSONObject().put("type", "wheel").put("dx", dx).put("dy", dy).toString()
    fun key(code: String, key: String, down: Boolean): String = JSONObject().put("type", "key").put("code", code).put("key", key).put("down", down).toString()

    /**
     * Key events that belong together, applied at once: a press and its release cannot drift apart on the
     * way, which the desktop would take for a key held down. Only to a host that takes `keys`.
     */
    fun keys(strokes: List<DeskKeys.Stroke>): String = JSONObject().put("type", "keys")
        .put("keys", JSONArray().also { a -> for (k in strokes) a.put(JSONObject().put("code", k.code).put("key", k.key).put("down", k.down)) })
        .toString()
    fun text(text: String): String = JSONObject().put("type", "text").put("text", text).toString()
    fun lock(): String = """{"type":"lock"}"""
    fun visible(visible: Boolean): String = JSONObject().put("type", "visible").put("visible", visible).toString()
    fun bye(): String = """{"type":"bye"}"""
    fun rtc(sdp: String): String = JSONObject().put("type", "rtc").put("sdp", sdp).toString()
    fun ping(): String = """{"type":"ping"}"""
    fun sources(): String = """{"type":"sources"}"""
    fun source(ref: SourceRef): String = when (ref) {
        is SourceRef.Display -> JSONObject().put("type", "source").put("display", ref.id).toString()
        is SourceRef.Window -> JSONObject().put("type", "source").put("window", ref.id).toString()
    }

    /** The body of `POST …/sessions`. */
    fun sessionBody(body: Map<String, Any>): JSONObject = JSONObject().also { o -> for ((k, v) in body) o.put(k, v) }
}

/** The display and window lists the host sent last, for the Display menu. */
typealias DeskSources = DeskHostMessage.Sources

/**
 * What the viewer knows of its session, folded from the host's messages (desktop-player.ts
 * `PlayerInfo`). Kept as one value so the rules are tested without a socket.
 */
data class DeskInfo(
    val state: State = State.connecting,
    val mode: String? = null,
    val modes: List<String> = emptyList(),
    val width: Int = 0,
    val height: Int = 0,
    val encoder: String? = null,
    val input: Boolean = false,
    val fps: Double? = null,
    val kbps: Double? = null,
    val delayMs: Double? = null,
    val targetKbps: Double? = null,
    /** How much of the last seconds the host held frames back because the path was full (0 to 1). */
    val held: Double? = null,
    /** Pictures drawn per second here, measured between the host's stats. */
    val drawnFps: Int? = null,
    val sourceWidth: Int? = null,
    val sourceHeight: Int? = null,
    val quality: String? = null,
    val path: String? = null,
    val unlocked: Boolean = false,
    /** Once the first picture is drawn. */
    val drawn: Boolean = false,
    val frameWidth: Int = 0,
    val frameHeight: Int = 0,
    /** Why it closed, or an error the host sent. */
    val note: String? = null,
    val source: SourceRef? = null,
    val sources: DeskSources? = null,
    /** The host's last switch or mode change made by itself; [noticeN] tells one from the next. */
    val notice: Notice? = null,
    /** The host said why it ended the session: an answer, not a dropped path. */
    val answered: Boolean = false,
    /** The viewer closed it. */
    val left: Boolean = false,
    /** Nothing was heard of the host for some seconds ([DeskRules.stale]): the picture is not called live. */
    val stale: Boolean = false,
    /** The frames come on the direct path. */
    val direct: Boolean = false,
) {
    enum class State { connecting, open, closed }

    data class Notice(val kind: String, val reason: String, val n: Int)

    /** This info after a host message; [notices] is how many notices came before. */
    fun apply(m: DeskHostMessage, notices: Int): DeskInfo = when (m) {
        is DeskHostMessage.Ready -> copy(
            mode = m.mode, modes = m.modes, width = m.width, height = m.height, encoder = m.encoder, input = m.input,
            quality = m.quality ?: quality, path = m.path ?: path, unlocked = m.unlocked ?: unlocked,
            sourceWidth = m.sourceWidth ?: sourceWidth, sourceHeight = m.sourceHeight ?: sourceHeight,
            source = m.source ?: source,
        )
        is DeskHostMessage.Mode -> copy(mode = m.mode, notice = m.reason?.let { Notice("mode", it, notices + 1) } ?: notice)
        is DeskHostMessage.Source -> copy(
            source = m.source, width = m.width, height = m.height,
            sourceWidth = m.sourceWidth ?: sourceWidth, sourceHeight = m.sourceHeight ?: sourceHeight,
            notice = m.reason?.let { Notice("source", it, notices + 1) } ?: notice,
        )
        is DeskHostMessage.Sources -> copy(sources = m)
        is DeskHostMessage.Stats -> copy(fps = m.fps, kbps = m.kbps, delayMs = m.delayMs, held = m.held, targetKbps = m.targetKbps ?: targetKbps)
        is DeskHostMessage.Via -> copy(direct = m.direct)
        is DeskHostMessage.Rtc -> this
        is DeskHostMessage.Closed -> copy(note = m.reason, answered = true)
        is DeskHostMessage.Error -> copy(note = m.error, answered = true)
    }

    /** Whether the host's message counts as a notice the window shows once. */
    fun isNotice(m: DeskHostMessage): Boolean = (m is DeskHostMessage.Mode && m.reason != null) || (m is DeskHostMessage.Source && m.reason != null)
}
