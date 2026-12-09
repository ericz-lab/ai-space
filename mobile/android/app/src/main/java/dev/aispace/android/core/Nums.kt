package dev.aispace.android.core

import java.time.Instant

/**
 * A number from the host or the Space made whole, safely: a server's figure (an fps, a delay, a
 * size, a count, a time) may be NaN, infinite or past what an Int or a Long holds. `roundToInt()`
 * throws on NaN and `Math.round(d).toInt()` wraps past an Int; these never throw and never wrap.
 */
object Nums {
    /** The largest whole number a Double holds exactly (2^53 - 1), the JavaScript `MAX_SAFE_INTEGER`. */
    const val MAX_SAFE: Long = 9_007_199_254_740_991L

    /** [d] rounded to the nearest whole number (half up, as `Math.round`), held to Int's range; null when NaN or infinite. */
    fun int(d: Double?): Int? {
        val l = long(d) ?: return null
        return l.coerceIn(Int.MIN_VALUE.toLong(), Int.MAX_VALUE.toLong()).toInt()
    }

    /** [d] rounded as [int], held to ±[MAX_SAFE]; null when NaN or infinite. */
    fun long(d: Double?): Long? {
        if (d == null || !d.isFinite()) return null
        return Math.round(d.coerceIn(-MAX_SAFE.toDouble(), MAX_SAFE.toDouble()))
    }

    /** [d] cut toward zero (a count's whole part), held to ±[MAX_SAFE]; null when NaN or infinite. */
    fun whole(d: Double?): Long? {
        if (d == null || !d.isFinite()) return null
        return d.coerceIn(-MAX_SAFE.toDouble(), MAX_SAFE.toDouble()).toLong()
    }

    /** As [int], with [fallback] for NaN or infinite. */
    fun int(d: Double?, fallback: Int): Int = int(d) ?: fallback

    /** As [long], with [fallback] for NaN or infinite. */
    fun long(d: Double?, fallback: Long): Long = long(d) ?: fallback

    /** A whole figure as words: [int]'s value, or a dash when there is none. */
    fun text(d: Double?): String = long(d)?.toString() ?: "–"

    /**
     * Whether an instant is one a JavaScript `Date` can hold (±8.64e15 ms, about ±273,000 years,
     * what the Space and the panel can mean): `toEpochMilli` cannot overflow on it, nor can the
     * milliseconds between two such instants.
     */
    fun millisFit(i: Instant): Boolean = i.epochSecond in -MAX_DATE_SECONDS..MAX_DATE_SECONDS

    private const val MAX_DATE_SECONDS = 8_640_000_000_000L
}
