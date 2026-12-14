package dev.aispace.android.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import java.time.Instant

/** src/web/orders/orders-schedule.test.ts, ported (docs/time.md: a time the person says is local to their zone). */
class OrdersScheduleTests {
    private val S = OrdersSchedule

    @Test fun aLocalTimeInAZoneBecomesTheRightInstantAcrossSummerTime() {
        assertEquals("2026-12-08T00:00:00.000Z", S.localToInstant("2026-12-08T09:00", "Asia/Seoul"))
        assertEquals("2026-07-01T13:00:00.000Z", S.localToInstant("2026-07-01T09:00", "America/New_York"))
        assertEquals("2026-12-01T14:00:00.000Z", S.localToInstant("2026-12-01T09:00", "America/New_York"))
        assertEquals("2026-03-08T16:00:00.000Z", S.localToInstant("2026-03-08T12:00", "America/New_York"))
        assertEquals("2026-12-08T09:00", S.instantToLocal("2026-12-08T00:00:00.000Z", "Asia/Seoul"))
        assertThrows(ScheduleError::class.java) { S.localToInstant("2026-02-30T09:00", "UTC") }
        assertThrows(ScheduleError::class.java) { S.localToInstant("tomorrow", "UTC") }
    }

    @Test fun thePresetsBecomeTheSchedulesTheServerTakesAndBack() {
        val z = "Asia/Seoul"
        assertEquals(Schedule.Cron("30 7 * * *", z), S.presetToSchedule(Preset.Daily("07:30"), z))
        assertEquals(Schedule.Cron("0 9 * * 1-5", z), S.presetToSchedule(Preset.Weekdays("09:00"), z))
        assertEquals(Schedule.Cron("0 17 * * 5", z), S.presetToSchedule(Preset.Weekly(5, "17:00"), z))
        assertEquals(Schedule.Every(7_200_000), S.presetToSchedule(Preset.Hours(2), z))
        assertEquals(Schedule.At("2026-12-08T00:00:00.000Z"), S.presetToSchedule(Preset.Once("2026-12-08T09:00"), z))
        assertThrows(ScheduleError::class.java) { S.presetToSchedule(Preset.Hours(0), z) }
        assertThrows(ScheduleError::class.java) { S.presetToSchedule(Preset.Daily("25:00"), z) }
        for (p in listOf(Preset.Daily("07:30"), Preset.Weekdays("09:00"), Preset.Weekly(0, "08:05"), Preset.Hours(6), Preset.Once("2026-12-08T09:00"))) {
            assertEquals(p, S.scheduleToPreset(S.presetToSchedule(p, z), z))
        }
        assertNull(S.scheduleToPreset(Schedule.Cron("*/15 * * * *", z), z))
        assertNull(S.scheduleToPreset(Schedule.Every(900_000), z))
    }

    @Test fun aScheduleInPlainWordsInBothLanguages() {
        val z = "Asia/Seoul"
        assertEquals("Every weekday at 09:00 (Asia/Seoul)", S.words(Schedule.Cron("0 9 * * 1-5", z), "en", z))
        assertEquals("Every Friday at 17:00 (Asia/Seoul)", S.words(Schedule.Cron("0 17 * * 5", z), "en", z))
        assertTrue(S.words(Schedule.Cron("30 7 * * *", z), "zh", z).contains("每天 07:30"))
        assertEquals("每周一 09:00（Asia/Seoul）", S.words(Schedule.Cron("0 9 * * 1", z), "zh", z))
        assertEquals("Every hour", S.words(Schedule.Every(3_600_000), "en", z))
        assertEquals("Every 2 hours", S.words(Schedule.Every(7_200_000), "en", z))
        assertEquals("Every 15 minutes", S.words(Schedule.Every(900_000), "en", z))
        assertEquals("*/15 * * * * (Asia/Seoul)", S.words(Schedule.Cron("*/15 * * * *", z), "en", z))
        assertTrue(S.words(Schedule.At("2026-12-08T00:00:00.000Z"), "en", z).contains("09:00"))
    }

    @Test fun onceDefaultsToTomorrowAtNineWhereThePersonIs() {
        assertEquals("2026-12-09T09:00", S.tomorrowAtNine("Asia/Seoul", Instant.parse("2026-12-07T23:30:00Z")))
        assertEquals("2026-12-08T09:00", S.tomorrowAtNine("UTC", Instant.parse("2026-12-07T23:30:00Z")))
    }

    @Test fun switchingTheFormsKindKeepsTheTimeOfDay() {
        val now = Instant.parse("2026-12-07T23:30:00Z")
        assertEquals(Preset.Weekly(1, "07:30"), S.presetOfKind("weekly", Preset.Daily("07:30"), "UTC", now))
        assertEquals(Preset.Hours(2), S.presetOfKind("hours", Preset.Daily("07:30"), "UTC", now))
        assertEquals(Preset.Once("2026-12-08T09:00"), S.presetOfKind("once", Preset.Hours(3), "UTC", now))
        val json = Schedule.Cron("0 9 * * 1-5", "UTC").json()
        assertEquals(listOf("cron", "0 9 * * 1-5", "UTC"), listOf(json.str("kind"), json.str("expr"), json.str("tz")))
        assertEquals(Schedule.Every(7_200_000, 5), Schedule.from(Schedule.Every(7_200_000, 5).json()))
    }
}
