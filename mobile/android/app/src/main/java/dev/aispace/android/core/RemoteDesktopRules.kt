package dev.aispace.android.core

import org.json.JSONObject

/**
 * The Remote Desktop page's rules that need no view, ported from src/web/remote-desktop/desktop-rules.ts (and its
 * tests): what a machine's card says, an ended session's reason in words, the recent sessions of
 * every machine as one list, the picture's size on the stage, the sources a host offers, the body of
 * a session's request, and the choices remembered per machine. The words are the UI's; here they
 * are names ([DeskState], [DeskWhy], [DeskWhere]).
 */
object DeskRules {
    val QUALITIES = listOf("auto", "full", "sharp", "balanced", "smooth")

    // ------------------------------------------------------------ a machine's card

    /** The probe's line for a system with no desktop host yet, read from an older host without `supported`. */
    private val NO_HOST = Regex("^no desktop host for ")

    fun unsupportedHost(st: DeskStatus?): Boolean =
        if (st?.supported != null) st.supported == false else st?.missing?.any { NO_HOST.containsMatchIn(it) } == true

    /** What a machine's card says; [st] is that machine's own status, null when not fetched. */
    fun state(m: DeskMachine, st: DeskStatus?): DeskState = when {
        m.health != "ok" -> DeskState.down
        unsupportedHost(st) -> DeskState.unsupported
        !m.enabled -> if (st?.probing == true) DeskState.checking else DeskState.off
        // A lock screen the session shows stands in nobody's way.
        st?.locked == true && (st.unlock || !st.lockShown) -> if (st.unlock) DeskState.lockedAuto else DeskState.lockedManual
        else -> DeskState.ready
    }

    /** A locked screen still connects: the host unlocks it, or answers `screen locked` in words. */
    fun connectable(s: DeskState): Boolean = s == DeskState.ready || s == DeskState.lockedAuto || s == DeskState.lockedManual

    fun tone(s: DeskState): DeskTone = when (s) {
        DeskState.ready -> DeskTone.ok
        DeskState.lockedAuto, DeskState.lockedManual -> DeskTone.warn
        DeskState.down -> DeskTone.bad
        else -> DeskTone.idle
    }

    /** Where the machine is, from its peer name and the link the hub reports; null when unknown. */
    fun where(m: DeskMachine): DeskWhere? = when {
        m.peer == null -> DeskWhere.local
        m.link == "mesh-direct" -> DeskWhere.direct
        m.link == "mesh-relay" -> DeskWhere.relay
        m.link == "hub" -> DeskWhere.hub
        else -> null
    }

    fun os(platform: String?): DeskOs = when (platform) {
        "linux" -> DeskOs.linux
        "darwin" -> DeskOs.mac
        "win32" -> DeskOs.windows
        else -> DeskOs.unknown
    }

    /** The lines the card's "how to turn it on" offers to copy. */
    const val ENABLE_LINE = "SPACE_DESKTOP_ENABLED=1"
    const val UNLOCK_LINE = "SPACE_DESKTOP_UNLOCK=1"

    /** The program a Mac host's grants go to: its status's, else `bun`, which an older host's helper ran under. */
    fun macProgram(st: DeskStatus?): String = st?.program?.ifEmpty { null } ?: "bun"

    /** The quality presets the card and the toolbar offer, in the panel's order; the session's own is added when the host did not list it. */
    fun qualities(st: DeskStatus?, current: String? = null): List<String> {
        val offered = st?.qualities ?: emptyList()
        return QUALITIES.filter { it in offered || it == current }
    }

    // ------------------------------------------------------------ why a session ended

    /** An end reason as a sentence; [detail] is the host's own words when the sentence cannot say it all. */
    data class Why(val why: DeskWhy, val detail: String? = null)

    fun reason(reason: String?): Why {
        val r = (reason ?: "").trim()
        if (r.isEmpty()) return Why(DeskWhy.unknown)
        val exact = mapOf(
            "idle" to DeskWhy.idle,
            "killed" to DeskWhy.killed,
            "shutdown" to DeskWhy.shutdown,
            "closed" to DeskWhy.closed,
            "lost" to DeskWhy.lost,
            "dropped" to DeskWhy.dropped,
            "screen locked" to DeskWhy.locked,
            "screen locked: unlock failed" to DeskWhy.unlockFailed,
            "locked by the viewer" to DeskWhy.lockedByViewer,
            "passphrase wrong" to DeskWhy.passWrong,
            "frames too large for the path" to DeskWhy.tooLarge,
        )
        exact[r]?.let { return Why(it) }
        return when {
            "declined" in r -> Why(DeskWhy.declined)
            "nobody answered" in r -> Why(DeskWhy.noAnswer)
            "the portal refused" in r -> Why(DeskWhy.portal, r)
            r.startsWith("helper exited") || r.startsWith("helper:") -> Why(DeskWhy.helper, r)
            r.startsWith("desktop is not enabled") -> Why(DeskWhy.off)
            else -> Why(DeskWhy.unknown, r)
        }
    }

    // ------------------------------------------------------------ a dropped connection

    private val ANSWERS = setOf("screen locked", "screen locked: unlock failed", "locked by the viewer", "idle", "killed", "shutdown", "closed", "frames too large for the path")

    /** Whether a session that closed by itself is tried again: not when the host said why, nor for a reason that is an answer. */
    fun reconnects(reason: String?, hostSaid: Boolean): Boolean {
        if (hostSaid) return false
        val r = (reason ?: "").trim()
        if (r in ANSWERS || r.startsWith("passphrase") || r.startsWith("helper") || r.startsWith("desktop is not enabled")) return false
        val w = reason(r).why
        return w == DeskWhy.unknown || w == DeskWhy.dropped
    }

    /**
     * The host says something every second (`stats`), also while its picture stands still: after this long
     * without a word the picture on screen is no longer called live.
     */
    const val STALE_MS = 4_000L

    /** Whether a session not heard of for [silentMs] shows a picture that may no longer be true. */
    fun stale(i: DeskInfo, silentMs: Long): Boolean = i.state == DeskInfo.State.open && i.drawn && silentMs >= STALE_MS

    /**
     * A path that cannot carry even the lowest video (the host at its lowest bitrate and still held for more
     * than half the time), five stats in a row, switches to pictures once (docs/desktop.md#two-modes). A long
     * delay alone does not: video over a far path arrives late but moves, pictures arrive as late and move less.
     */
    class SlowPath {
        private var count = 0
        private var switched = false

        /** Whether to switch now. [remote]: a peer or a channel path; the phone is never the host. */
        fun feed(mode: String?, remote: Boolean, held: Double?, targetKbps: Double?, picturesOffered: Boolean): Boolean {
            if (switched || mode != "video" || !remote || targetKbps == null) return false
            count = if (targetKbps <= LOWEST_KBPS && (held ?: 0.0) > HELD_TOO_MUCH) count + 1 else 0
            if (count < 5 || !picturesOffered) return false
            switched = true
            return true
        }

        private companion object {
            const val LOWEST_KBPS = 300.0
            const val HELD_TOO_MUCH = 0.5
        }
    }

    // ------------------------------------------------------------ picture sizes

    /** The widest or tallest picture (a JPEG or a video's SPS) the viewer decodes. */
    const val MAX_SIDE = 16_384

    /** The most pixels a picture may have: 64 MP. */
    const val MAX_PIXELS = 64_000_000L

    /** A picture this size is decoded; one that is empty or past the caps is refused. */
    fun pictureFits(width: Int, height: Int): Boolean =
        width in 1..MAX_SIDE && height in 1..MAX_SIDE && width.toLong() * height <= MAX_PIXELS

    /** The decoder's input buffer for a video of this size: a picture's worth, between 1 MiB and 16 MiB. */
    fun maxInputSize(width: Int, height: Int): Int =
        (width.coerceAtLeast(0).toLong() * height.coerceAtLeast(0)).coerceIn(1L shl 20, 16L shl 20).toInt()

    // ------------------------------------------------------------ recent sessions

    data class RecentRow(val machine: String, val record: DeskRecord)

    /** Every status's recent rows as one list, newest first, at most [limit]; a row seen twice once. */
    fun mergeRecent(lists: List<Pair<String, List<DeskRecord>?>>, limit: Int = 6): List<RecentRow> {
        val seen = HashSet<String>()
        val rows = ArrayList<RecentRow>()
        for ((machine, recent) in lists) {
            for (r in recent ?: emptyList()) if (seen.add("$machine\u0000${r.id}")) rows.add(RecentRow(machine, r))
        }
        return rows.sortedByDescending { it.record.startedAt }.take(limit)
    }

    // ------------------------------------------------------------ keys and text

    /** Whether "lock and disconnect" is offered: the host says it can lock, or an older host runs Linux. */
    fun offersLock(st: DeskStatus?): Boolean = st?.lockable ?: (st?.platform == "linux")

    /** The most text one `text` message carries. */
    const val MAX_TEXT = 2000

    /** Text cut to the host's limit, by code point; [cut] when something was left out. */
    data class Clip(val text: String, val cut: Boolean)

    fun clipText(text: String): Clip {
        val count = text.codePointCount(0, text.length)
        if (count <= MAX_TEXT) return Clip(text, false)
        return Clip(text.substring(0, text.offsetByCodePoints(0, MAX_TEXT)), true)
    }

    // ------------------------------------------------------------ the picture on the stage

    /**
     * The picture's size on a stage: [DeskScale.fit] inside it and never above 1:1, [DeskScale.fill]
     * inside it at any size, [DeskScale.native] at 1:1. Sizes in pixels.
     */
    fun pictureSize(stageW: Float, stageH: Float, picW: Int, picH: Int, scale: DeskScale): Pair<Float, Float> {
        if (picW <= 0 || picH <= 0) return 0f to 0f
        if (scale == DeskScale.native || stageW <= 0f || stageH <= 0f) return picW.toFloat() to picH.toFloat()
        var k = minOf(stageW / picW, stageH / picH)
        if (scale == DeskScale.fit) k = minOf(k, 1f)
        return maxOf(1f, kotlin.math.floor(picW * k)) to maxOf(1f, kotlin.math.floor(picH * k))
    }

    // ------------------------------------------------------------ sources

    /** The kinds of source a host offers (`displays`, `windows`, in this order). */
    fun sourceKinds(st: DeskStatus?): List<String> = listOf("displays", "windows").filter { st?.sources?.contains(it) == true }

    fun sameSource(a: SourceRef?, b: SourceRef): Boolean = a != null && a == b

    /** A display's line in the menu: its pixels as a hint. */
    fun displayHint(d: SourceDisplay): String = when {
        d.pixelWidth > 0 && d.pixelHeight > 0 -> "${d.pixelWidth}×${d.pixelHeight}"
        d.width > 0 && d.height > 0 -> "${d.width}×${d.height}"
        else -> ""
    }

    /** The windows in the menu: those on screen first, then by app; the host's order within. */
    fun sortWindows(ws: List<SourceWindow>): List<SourceWindow> =
        ws.withIndex().sortedWith(compareBy<IndexedValue<SourceWindow>>({ !it.value.onScreen }, { it.value.app.lowercase() }, { it.index })).map { it.value }

    /** A switch the host made by itself, in words for a passing note; null when there is nothing to say. */
    data class SourceWhy(val why: DeskSourceWhy, val detail: String? = null)

    fun sourceReason(reason: String?): SourceWhy? {
        val r = (reason ?: "").trim()
        return when {
            r.isEmpty() || r == "resized" -> null
            r == "window closed" -> SourceWhy(DeskSourceWhy.windowClosed)
            r.startsWith("no window ") -> SourceWhy(DeskSourceWhy.windowGone)
            r.startsWith("no display ") -> SourceWhy(DeskSourceWhy.displayGone)
            else -> SourceWhy(DeskSourceWhy.fellBack, r)
        }
    }

    /**
     * The body of a session's request. A new session asks for the display remembered for the
     * machine; a reconnection or a quality change keeps what the session showed. Only kinds the host offers.
     */
    fun sessionBody(quality: String, st: DeskStatus?, prefs: DeskPrefs, keep: SourceRef? = null): Map<String, Any> {
        val kinds = sourceKinds(st)
        if (keep is SourceRef.Window && "windows" in kinds) return mapOf("quality" to quality, "window" to keep.id)
        if (keep is SourceRef.Display && kinds.isNotEmpty()) return mapOf("quality" to quality, "display" to keep.id)
        if (prefs.display != null && "displays" in kinds) return mapOf("quality" to quality, "display" to prefs.display)
        return mapOf("quality" to quality)
    }

    // ------------------------------------------------------------ numbers

    fun rate(kbps: Double): String =
        if (!kbps.isFinite()) "–" else if (kbps >= 1000) String.format(java.util.Locale.ROOT, "%.1f Mbit/s", kbps / 1000) else "${Nums.text(kbps)} kbit/s"

    /** An encoder element's name as people know it: `x264enc` is x264. */
    fun encoderName(e: String?): String = e?.removeSuffix("enc") ?: ""
}

enum class DeskState { ready, lockedAuto, lockedManual, checking, off, unsupported, down }
enum class DeskTone { ok, warn, idle, bad }
enum class DeskWhere { local, direct, relay, hub }
enum class DeskOs { linux, mac, windows, unknown }
enum class DeskWhy { idle, killed, shutdown, closed, lost, dropped, locked, unlockFailed, lockedByViewer, passWrong, tooLarge, declined, noAnswer, portal, helper, off, unknown }
enum class DeskSourceWhy { windowClosed, windowGone, displayGone, fellBack }
enum class DeskScale { fit, fill, native }

/** How a finger drives the remote pointer ([DeskTouch]). */
enum class DeskPointer { touch, trackpad }

/**
 * One machine's remembered choices, kept on the phone per Space (the panel's `desktop-prefs`):
 * quality, view only, scale, connection info, the display last picked; and the phone's own pointer mode.
 */
data class DeskPrefs(
    val quality: String = "auto",
    val viewOnly: Boolean = false,
    val scale: DeskScale = DeskScale.fit,
    val stats: Boolean = false,
    val display: Long? = null,
    val pointer: DeskPointer = DeskPointer.touch,
) {
    fun toJson(): JSONObject = JSONObject()
        .put("quality", quality)
        .put("viewOnly", viewOnly)
        .put("scale", scale.name)
        .put("stats", stats)
        .put("pointer", pointer.name)
        .also { o -> display?.let { o.put("display", it) } }

    companion object {
        /** One machine's choices out of the stored text, the defaults for anything missing or unreadable. */
        fun load(stored: String?, machine: String): DeskPrefs {
            val p = Json.obj(stored)?.obj(machine) ?: return DeskPrefs()
            return DeskPrefs(
                quality = p.str("quality")?.takeIf { it in DeskRules.QUALITIES } ?: "auto",
                viewOnly = p.bool("viewOnly") ?: false,
                scale = DeskScale.entries.firstOrNull { it.name == p.str("scale") } ?: DeskScale.fit,
                stats = p.bool("stats") ?: false,
                display = p.long("display")?.takeIf { it >= 0 },
                pointer = DeskPointer.entries.firstOrNull { it.name == p.str("pointer") } ?: DeskPointer.touch,
            )
        }

        /** The stored text with one machine's choices replaced; a broken text is replaced. */
        fun save(stored: String?, machine: String, prefs: DeskPrefs): String {
            val all = Json.obj(stored) ?: JSONObject()
            all.put(machine, prefs.toJson())
            return all.toString()
        }
    }
}
