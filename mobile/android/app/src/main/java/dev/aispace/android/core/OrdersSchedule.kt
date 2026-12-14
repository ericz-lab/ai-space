package dev.aispace.android.core

import org.json.JSONObject
import java.time.Instant
import java.time.LocalDate
import java.time.LocalDateTime
import java.time.ZoneId
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter
import java.time.format.DateTimeParseException
import java.time.format.ResolverStyle
import java.util.Locale
import java.util.TimeZone

/**
 * A scheduled order's schedule, the scheduler's type (docs/orders.md#scheduled-orders), held to
 * docs/time.md: a cron carries its IANA zone, an `at` is a UTC instant, an `every` is milliseconds.
 */
sealed class Schedule {
    data class Cron(val expr: String, val tz: String? = null) : Schedule()
    data class At(val at: String) : Schedule()
    data class Every(val everyMs: Long, val anchorMs: Long? = null) : Schedule()

    fun json(): JSONObject = when (this) {
        is Cron -> JSONObject().put("kind", "cron").put("expr", expr).also { o -> tz?.let { o.put("tz", it) } }
        is At -> JSONObject().put("kind", "at").put("at", at)
        is Every -> JSONObject().put("kind", "every").put("everyMs", everyMs).also { o -> anchorMs?.let { o.put("anchorMs", it) } }
    }

    companion object {
        fun from(o: JSONObject): Schedule? = when (o.str("kind")) {
            "cron" -> o.str("expr")?.let { Cron(it, o.str("tz")) }
            "at" -> o.str("at")?.let { At(it) }
            "every" -> o.long("everyMs")?.let { Every(it, o.long("anchorMs")) }
            else -> null
        }
    }
}

/** The form's cadences. `time` is `HH:MM` local to the zone; `local` is `YYYY-MM-DDTHH:MM` in it. */
sealed class Preset {
    data class Daily(val time: String) : Preset()
    data class Weekdays(val time: String) : Preset()
    /** [day] 0 is Sunday. */
    data class Weekly(val day: Int, val time: String) : Preset()
    data class Hours(val n: Int) : Preset()
    data class Once(val local: String) : Preset()

    val kind: String get() = when (this) {
        is Daily -> "daily"
        is Weekdays -> "weekdays"
        is Weekly -> "weekly"
        is Hours -> "hours"
        is Once -> "once"
    }

    /** The time of day, for the presets that have one. */
    val timeOfDay: String? get() = when (this) {
        is Daily -> time
        is Weekdays -> time
        is Weekly -> time
        else -> null
    }
}

/** A cadence or a date the form cannot use, with why. */
class ScheduleError(message: String) : Exception(message)

/**
 * Scheduled orders on the page (src/web/orders/orders-schedule.ts): the form's presets to the server's
 * schedule and back, local times in a zone to instants and back, and a schedule in plain words.
 */
object OrdersSchedule {
    val PRESET_KINDS = listOf("daily", "weekdays", "weekly", "hours", "once")

    /** A preset for a new schedule: every weekday at 09:00. */
    val DEFAULT_PRESET: Preset = Preset.Weekdays("09:00")

    private const val HOUR = 3_600_000L
    private val TIME = Regex("^([01]\\d|2[0-3]):([0-5]\\d)$")
    private val LOCAL = Regex("^(\\d{4})-(\\d{2})-(\\d{2})T(\\d{2}):(\\d{2})$")
    private val CRON = Regex("^(\\d{1,2}) (\\d{1,2}) \\* \\* (\\*|1-5|[0-6])$")
    private val instantFormat = DateTimeFormatter.ofPattern("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'").withZone(ZoneOffset.UTC)
    private val localFormat = DateTimeFormatter.ofPattern("uuuu-MM-dd'T'HH:mm").withResolverStyle(ResolverStyle.STRICT)

    /** The phone's IANA zone, or UTC when it gives none. */
    fun deviceZone(): String = TimeZone.getDefault().id?.takeIf { it.isNotEmpty() } ?: "UTC"

    private fun zone(id: String): ZoneId = try { ZoneId.of(id) } catch (_: Exception) { ZoneOffset.UTC }

    private fun hm(time: String): Pair<Int, Int> {
        val m = TIME.matchEntire(time) ?: throw ScheduleError("a time is HH:MM, not \"$time\"")
        return m.groupValues[1].toInt() to m.groupValues[2].toInt()
    }

    /** A local `YYYY-MM-DDTHH:MM` in [zoneId] as a UTC instant (ISO, `Z`); throws on a date the calendar lacks. */
    fun localToInstant(local: String, zoneId: String): String {
        if (!LOCAL.matches(local)) throw ScheduleError("a date and time is needed")
        val ldt = try {
            LocalDateTime.parse(local, localFormat)
        } catch (e: DateTimeParseException) {
            throw ScheduleError("$local is not a real date")
        }
        return instantFormat.format(ldt.atZone(zone(zoneId)).toInstant())
    }

    /** A UTC instant as a local `YYYY-MM-DDTHH:MM` in [zoneId]. */
    fun instantToLocal(iso: String, zoneId: String): String {
        val instant = ISO8601.parse(iso) ?: return ""
        return DateTimeFormatter.ofPattern("yyyy-MM-dd'T'HH:mm").format(instant.atZone(zone(zoneId)))
    }

    /** A preset as the schedule the server takes. */
    fun presetToSchedule(p: Preset, zoneId: String): Schedule = when (p) {
        is Preset.Hours -> {
            if (p.n < 1 || p.n > 168) throw ScheduleError("every 1 to 168 hours")
            Schedule.Every(p.n * HOUR)
        }
        is Preset.Once -> Schedule.At(localToInstant(p.local, zoneId))
        is Preset.Daily -> hm(p.time).let { (h, m) -> Schedule.Cron("$m $h * * *", zoneId) }
        is Preset.Weekdays -> hm(p.time).let { (h, m) -> Schedule.Cron("$m $h * * 1-5", zoneId) }
        is Preset.Weekly -> {
            val (h, m) = hm(p.time)
            if (p.day !in 0..6) throw ScheduleError("a day of the week is 0 (Sunday) to 6")
            Schedule.Cron("$m $h * * ${p.day}", zoneId)
        }
    }

    private fun pad(n: Int) = n.toString().padStart(2, '0')

    /** A schedule as one of the presets, for the form; null for one the presets cannot say (a cron of another shape). */
    fun scheduleToPreset(s: Schedule, zoneId: String): Preset? = when (s) {
        is Schedule.Every -> if (s.everyMs % HOUR == 0L && s.everyMs >= HOUR) Preset.Hours((s.everyMs / HOUR).toInt()) else null
        is Schedule.At -> Preset.Once(instantToLocal(s.at, zoneId))
        is Schedule.Cron -> {
            val m = CRON.matchEntire(s.expr.trim())
            if (m == null) null else {
                val time = "${pad(m.groupValues[2].toInt())}:${pad(m.groupValues[1].toInt())}"
                if (!TIME.matches(time)) null else when (m.groupValues[3]) {
                    "*" -> Preset.Daily(time)
                    "1-5" -> Preset.Weekdays(time)
                    else -> Preset.Weekly(m.groupValues[3].toInt(), time)
                }
            }
        }
    }

    /** A weekday's name, 0 Sunday. */
    fun dayName(day: Int, lang: String = Lang.current): String =
        OrdersText.get(lang, "orders.sched.day${((day % 7) + 7) % 7}")

    /** A date and time in the language's words, in [zoneId] (the device's when null). */
    fun zonedDateTime(iso: String, lang: String = Lang.current, zoneId: String? = null): String {
        val instant = ISO8601.parse(iso) ?: return iso
        val z = zoneId?.let { zone(it) } ?: ZoneId.systemDefault()
        val f = if (lang == "zh") DateTimeFormatter.ofPattern("yyyy年M月d日EEE HH:mm", Locale.CHINA)
        else DateTimeFormatter.ofPattern("EEE, MMM d, yyyy, HH:mm", Locale.ENGLISH)
        return f.format(instant.atZone(z))
    }

    /**
     * A schedule in plain words: "Every weekday at 09:00 (Asia/Seoul)", "每周一 09:00（Asia/Seoul）",
     * "Every 2 hours", "Once, …". A cron the presets do not cover is shown as it is, with its zone.
     */
    fun words(s: Schedule, lang: String = Lang.current, zoneId: String = deviceZone()): String {
        fun withZone(text: String, tz: String?) = if (tz != null) OrdersText.get(lang, "orders.sched.inZone", "text" to text, "zone" to tz) else text
        return when (s) {
            is Schedule.Every -> when {
                s.everyMs % HOUR == 0L && s.everyMs == HOUR -> OrdersText.get(lang, "orders.sched.everyHour")
                s.everyMs % HOUR == 0L -> OrdersText.get(lang, "orders.sched.everyHours", "n" to (s.everyMs / HOUR).toString())
                else -> OrdersText.get(lang, "orders.sched.everyMinutes", "n" to Math.round(s.everyMs / 60_000.0).toString())
            }
            is Schedule.At -> withZone(OrdersText.get(lang, "orders.sched.onceOn", "when" to zonedDateTime(s.at, lang, zoneId)), zoneId)
            is Schedule.Cron -> {
                val p = scheduleToPreset(s, s.tz ?: zoneId)
                val text = when (p) {
                    is Preset.Daily -> OrdersText.get(lang, "orders.sched.dailyAt", "time" to p.time)
                    is Preset.Weekdays -> OrdersText.get(lang, "orders.sched.weekdaysAt", "time" to p.time)
                    is Preset.Weekly -> OrdersText.get(lang, "orders.sched.weeklyAt", "day" to dayName(p.day, lang), "time" to p.time)
                    else -> null
                }
                withZone(text ?: s.expr, s.tz)
            }
        }
    }

    /** The `once` preset's default: tomorrow at 09:00 local to the zone. */
    fun tomorrowAtNine(zoneId: String, now: Instant = Instant.now()): String {
        val today = LocalDate.parse(instantToLocal(instantFormat.format(now), zoneId).substring(0, 10))
        return "${today.plusDays(1)}T09:00"
    }

    /** A preset of the kind the form switched to, keeping the time of day it had. */
    fun presetOfKind(kind: String, from: Preset, zoneId: String, now: Instant = Instant.now()): Preset {
        val time = from.timeOfDay ?: "09:00"
        return when (kind) {
            "hours" -> Preset.Hours(2)
            "once" -> Preset.Once(tomorrowAtNine(zoneId, now))
            "weekly" -> Preset.Weekly(1, time)
            "daily" -> Preset.Daily(time)
            else -> Preset.Weekdays(time)
        }
    }
}
