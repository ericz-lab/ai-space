package dev.aispace.android.core

/*
 * The direct path of a remote desktop (docs/desktop.md#the-udp-path): what the phone has to decide about it,
 * without the WebRTC itself (live/DesktopDirectLink.kt).
 */

/** What the host offers: the ICE servers it names, none by default, and whether input may go there too. */
data class DeskDirectOffer(val stun: List<String>, val input: Boolean)

/**
 * Puts the frames of the direct path back together (src/space/desktop/protocol.ts `Reassembler`): a chunk is
 * 4 bytes frame number, 2 bytes chunk index, 2 bytes chunk count, then that part of the frame; big-endian.
 * Chunks come in order but may be missing: a chunk of a later frame abandons the one being built. The frames
 * before the first one came on the socket.
 */
class DeskChunks {
    /** [frame] once it is whole; [lost] how many frames before it never arrived whole. */
    class Push(val frame: ByteArray?, val lost: Int)

    private var num = -1L
    private var parts = arrayOfNulls<ByteArray>(0)
    private var got = 0

    /** The last frame number completed or abandoned. */
    private var last = 0L
    private var begun = false

    fun push(chunk: ByteArray): Push {
        if (chunk.size < HEADER_BYTES) return NOTHING
        fun u(i: Int) = chunk[i].toInt() and 0xFF
        val n = (u(0).toLong() shl 24) or (u(1).toLong() shl 16) or (u(2).toLong() shl 8) or u(3).toLong()
        val index = (u(4) shl 8) or u(5)
        val count = (u(6) shl 8) or u(7)
        if (n <= last || count == 0 || index >= count) return NOTHING
        var lost = 0
        if (n != num) {
            if (begun) lost = (n - last).toInt() - 1
            begun = true
            // The one being built is given up with those that never came.
            last = n - 1
            num = n
            parts = arrayOfNulls(count)
            got = 0
        }
        if (count != parts.size || parts[index] != null) return Push(null, lost)
        parts[index] = chunk.copyOfRange(HEADER_BYTES, chunk.size)
        if (++got < count) return Push(null, lost)
        last = n
        num = -1
        val whole = ByteArray(parts.sumOf { it?.size ?: 0 })
        var at = 0
        for (p in parts) {
            p ?: continue
            p.copyInto(whole, at)
            at += p.size
        }
        parts = arrayOfNulls(0)
        return Push(whole, lost)
    }

    companion object {
        const val HEADER_BYTES = 8
        private val NOTHING = Push(null, 0)
    }
}

/**
 * The frames of a session in order, whichever path brought them: one older than the newest was still on its
 * way on the path just left and is not shown. A video frame that got lost on the direct path breaks the chain:
 * a keyframe is asked for, and again when it is lost itself. Any thread.
 */
class DeskFrameOrder {
    private var newest = 0L

    /** Since when a keyframe is waited for, or last asked for. */
    private var askedAt: Long? = null

    @Synchronized fun fresh(num: Long): Boolean {
        if (num <= newest) return false
        newest = num
        return true
    }

    /** Frames were lost; true when the decoder has to start anew and a keyframe is to be asked for. */
    @Synchronized fun lost(now: Long): Boolean {
        if (askedAt != null) return false
        askedAt = now
        return true
    }

    /** The decoder asked for a keyframe by itself. */
    @Synchronized fun asked(now: Long) {
        askedAt = now
    }

    /** A video frame came; true when the keyframe asked for should have been here by now. */
    @Synchronized fun asksAgain(key: Boolean, now: Long): Boolean {
        val since = askedAt ?: return false
        if (key) {
            askedAt = null
            return false
        }
        if (now - since <= KEY_AGAIN_MS) return false
        askedAt = now
        return true
    }

    companion object {
        const val KEY_AGAIN_MS = 1_000L
    }
}

/**
 * Which path a message of the input takes. It moves to the direct one once nothing is held and no key or press
 * went on the socket lately, so a release cannot overtake its press.
 */
class DeskInputRoute {
    private var direct = false
    private var socketAt: Long? = null

    /** [open]: the frames are on the direct path; [holding]: a key or a button was down before this message. */
    fun goesDirect(open: Boolean, holding: Boolean, now: Long): Boolean {
        if (!open) direct = false
        else if (!direct && !holding && socketAt.let { it == null || now - it > SETTLE_MS }) direct = true
        return direct
    }

    /** The message went on the socket; [idle] for a pointer that only moves, which leaves nothing held. */
    fun wentOnSocket(idle: Boolean, now: Long) {
        direct = false
        if (!idle) socketAt = now
    }

    companion object {
        const val SETTLE_MS = 1_500L
    }
}
