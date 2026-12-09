package dev.aispace.android.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.time.Instant

/** The Shortcuts page's rules and the command box's model interpretation (interpret.ts, Shortcuts.tsx). */
class ShortcutsTests {
    private val create = Hub.decode(OmniboxTests.ACTION, ShortcutAction)
    private val weather = Hub.decode(
        """{"id":"weather","title":"Weather","description":"Today's forecast","effect":"read","available":true,"builtin":true,"keywords":["rain"],"inputs":[],
            "i18n":{"zh":{"title":"天气","keywords":["下雨"]}}}""",
        ShortcutAction,
    )
    private val off = Hub.decode("""{"id":"off","title":"Unavailable","effect":"read","available":false,"reason":"no key","inputs":[]}""", ShortcutAction)

    @Test fun countsUnitsAsAPersonDoes() {
        assertEquals(4, ShortcutRules.countUnits("remind me at 15:30"))
        assertEquals(6, ShortcutRules.countUnits("明天下午开会"))
        assertEquals(5, ShortcutRules.countUnits("明天 meeting 开会"))
        assertEquals(0, ShortcutRules.countUnits(" ,. "))
    }

    @Test fun asksTheModelOnlyForALongerSentence() {
        assertTrue(ShortcutRules.wantsInterpretation("add a todo for tomorrow"))
        assertFalse(ShortcutRules.wantsInterpretation("weather today please"))
        assertTrue(ShortcutRules.wantsInterpretation("明天下午三点开会"))
        assertFalse(ShortcutRules.wantsInterpretation("明天开会"))
        assertFalse(ShortcutRules.wantsInterpretation("12 + 34 * 56 - 78 / 9"))
        assertFalse(ShortcutRules.wantsInterpretation("100 USD to CNY"))
        assertFalse(ShortcutRules.wantsInterpretation("100美元换人民币"))
        assertTrue(ShortcutRules.looksArithmetic("(1+2)×3"))
        assertFalse(ShortcutRules.looksArithmetic("-12"))
        assertTrue(ShortcutRules.isConversion("$100 in eur"))
        assertFalse(ShortcutRules.isConversion("100 usd to usd"))
    }

    @Test fun listsTheActionsThatCanRunForASearch() {
        val all = listOf(create, weather, off)
        assertEquals(listOf("todo/create", "weather"), ShortcutRules.shown(all, "", "en").map { it.id })
        assertEquals(listOf("weather"), ShortcutRules.shown(all, "RAIN", "en").map { it.id })
        assertEquals(listOf("weather"), ShortcutRules.shown(all, "下雨", "en").map { it.id })
        assertEquals(listOf("todo/create"), ShortcutRules.shown(all, "待办", "en").map { it.id })
        assertTrue(ShortcutRules.shown(all, "unavailable", "en").isEmpty())
    }

    @Test fun aRunsLineRetryAndPolling() {
        val run = Hub.decode(
            """{"id":3,"title":"Create todo","status":"error","effect":"write","action":"todo/create","peer":"seoul","createdAt":1765152000000,
                "args":{"title":"Report","date":"tomorrow","n":null},"timezone":"Asia/Shanghai","error":"down"}""",
            ShortcutRun,
        )
        assertEquals(Instant.ofEpochMilli(1765152000000).toString(), run.createdAt)
        assertEquals(setOf("Report", "tomorrow"), ShortcutRules.summary(run).split(" · ").toSet())
        assertEquals(create, ShortcutRules.actionOf(run, listOf(weather, create)))
        assertNull(ShortcutRules.actionOf(run.copy(peer = null), listOf(create)))
        assertTrue(ShortcutRules.retryable(run, create))
        assertFalse(ShortcutRules.retryable(run.copy(effect = "run"), null))
        assertFalse(ShortcutRules.retryable(run.copy(status = "unknown"), create))
        assertTrue(ShortcutRules.retryable(run.copy(status = "unknown"), create.copy(idempotent = true)))
        assertFalse(ShortcutRules.retryable(run.copy(status = "ok"), create))
        assertEquals(ShortcutRules.IDLE_POLL_MS, ShortcutRules.pollDelay(listOf(run)))
        assertEquals(ShortcutRules.RUNNING_POLL_MS, ShortcutRules.pollDelay(listOf(run, run.copy(status = "running"))))
        val task = run.copy(result = Hub.decode("""{"kind":"task","task":"nightly-report","status":"running","runId":9}""", ShortcutResult))
        assertEquals("nightly-report", ShortcutRules.summary(task))
    }

    @Test fun readsTheModelsSuggestion() {
        val guess = ShortcutGuess.of(
            """{"ok":true,"interpretation":{"kind":"action","key":"model:seoul:todo/create","action":${OmniboxTests.ACTION},"args":{"title":"Report","kind":"work"}}}""",
        ) as ShortcutGuess.Action
        assertEquals("model:seoul:todo/create", guess.key)
        assertEquals(setOf("Title" to "Report", "Kind" to "Work"), ShortcutRules.filled(guess, "en").toSet())
        assertTrue(ShortcutRules.filled(guess, "zh").any { it == "标题" to "Report" })
        val agent = ShortcutGuess.of("""{"ok":true,"interpretation":{"kind":"agent","intent":{"id":"news","title":"News","agent":"news/curator","available":true}}}""")
        assertEquals("news", (agent as ShortcutGuess.Agent).intent.id)
        assertNull(ShortcutGuess.of("""{"ok":true,"skipped":true,"interpretation":null}"""))
        assertNull(ShortcutGuess.of("""{"ok":false,"error":"no model"}"""))
        assertNull(ShortcutGuess.of("not json"))
        val body = ShortcutRules.interpretBody("add a todo", "Asia/Seoul")
        assertEquals("add a todo", body.getString("text"))
        assertEquals("Asia/Seoul", body.getString("timezone"))
    }

    @Test fun relativeDatesAndPeriodsReadInTheRunsZone() {
        // Monday 2026-12-07, 23:30 in Seoul (14:30 UTC); still Monday afternoon in UTC.
        val now = Instant.parse("2026-12-07T14:30:00Z")
        assertEquals("2026-12-08", ShortcutDates.resolved("date", "tomorrow", "Asia/Seoul", now))
        assertEquals("2026-12-06", ShortcutDates.resolved("date", "yesterday", "UTC", now))
        assertEquals("", ShortcutDates.resolved("date", "2026-12-25", "UTC", now))
        assertEquals("2026-12-07 – 2026-12-13", ShortcutDates.resolved("period", "this-week", "Asia/Seoul", now))
        assertEquals("2026-12-14 – 2026-12-20", ShortcutDates.resolved("period", "next-week", "Asia/Seoul", now))
        assertEquals("2026-12-01 – 2026-12-31", ShortcutDates.resolved("period", "this-month", "UTC", now))
        assertEquals("2026-12-01 – 2026-12-07", ShortcutDates.resolved("period", "last-7-days", "UTC", now))
        assertEquals("2026-12-08", ShortcutDates.resolved("period", "today", "Pacific/Kiritimati", now))
        assertEquals("", ShortcutDates.resolved("period", "tomorrow", "Not/AZone", now))
    }
}
