package dev.aispace.android.core

import org.json.JSONObject
import java.util.Locale

/*
 * The Shortcuts page (src/web/Shortcuts.tsx, ActionRunner.tsx) and the command box's model
 * interpretation (docs/shortcuts.md#model-interpretation, src/space/shortcuts/interpret.ts), as the
 * phone reads them: which actions the page lists for a search, a run's line, what a run offers,
 * and when a sentence is long enough to be shown to the model.
 */

/**
 * The basic-tier model's reading of a longer sentence (`POST /api/shortcuts/interpret`): one action
 * with its form filled, or one agent intent. A suggestion only: nothing runs by itself.
 */
sealed class ShortcutGuess {
    data class Action(val key: String, val action: ShortcutAction, val args: Map<String, JSONValue>) : ShortcutGuess()
    data class Agent(val intent: ShortcutAgentIntent) : ShortcutGuess()

    companion object {
        /** The answer's `interpretation`; null for none, a skipped or a failed reading. */
        fun of(answer: String): ShortcutGuess? {
            val o = Json.obj(answer) ?: return null
            if (o.bool("ok") == false) return null
            val i = o.obj("interpretation") ?: return null
            return when (i.str("kind")) {
                "action" -> {
                    val action = i.obj("action")?.let { ShortcutAction.from(it) } ?: return null
                    Action(i.str("key") ?: "model:${action.key}", action, i.obj("args")?.let { JSONValue.fieldsOf(it) } ?: emptyMap())
                }
                "agent" -> i.obj("intent")?.let { ShortcutAgentIntent.from(it) }?.let { Agent(it) }
                else -> null
            }
        }
    }
}

object ShortcutRules {
    /** Interpretation starts at this many units: six for Chinese or mixed text, four for English alone. */
    const val MIN_UNITS = 6
    const val MIN_WORDS_LATIN = 4

    /** The model is asked only after a longer pause than the resolver (Omnibox.tsx `GUESS_DELAY_MS`). */
    const val GUESS_DELAY_MS = 600L

    /** Running runs are followed every 2 s on the page, the list read every 15 s otherwise. */
    const val RUNNING_POLL_MS = 2_000L
    const val IDLE_POLL_MS = 15_000L

    private val units = Regex("(?:\\d+(?:[.,:]\\d+)*|[\\p{IsLatin}'-])+|[\\p{L}\\p{M}]")
    private val nonLatinLetter = Regex("(?!\\p{IsLatin})\\p{L}")

    /**
     * How long the text is, as a person counts it: a run of Latin letters and digits (`meeting`,
     * `2026`, `15:30`, `12pm`) is one unit, any other letter (a Chinese character) is one; spaces and
     * punctuation do not count (interpret.ts `countUnits`).
     */
    fun countUnits(text: String): Int = units.findAll(text).count()

    /**
     * Whether the text is worth a model call: long enough, and not arithmetic or a conversion the box
     * already answers. The Space applies the same rule and answers `skipped` when it disagrees.
     */
    fun wantsInterpretation(text: String): Boolean {
        val q = text.trim()
        val latinOnly = !nonLatinLetter.containsMatchIn(q)
        return countUnits(q) >= (if (latinOnly) MIN_WORDS_LATIN else MIN_UNITS) && !looksArithmetic(q) && !isConversion(q)
    }

    /** Text the calculator takes: digits and operators only, with an operator (calc.ts `isExpression`, its shape). */
    fun looksArithmetic(text: String): Boolean {
        val src = text.trim().map { c -> if (c in '０'..'９') (c - 0xfee0) else c }.joinToString("")
        if (src.isEmpty() || !src.any { it.isDigit() }) return false
        if (!src.all { it.isDigit() || it in " .,+-*/^%×÷()（）" }) return false
        return src.trimStart('-', '+').any { it in "+-*/^%×÷(" }
    }

    private val currencyNames = listOf(
        "美元", "美金", "刀", "人民币", "元", "块", "rmb", "港币", "港元", "港纸", "欧元", "日元", "日币", "韩元", "韩币", "英镑",
        "澳元", "加元", "新加坡元", "新币", "瑞郎", "台币", "新台币", "$", "¥", "￥", "€", "£", "₩",
    )
    private val conversion: Regex by lazy {
        val names = currencyNames.sortedByDescending { it.length }.joinToString("|") { Regex.escape(it) }
        val cur = "(?:[A-Za-z]{3}|$names)"
        Regex("^($cur)?\\s*(\\d[\\d,]*(?:\\.\\d+)?)\\s*($cur)?\\s*(?:to|in|into|=|->|→|换成|换|兑换成|兑换|兑|转|等于多少|是多少)?\\s*($cur)\\s*[?？]?$", RegexOption.IGNORE_CASE)
    }

    /** "100 USD to CNY", "100美元换人民币": a conversion the box answers itself (resolve.ts `parseConversion`, its shape). */
    fun isConversion(text: String): Boolean {
        val m = conversion.find(text.trim().replace('，', ',')) ?: return false
        val from = m.groupValues[1].ifEmpty { m.groupValues[3] }
        return from.isNotEmpty() && !(m.groupValues[1].isNotEmpty() && m.groupValues[3].isNotEmpty()) &&
            !from.equals(m.groupValues[4], ignoreCase = true)
    }

    /**
     * The actions the page lists for a search: the ones that can run, whose title, description, app,
     * keywords or a translation's title or keywords hold the text (Shortcuts.tsx).
     */
    fun shown(actions: List<ShortcutAction>, query: String, lang: String = Lang.current): List<ShortcutAction> {
        val needle = query.trim().lowercase(Locale.ROOT)
        return actions.filter { a ->
            a.available && (needle.isEmpty() || words(a, lang).any { it.lowercase(Locale.ROOT).contains(needle) })
        }
    }

    private fun words(a: ShortcutAction, lang: String): List<String> =
        listOfNotNull(a.displayTitle(lang), a.displayDescription(lang), a.title, a.app) + a.keywords +
            (a.i18n ?: emptyMap()).values.flatMap { listOfNotNull(it.title) + (it.keywords ?: emptyList()) }

    /** The action a run was made by, on the same machine. */
    fun actionOf(run: ShortcutRun, actions: List<ShortcutAction>): ShortcutAction? =
        actions.firstOrNull { it.id == run.action && (it.peer ?: "") == (run.peer ?: "") }

    /** A run's arguments on one line, as typed; a task's name for a task run. */
    fun summary(run: ShortcutRun): String {
        if (run.result?.kind == "task") run.result.task?.let { return it }
        return run.args.values.map { it.compact }.filter { it.isNotEmpty() && it != "null" }.joinToString(" · ").take(80)
    }

    /** Retry is offered for a failed read or write, and for an uncertain write to a provider that takes a repeat. */
    fun retryable(run: ShortcutRun, action: ShortcutAction?): Boolean = when (run.status) {
        "error" -> run.effect != "run"
        "unknown" -> action?.idempotent == true
        else -> false
    }

    /** The run list is read again sooner while a run is under way. */
    fun pollDelay(runs: List<ShortcutRun>): Long = if (runs.any { it.status == "running" }) RUNNING_POLL_MS else IDLE_POLL_MS

    /** What the model filled in, as the row shows it: "Title: Report · Date: tomorrow". */
    fun filled(guess: ShortcutGuess.Action, lang: String = Lang.current): List<Pair<String, String>> =
        guess.args.mapNotNull { (name, value) ->
            val input = guess.action.inputs.firstOrNull { it.name == name } ?: return@mapNotNull null
            val text = value.compact
            val shown = input.options?.firstOrNull { it.value == text }?.let { guess.action.optionLabel(it, lang) } ?: text
            guess.action.label(input, lang) to shown
        }

    /** `POST /api/shortcuts/interpret`'s body. */
    fun interpretBody(text: String, timezone: String): JSONObject = JSONObject().put("text", text).put("timezone", timezone)
}

/**
 * How a relative date or period reads in the operator's zone, shown under its field before the run
 * (ActionRunner.tsx `Resolved`, src/space/shortcuts/time.ts). The Space resolves it again when it runs.
 */
object ShortcutDates {
    /** The periods a period input offers, in the panel's order (types.ts `PERIODS`). */
    val periods = listOf("today", "tomorrow", "this-week", "next-week", "this-month", "last-7-days")

    /** The value as a date or a range in [zone] at [now]; empty when it is already plain or not one. */
    fun resolved(type: String, value: String, zone: String, now: java.time.Instant = java.time.Instant.now()): String {
        if (value.isEmpty()) return ""
        val today = try { now.atZone(java.time.ZoneId.of(zone)).toLocalDate() } catch (e: Exception) { return "" }
        return when (type) {
            "date" -> when (value) {
                "today" -> today.toString()
                "tomorrow" -> today.plusDays(1).toString()
                "yesterday" -> today.minusDays(1).toString()
                else -> ""
            }
            "period" -> {
                val range: Pair<java.time.LocalDate, java.time.LocalDate> = when (value) {
                    "today" -> today to today
                    "tomorrow" -> today.plusDays(1) to today.plusDays(1)
                    "this-week" -> today.minusDays((today.dayOfWeek.value - 1).toLong()).let { it to it.plusDays(6) }
                    "next-week" -> today.plusDays((8 - today.dayOfWeek.value).toLong()).let { it to it.plusDays(6) }
                    "this-month" -> today.withDayOfMonth(1) to today.withDayOfMonth(today.lengthOfMonth())
                    "last-7-days" -> today.minusDays(6) to today
                    else -> return ""
                }
                if (range.first == range.second) range.first.toString() else "${range.first} – ${range.second}"
            }
            else -> ""
        }
    }
}
