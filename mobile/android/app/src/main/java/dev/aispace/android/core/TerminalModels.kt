package dev.aispace.android.core

import org.json.JSONArray
import org.json.JSONObject
import java.net.URI
import java.time.Instant

/** A machine a shell can open on: the Space itself, or one of its peers (docs/terminal.md). */
data class TerminalMachine(
    val name: String,
    /** Set for a peer; its routes are under `/api/peers/<peer>/terminal`. */
    val peer: String? = null,
    /** Whether that machine offers a terminal at all. */
    val enabled: Boolean = true,
    val health: String = "ok",
) {
    val id: String get() = peer ?: ""
    val isDown: Boolean get() = health != "ok"
    val canOpen: Boolean get() = enabled && !isDown

    companion object : JsonReader<TerminalMachine> {
        override fun from(o: JSONObject): TerminalMachine? {
            val name = o.str("name") ?: return null
            // A peer that is there but not a string fails the row, as iOS's decodeIfPresent does.
            if (!o.isNullOrAbsent("peer") && o.str("peer") == null) return null
            return TerminalMachine(name, o.str("peer"), o.bool("enabled") ?: false, o.str("health") ?: "ok")
        }
    }
}

/** One row of the Space's audit trail: a session that ran or still runs. Times are epoch milliseconds. */
data class TerminalRecent(
    val id: String,
    val startedAt: Double = 0.0,
    val endedAt: Double? = null,
    val exitCode: Int? = null,
    /**
     * Why it ended: exit, closed (the client left), dropped (its connection broke and nobody came back),
     * idle, killed, lost (ai-space restarted).
     */
    val reason: String? = null,
    val bytesIn: Int = 0,
    val bytesOut: Int = 0,
) {
    val isOpen: Boolean get() = endedAt == null
    val started: Instant get() = Times.fromMillis(startedAt)

    /** Seconds it ran, for one that ended. */
    val duration: Double? get() = endedAt?.let { Math.max(it - startedAt, 0.0) / 1000 }

    companion object : JsonReader<TerminalRecent> {
        override fun from(o: JSONObject): TerminalRecent? {
            return TerminalRecent(
                id = o.str("id") ?: return null,
                startedAt = o.dbl("startedAt") ?: 0.0,
                endedAt = o.dbl("endedAt"),
                exitCode = o.int("exitCode"),
                reason = o.str("reason"),
                bytesIn = o.int("bytesIn") ?: 0,
                bytesOut = o.int("bytesOut") ?: 0,
            )
        }
    }
}

/** `GET /api/terminal`: whether this Space offers a shell, where one can open, and what ran. */
data class TerminalStatus(
    val enabled: Boolean = false,
    val shell: String = "",
    /** A passphrase is asked for before the first session on the Space's own machine. */
    val passphrase: Boolean = false,
    val idleMs: Double = 0.0,
    val maxSessions: Int = 0,
    val machines: List<TerminalMachine> = emptyList(),
    val recent: List<TerminalRecent> = emptyList(),
) {
    companion object : JsonReader<TerminalStatus> {
        override fun from(o: JSONObject) = TerminalStatus(
            enabled = o.bool("enabled") ?: false,
            shell = o.str("shell") ?: "",
            passphrase = o.bool("passphrase") ?: false,
            idleMs = o.dbl("idleMs") ?: 0.0,
            maxSessions = o.int("maxSessions") ?: 0,
            machines = Json.all(o.arr("machines"), TerminalMachine) ?: emptyList(),
            recent = Json.all(o.arr("recent"), TerminalRecent) ?: emptyList(),
        )
    }
}

/** The terminal's routes and frames, as the panel's page uses them (src/web/Terminal.tsx). */
object TerminalRoute {
    const val status = "/api/terminal"
    const val passphraseHeader = "x-terminal-passphrase"

    fun base(machine: TerminalMachine): String {
        val peer = machine.peer ?: return "/api/terminal"
        return "/api/peers/${Urls.encodeComponent(peer)}/terminal"
    }

    fun sessions(machine: TerminalMachine): String = base(machine) + "/sessions"

    fun session(machine: TerminalMachine, id: String): String = sessions(machine) + "/" + Urls.encodeComponent(id)
    fun resume(machine: TerminalMachine, id: String): String = session(machine, id) + "/resume"

    /** The session's socket: the Space's own address with the scheme a socket takes, and the one-time ticket. */
    fun socket(machine: TerminalMachine, ticket: String, space: URI): URI? {
        val authority = space.rawAuthority ?: return null
        val scheme = if (space.scheme?.lowercase() == "http") "ws" else "wss"
        // Already encoded: a peer's name is a segment of it.
        return Urls.parse("$scheme://$authority${base(machine)}/ws?ticket=${Urls.encodeQueryValue(ticket)}")
    }

    /** The text frame that tells the shell its window. */
    fun resize(cols: Int, rows: Int): String = "{\"type\":\"resize\",\"cols\":$cols,\"rows\":$rows}"

    const val ping = """{"type":"ping"}"""

    /** The shell goes too; without it a socket that ends is a connection lost. */
    const val end = """{"type":"end"}"""
    fun ack(offset: Long): String = "{\"type\":\"ack\",\"offset\":$offset}"
}

/**
 * What takes a session up again after its connection broke (docs/terminal.md#taking-a-session-up-again).
 * Never in a text: whoever has the key has the shell.
 */
class TerminalKept(val id: String, val key: String) {
    override fun toString(): String = "TerminalKept($id)"
}

/** A tab whose shell is found again when the system ended the app: its key and its name, no output and no passphrase. */
class TerminalKeptTab(val kept: TerminalKept, val machine: String, val peer: String?, val title: String) {
    companion object : JsonReader<TerminalKeptTab> {
        override fun from(o: JSONObject): TerminalKeptTab? {
            val id = o.str("id")?.ifEmpty { null } ?: return null
            val key = o.str("key")?.ifEmpty { null } ?: return null
            val machine = o.str("machine") ?: return null
            return TerminalKeptTab(TerminalKept(id, key), machine, o.str("peer"), o.str("title") ?: machine)
        }

        fun read(text: String?): List<TerminalKeptTab> = Json.lossy(Json.obj(text)?.arr("tabs"), this)

        fun write(tabs: List<TerminalKeptTab>): String = JSONObject().put("tabs", JSONArray().also { a ->
            for (t in tabs) {
                a.put(JSONObject().put("id", t.kept.id).put("key", t.kept.key).put("machine", t.machine).put("title", t.title).apply { t.peer?.let { put("peer", it) } })
            }
        }).toString()
    }
}

/** What goes to the shell in one piece: a key, or a paste. */
object TerminalInput {
    /** A frame carries at most this: the Space closes a socket over a frame of more than a megabyte. */
    const val PART_BYTES = 64 * 1024

    /** What the shell's helper lets wait. It refuses input beyond that piece by piece, which would leave holes in a paste. */
    const val MAX_BYTES = 8 * 1024 * 1024

    /** Whether [size] more bytes can go while [waiting] are still on their way out. */
    fun fits(size: Int, waiting: Long): Boolean = size + waiting <= MAX_BYTES

    /** [bytes] in parts for one frame each, none of which ends inside a character of UTF-8. */
    fun parts(bytes: ByteArray): List<ByteArray> {
        if (bytes.size <= PART_BYTES) return listOf(bytes)
        val out = ArrayList<ByteArray>()
        var from = 0
        while (from < bytes.size) {
            var to = minOf(from + PART_BYTES, bytes.size)
            if (to < bytes.size) {
                // Back to where the character begins, if this is one: at most three bytes belong to it.
                var back = 0
                while (back < 3 && follows(bytes[to - back])) back++
                if (!follows(bytes[to - back])) to -= back
            }
            out.add(bytes.copyOfRange(from, to))
            from = to
        }
        return out
    }

    private fun follows(b: Byte) = b.toInt() and 0xC0 == 0x80
}

/** What the Space answered to the request that takes a session up again. */
sealed class TerminalResume {
    data class Ticket(val ticket: String) : TerminalResume()
    data class Passphrase(val message: String) : TerminalResume()
    data object SignIn : TerminalResume()

    /** The Space, or the way to it, is away. */
    data object Later : TerminalResume()

    /** The shell ended meanwhile, or is not this phone's; the Space does not say which. */
    data object Gone : TerminalResume()

    companion object {
        fun read(status: Int, body: String): TerminalResume {
            if (SpaceCheck.isAway(status)) return Later
            return when (val t = TerminalTicket.read(status, body)) {
                is TerminalTicket.Ticket -> Ticket(t.ticket)
                is TerminalTicket.Passphrase -> Passphrase(t.message)
                is TerminalTicket.SignIn -> SignIn
                is TerminalTicket.Refused -> if (status in 200..299) Later else Gone
            }
        }
    }
}

/** What the Space answered to the request that opens a session. */
sealed class TerminalTicket {
    /** With what takes the session up again, from a Space that keeps a shell whose connection broke. */
    data class Ticket(val ticket: String, val kept: TerminalKept? = null) : TerminalTicket()

    /** The machine wants its passphrase, or the one given was wrong; the Space's own words. */
    data class Passphrase(val message: String) : TerminalTicket()

    /** The access layer wants a sign-in. */
    data object SignIn : TerminalTicket()
    data class Refused(val message: String) : TerminalTicket()

    companion object {
        fun read(status: Int, body: String): TerminalTicket {
            val o = Json.obj(body)
            val message = o?.str("error")
            return when {
                status in 200..299 -> {
                    val ticket = o?.str("ticket")
                    val id = o?.str("id")
                    val key = o?.str("resume")
                    if (ticket.isNullOrEmpty()) Refused(message ?: "no ticket")
                    else Ticket(ticket, if (id != null && key != null) TerminalKept(id, key) else null)
                }
                // The terminal's own 401 names the passphrase; any other is the access layer's.
                status == 401 && message?.startsWith("passphrase") == true -> Passphrase(message)
                status in 300..399 || status == 401 -> SignIn
                status == 403 && message == null -> SignIn
                else -> Refused(message ?: "HTTP $status")
            }
        }
    }
}

/** A control message on the session's socket: a JSON text frame from the Space. */
sealed class TerminalControl {
    data object Ready : TerminalControl()

    /** The offset of the next byte; with [screen], what clears the terminal for it. */
    data class Sync(val offset: Long, val screen: String?) : TerminalControl()

    /** The shell ended; no code when a signal ended it. `detail` is why it could not start. */
    data class Exit(val code: Int?, val detail: String?) : TerminalControl()
    data class Error(val message: String) : TerminalControl()

    /** The Space is closing the session: idle, killed, shutdown, dropped or replaced. */
    data class Closed(val reason: String) : TerminalControl()

    companion object {
        fun read(text: String): TerminalControl? {
            val o = Json.obj(text) ?: return null
            return when (o.str("type")) {
                "ready" -> Ready
                "sync" -> o.long("offset")?.let { Sync(it, o.str("screen")?.ifEmpty { null }) }
                "exit" -> Exit(o.int("code"), o.str("detail")?.ifEmpty { null })
                "error" -> o.str("error")?.let { Error(it) }
                "closed" -> Closed(o.str("reason") ?: "")
                else -> null
            }
        }
    }
}

/**
 * Lines the client writes into the terminal itself, as the panel's page does: dim for what
 * happened to the session, red for what went wrong.
 */
object TerminalNotice {
    fun dim(text: String): String = "\r\n\u001B[2m[$text]\u001B[0m\r\n"
    fun red(text: String): String = "\r\n\u001B[31m$text\u001B[0m\r\n"

    /** The reasons the Space names before it closes a socket; any other close reason is shown as it came. */
    val knownReasons: Set<String> = setOf("idle", "killed", "shutdown", "dropped", "replaced", "exit")
}

/**
 * What the tab strip does with its tabs: ending a tab whose shell may still run is asked first,
 * a closed one goes at once; a session opened again takes the place of the tab it replaces.
 */
object TerminalTabRules {
    fun asksBeforeEnding(closed: Boolean): Boolean = !closed

    /** [list] with [item] in the place of the element [old] names, or at the end when it is gone. */
    fun <T, K> place(item: T, replacing: K?, list: List<T>, id: (T) -> K): List<T> {
        val i = if (replacing == null) -1 else list.indexOfFirst { id(it) == replacing }
        return if (i < 0) list + item else list.toMutableList().also { it[i] = item }
    }
}
