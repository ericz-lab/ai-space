package dev.aispace.android.core

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Test
import java.time.Instant

/** Numbers from the host or the Space made whole: never a throw, never a wrap. */
class NumsTests {
    @Test fun wholeNumbersFromAnyDouble() {
        assertEquals(3, Nums.int(2.5))
        assertEquals(-2, Nums.int(-2.5))
        assertNull(Nums.int(Double.NaN))
        assertNull(Nums.int(Double.POSITIVE_INFINITY))
        assertNull(Nums.int(null))
        assertEquals(Int.MAX_VALUE, Nums.int(1e12))
        assertEquals(Int.MIN_VALUE, Nums.int(-1e12))
        assertEquals(Nums.MAX_SAFE, Nums.long(1e300))
        assertEquals(7, Nums.int(Double.NaN, 7))
        assertEquals("–", Nums.text(Double.NaN))
        assertEquals("42", Nums.text(41.6))
        // Math.round(1e12).toInt() wraps to a negative number; this does not.
        assertEquals(Int.MAX_VALUE, Nums.int(1e12))
    }

    @Test fun aJsonFigurePastADoubleIsNoFigure() {
        val o = JSONObject("""{"fps":1e999,"kbps":12.5}""")
        assertNull(o.dbl("fps"))
        assertEquals(12.5, o.dbl("kbps")!!, 0.0)
    }

    @Test fun serverFiguresReadSafelyWhereTheyBecomeWhole() {
        // A download whose received count runs past its total, or overflows, stays within 0..100.
        assertEquals(100, StoreProgress("a", "install", "download", received = Long.MAX_VALUE, total = 1).percent)
        assertEquals(0, StoreProgress("a", "install", "download", received = -5, total = 10).percent)
        assertEquals("–", StatusWords.duration(Double.NaN, "en"))
        assertEquals("–", StatusWords.duration(Double.POSITIVE_INFINITY, "en"))
        assertEquals("–", HubFormat.duration(Double.NaN))
        assertEquals("–", HubFormat.count(Double.NaN))
        assertEquals("–", DeskRules.rate(Double.NaN))
        assertEquals("12 kbit/s", DeskRules.rate(12.4))
        assertEquals(Instant.EPOCH, Times.fromMillis(Double.NaN))
        assertNotNull(Times.fromMillis(1e300))
    }

    @Test fun anInstantPastWhatMillisecondsCountIsNotRead() {
        // toEpochMilli would throw on it, in Orders' times and every relative time.
        assertNull(ISO8601.parse("+999999999-12-31T00:00:00Z"))
        assertNull(OrdersRules.shortAgo("+999999999-12-31T00:00:00Z", "en").takeIf { it.isNotEmpty() })
        assertEquals(Instant.parse("2026-12-08T00:00:00Z"), ISO8601.parse("2026-12-08T00:00:00Z"))
    }
}
