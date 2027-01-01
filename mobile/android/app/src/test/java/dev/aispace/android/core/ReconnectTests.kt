package dev.aispace.android.core

import org.junit.Assert.assertEquals
import org.junit.Test

class ReconnectTests {
    @Test fun theLastWaitGoesOn() {
        val b = Backoff(1, 2, 4)
        assertEquals(listOf(1L, 2L, 4L, 4L), List(4) { b.next() })
        b.reset()
        assertEquals(1L, b.next())
    }

    @Test fun aPageIsTriedAgainSlower() {
        val b = Backoff.page()
        assertEquals(listOf(3L, 5L, 10L, 20L, 30L, 30L), List(6) { b.next() / 1000 })
        assertEquals(6, b.tries)
        b.reset()
        assertEquals(0, b.tries)
    }

    @Test fun aDesktopIsTriedForAsLongAsItIsOnShow() {
        val b = Backoff.desktop()
        assertEquals(listOf(1L, 2L, 4L, 8L, 15L, 15L, 15L), List(7) { b.next() / 1000 })
    }

    @Test fun silenceIsAskedAboutAndThenBelieved() {
        val s = Silence(ask = 5_000, dead = 10_000, now = 0)
        val said = (1_000L..10_000L step 1_000).map { s.look(it) }
        assertEquals(5, said.indexOf(Silence.Verdict.Ask) + 1)
        assertEquals(1, said.count { it == Silence.Verdict.Ask })
        assertEquals(Silence.Verdict.Dead, said.last())
        s.hear(10_500)
        assertEquals(Silence.Verdict.Fine, s.look(11_000))
    }

    @Test fun whoSleptHasNotListened() {
        val s = Silence(ask = 5_000, dead = 10_000, now = 0)
        s.look(1_000)
        // A look five minutes late asks before it believes anything, and then waits three seconds only.
        assertEquals(Silence.Verdict.Ask, s.look(300_000))
        assertEquals(Silence.Verdict.Fine, s.look(302_000))
        assertEquals(Silence.Verdict.Dead, s.look(303_000))
    }
}
