package dev.aispace.android.core

/** The waits between two tries of the same thing, in milliseconds, the last one again and again. */
class Backoff(private vararg val waits: Long) {
    /** How many waits were asked for since it was made or [reset]. */
    var tries = 0
        private set

    /** How long to wait before the next try. */
    fun next(): Long = waits[minOf(tries++, waits.lastIndex)]

    fun reset() {
        tries = 0
    }

    companion object {
        /** A shell whose connection broke; the iPhone client's. */
        fun live() = Backoff(300, 1_000, 2_000, 4_000, 8_000, 15_000)

        /** A page that did not load, tried again by itself; the iPhone client's. */
        fun page() = Backoff(3_000, 5_000, 10_000, 20_000, 30_000)

        /** The question whether the page that is there is answered; the iPhone client's. */
        fun check() = Backoff(1_000, 2_000, 4_000, 8_000, 15_000)

        /** A desktop, inside the 30 s its host waits before it locks a screen it unlocked; the iPhone client's. */
        fun desktop() = Backoff(1_000, 2_000, 4_000, 8_000, 15_000)
    }
}

/**
 * Whether anybody is still at the other end of a connection. A dead one says nothing at all: after [ask]
 * without a word a question is due, after [dead] the connection is given up. Times are milliseconds of one
 * clock that goes on while the phone sleeps.
 */
class Silence(private val ask: Long, private val dead: Long, now: Long) {
    enum class Verdict { Fine, Ask, Dead }

    /** When something was last heard. */
    var heard = now
        private set
    private var asked: Long? = null
    private var deadline = now + dead
    private var looked = now

    fun hear(now: Long) {
        heard = now
        asked = null
        deadline = now + dead
    }

    /** Asks at once and waits a short time only: the question itself is the caller's to send. */
    fun suspect(now: Long) {
        looked = now
        asked = now
        deadline = now + PROBE
    }

    /** One look, about every second. */
    fun look(now: Long): Verdict {
        val slept = now - looked > NAP
        looked = now
        return when {
            slept -> Verdict.Ask.also { suspect(now) }
            now >= deadline -> Verdict.Dead
            now - (asked ?: heard) >= ask -> Verdict.Ask.also { asked = now }
            else -> Verdict.Fine
        }
    }

    companion object {
        /** An app that slept has not listened: a look this much late says that it did. */
        private const val NAP = 3_000L
        /** The time for an answer to a question asked because something happened (the app is back, the network changed). */
        private const val PROBE = 3_000L
    }
}
