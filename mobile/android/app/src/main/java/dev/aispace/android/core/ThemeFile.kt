package dev.aispace.android.core

import org.json.JSONException
import org.json.JSONObject
import org.json.JSONTokener

/*
 * The panel's appearance as data (src/web/theme.ts, docs/panel.md#appearance): the preset ids, the
 * default rule, the operator's per-mode overrides, their validation, and the theme file that Export
 * writes and Import reads. The same format and the same refusals as the web, so a file the panel
 * exported imports here and the other way round. Pure Kotlin; the phone's tokens are in ui/theme.
 */

/** A colour as the panel parses one: 0..255 channels and an alpha 0..1. */
data class Rgba(val r: Int, val g: Int, val b: Int, val a: Double)

object ThemeColors {
    private val HEX = Regex("^#([0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$", RegexOption.IGNORE_CASE)
    private val RGB = Regex("""^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*(?:,\s*(\d*\.?\d+)\s*)?\)$""", RegexOption.IGNORE_CASE)

    /** Hex (#rgb, #rgba, #rrggbb, #rrggbbaa) or rgb()/rgba() with comma-separated numbers; nothing else. */
    fun parse(s: Any?): Rgba? {
        if (s !is String || s.length > 40) return null
        val v = s.trim()
        HEX.find(v)?.let { m ->
            val h = m.groupValues[1]
            val full = if (h.length <= 4) h.map { "$it$it" }.joinToString("") else h
            fun n(i: Int) = full.substring(i, i + 2).toInt(16)
            val a = if (full.length == 8) Math.round(n(6) / 255.0 * 1000) / 1000.0 else 1.0
            return Rgba(n(0), n(2), n(4), a)
        }
        val m = RGB.find(v) ?: return null
        val r = m.groupValues[1].toInt()
        val g = m.groupValues[2].toInt()
        val b = m.groupValues[3].toInt()
        val a = m.groupValues[4].takeIf { it.isNotEmpty() }?.toDoubleOrNull() ?: 1.0
        if (r > 255 || g > 255 || b > 255 || !(a >= 0 && a <= 1)) return null
        return Rgba(r, g, b, a)
    }

    private fun hex2(n: Int) = n.toString(16).padStart(2, '0')

    /** `#rrggbb` when opaque, else `rgba(r, g, b, a)`. */
    fun format(c: Rgba): String =
        if (c.a >= 1) "#${hex2(c.r)}${hex2(c.g)}${hex2(c.b)}"
        else "rgba(${c.r}, ${c.g}, ${c.b}, ${jsNumber(Math.round(c.a * 1000) / 1000.0)})"

    /** The colour as `#rrggbb`, alpha dropped; black for anything that is not a colour. */
    fun toHex(s: String): String = parse(s)?.let { format(it.copy(a = 1.0)) } ?: "#000000"

    /** The opaque colour as 0xRRGGBB, as the phone's presets write them. */
    fun rgbOf(s: String): Long? = parse(s)?.let { (it.r.toLong() shl 16) or (it.g.toLong() shl 8) or it.b.toLong() }

    fun withAlpha(s: String, a: Double): String = parse(s)?.let { format(it.copy(a = a.coerceIn(0.0, 1.0))) } ?: s

    fun alphaOf(s: String): Double = parse(s)?.a ?: 1.0

    /** Relative luminance (WCAG) of the opaque colour. */
    fun luminance(s: String): Double {
        val c = parse(s) ?: return 0.0
        fun lin(v: Int): Double {
            val x = v / 255.0
            return if (x <= 0.03928) x / 12.92 else Math.pow((x + 0.055) / 1.055, 2.4)
        }
        return 0.2126 * lin(c.r) + 0.7152 * lin(c.g) + 0.0722 * lin(c.b)
    }

    /** White or near-black, whichever reads better on the colour. */
    fun contrastOn(s: String): String = if (luminance(s) > 0.4) "#0e1116" else "#ffffff"
}

/** A number as JavaScript prints it: whole numbers without a decimal point. */
internal fun jsNumber(d: Double): String =
    if (d == Math.rint(d) && Math.abs(d) < 1e15) d.toLong().toString() else d.toString()

enum class ThemeMode(val id: String) {
    System("system"), Light("light"), Dark("dark");

    companion object {
        fun of(id: Any?): ThemeMode? = entries.firstOrNull { it.id == id }
    }
}

/**
 * What the operator adjusts per mode (theme.ts `Overrides`): any colour token, the radius, the blur,
 * the glow and the glass surface's opacity. Colours are kept normalized (lowercase hex or rgba()).
 */
data class ThemeOverrides(
    val colors: Map<String, String> = emptyMap(),
    val radius: Double? = null,
    val blur: Double? = null,
    val glow: Boolean? = null,
    val surfaceAlpha: Double? = null,
) {
    val isEmpty: Boolean get() = colors.isEmpty() && radius == null && blur == null && glow == null && surfaceAlpha == null
    val accent: String? get() = colors["accent"]
    val background: String? get() = colors["background"]

    /** The colour token set (normalized), or returned to the theme's with null; a value that is no colour changes nothing. */
    fun withColor(token: String, value: String?): ThemeOverrides {
        if (value == null) return copy(colors = colors - token)
        val c = ThemeColors.parse(value) ?: return this
        return copy(colors = colors + (token to ThemeColors.format(c)))
    }

    /** The fields in the panel's order: the colour tokens, then the numbers, the glow, the opacity. */
    internal fun fields(): List<Pair<String, Any>> = buildList {
        for (k in ThemeFile.COLOR_TOKENS) colors[k]?.let { add(k to it) }
        radius?.let { add("radius" to it) }
        blur?.let { add("blur" to it) }
        glow?.let { add("glow" to it) }
        surfaceAlpha?.let { add("surfaceAlpha" to it) }
    }

    companion object {
        val NONE = ThemeOverrides()
    }
}

/** theme.ts `ThemePreferences`: the mode, the preset and each scheme's overrides. */
data class ThemePreferences(
    val mode: ThemeMode = ThemeMode.System,
    val presetId: String = ThemeFile.DEFAULT_PRESET_ID,
    val light: ThemeOverrides = ThemeOverrides.NONE,
    val dark: ThemeOverrides = ThemeOverrides.NONE,
) {
    val hasOverrides: Boolean get() = !light.isEmpty || !dark.isEmpty
    fun overrides(dark: Boolean): ThemeOverrides = if (dark) this.dark else light
    fun withOverrides(dark: Boolean, o: ThemeOverrides): ThemePreferences = if (dark) copy(dark = o) else copy(light = o)
}

/** One problem in stored or imported data; the settings word [code] as the panel's `themeIssue.*`. */
data class ThemeIssue(val code: Code, val path: String? = null, val min: Double? = null, val max: Double? = null) {
    enum class Code { NotJson, TooLarge, WrongFormat, Version, NotObject, UnknownField, NotColor, NotNumber, NotBoolean, NotMode, UnknownPreset }
}

sealed class ThemeImport {
    data class Accepted(val prefs: ThemePreferences) : ThemeImport()
    data class Refused(val issues: List<ThemeIssue>) : ThemeImport()
}

object ThemeFile {
    const val PREFS_VERSION = 1
    const val EXPORT_FORMAT = "ai-space-panel-theme"
    const val FILE_NAME = "ai-space-panel-theme.json"

    /** Import files larger than this are refused before parsing. */
    const val MAX_IMPORT_BYTES = 16 * 1024

    /** theme.ts COLOR_VARS, in its order. */
    val COLOR_TOKENS = listOf(
        "background", "text", "muted", "surface", "surfaceStrong", "panel", "solid", "border", "hairline", "shadow",
        "accent", "onAccent", "link", "focus", "success", "warning", "danger", "glowA", "glowB", "glowC",
        "code", "terminal", "terminalText", "selection", "inverse", "scrim",
    )

    /** Numeric tokens with their bounds; anything outside is refused, not clamped. */
    val NUMBER_BOUNDS = mapOf("radius" to (0.0 to 28.0), "blur" to (0.0 to 40.0))

    /** The panel's presets (theme.ts PRESETS), in its order; ui/theme's ThemePreset.all names the same. */
    val PRESET_IDS = listOf("aurora", "simple", "warm", "orbit", "northern", "papercut", "prism", "window", "contour", "ribbons")

    /** The preset of a phone (or browser) that never chose one: Window Light since 2026-12-08. */
    const val DEFAULT_PRESET_ID = "window"

    /**
     * The preset of stored data that names none or an unknown one: Aurora, what such data showed
     * before Window Light became the default, so nothing saved changes its look.
     */
    const val STORED_FALLBACK_PRESET_ID = "aurora"

    /**
     * The preset this phone starts in, from what it stored: the stored theme (Aurora when it is no
     * longer known); with no theme stored but a light/dark choice (the phone only kept the theme once
     * one was tapped, and showed Aurora until then) Aurora, as theme.ts treats the legacy switch;
     * with nothing stored, the default.
     */
    fun initialPresetId(storedTheme: String?, storedMode: Boolean): String = when {
        storedTheme != null -> storedTheme.takeIf { it in PRESET_IDS } ?: STORED_FALLBACK_PRESET_ID
        storedMode -> STORED_FALLBACK_PRESET_ID
        else -> DEFAULT_PRESET_ID
    }

    /** Checks a token set; known, valid fields are kept, everything else is reported. */
    fun validateTokens(raw: Any?, where: String, allowAlpha: Boolean): Pair<ThemeOverrides, List<ThemeIssue>> {
        if (raw == null) return ThemeOverrides.NONE to emptyList()
        if (raw !is JSONObject) return ThemeOverrides.NONE to listOf(ThemeIssue(ThemeIssue.Code.NotObject, where))
        val issues = ArrayList<ThemeIssue>()
        val colors = LinkedHashMap<String, String>()
        var o = ThemeOverrides.NONE
        for (k in raw.keys()) {
            val v = raw.opt(k)
            val path = "$where.$k"
            when {
                k in COLOR_TOKENS -> {
                    val c = ThemeColors.parse(v)
                    if (c != null) colors[k] = ThemeColors.format(c) else issues += ThemeIssue(ThemeIssue.Code.NotColor, path)
                }
                k in NUMBER_BOUNDS -> {
                    val (min, max) = NUMBER_BOUNDS.getValue(k)
                    val n = (v as? Number)?.toDouble()
                    if (n != null && n.isFinite() && n >= min && n <= max) {
                        o = if (k == "radius") o.copy(radius = n) else o.copy(blur = n)
                    } else {
                        issues += ThemeIssue(ThemeIssue.Code.NotNumber, path, min, max)
                    }
                }
                k == "glow" -> if (v is Boolean) o = o.copy(glow = v) else issues += ThemeIssue(ThemeIssue.Code.NotBoolean, path)
                k == "surfaceAlpha" && allowAlpha -> {
                    val n = (v as? Number)?.toDouble()
                    if (n != null && n >= 0 && n <= 1) o = o.copy(surfaceAlpha = n) else issues += ThemeIssue(ThemeIssue.Code.NotNumber, path, 0.0, 1.0)
                }
                else -> issues += ThemeIssue(ThemeIssue.Code.UnknownField, path)
            }
        }
        return o.copy(colors = colors) to issues
    }

    /** The `overrides` object's light and dark sets, into [prefs]; problems into [issues]. */
    private fun readOverrides(raw: Any?, prefs: ThemePreferences, issues: MutableList<ThemeIssue>): ThemePreferences {
        if (raw == null) return prefs
        if (raw !is JSONObject) {
            issues += ThemeIssue(ThemeIssue.Code.NotObject, "overrides")
            return prefs
        }
        var out = prefs
        for (k in raw.keys()) {
            if (k != "light" && k != "dark") {
                issues += ThemeIssue(ThemeIssue.Code.UnknownField, "overrides.$k")
                continue
            }
            val (tokens, found) = validateTokens(raw.opt(k), "overrides.$k", true)
            out = out.withOverrides(k == "dark", tokens)
            issues += found
        }
        return out
    }

    /**
     * Checks stored or imported preferences. The result is always usable: invalid parts fall back
     * and are listed. A wrong version replaces everything with the stored fallback (Aurora).
     */
    fun validatePreferences(raw: Any?, extraKeys: List<String> = emptyList()): Pair<ThemePreferences, List<ThemeIssue>> {
        val fallback = ThemePreferences(presetId = STORED_FALLBACK_PRESET_ID)
        if (raw !is JSONObject) return fallback to listOf(ThemeIssue(ThemeIssue.Code.NotObject))
        val version = raw.opt("version")
        if (!(version is Number && version.toDouble() == PREFS_VERSION.toDouble())) return fallback to listOf(ThemeIssue(ThemeIssue.Code.Version, "version"))
        val issues = ArrayList<ThemeIssue>()
        var prefs = fallback
        for (k in raw.keys()) if (k !in listOf("version", "mode", "presetId", "overrides") + extraKeys) issues += ThemeIssue(ThemeIssue.Code.UnknownField, k)
        val mode = raw.opt("mode")
        ThemeMode.of(mode)?.let { prefs = prefs.copy(mode = it) } ?: run { if (mode != null) issues += ThemeIssue(ThemeIssue.Code.NotMode, "mode") }
        val preset = raw.opt("presetId")
        if (preset is String && preset in PRESET_IDS) prefs = prefs.copy(presetId = preset)
        else if (preset != null) issues += ThemeIssue(ThemeIssue.Code.UnknownPreset, "presetId")
        prefs = readOverrides(raw.opt("overrides"), prefs, issues)
        return prefs to issues
    }

    /** The file Export writes: theme.ts exportPreferences, `JSON.stringify(…, null, 2)`. */
    fun export(prefs: ThemePreferences): String {
        fun set(o: ThemeOverrides, indent: String): String {
            val fields = o.fields()
            if (fields.isEmpty()) return "{}"
            return fields.joinToString(",\n", "{\n", "\n$indent}") { (k, v) ->
                val value = when (v) {
                    is String -> JSONObject.quote(v)
                    is Double -> jsNumber(v)
                    else -> v.toString()
                }
                "$indent  ${JSONObject.quote(k)}: $value"
            }
        }
        return buildString {
            append("{\n")
            append("  \"format\": ${JSONObject.quote(EXPORT_FORMAT)},\n")
            append("  \"version\": $PREFS_VERSION,\n")
            append("  \"mode\": ${JSONObject.quote(prefs.mode.id)},\n")
            append("  \"presetId\": ${JSONObject.quote(prefs.presetId)},\n")
            append("  \"overrides\": {\n")
            append("    \"light\": ${set(prefs.light, "    ")},\n")
            append("    \"dark\": ${set(prefs.dark, "    ")}\n")
            append("  }\n")
            append("}")
        }
    }

    /** Strict: any unknown field, invalid colour, out-of-range number or wrong version refuses the whole file. */
    fun import(text: String): ThemeImport {
        if (text.toByteArray(Charsets.UTF_8).size > MAX_IMPORT_BYTES) {
            return ThemeImport.Refused(listOf(ThemeIssue(ThemeIssue.Code.TooLarge, max = (MAX_IMPORT_BYTES / 1024).toDouble())))
        }
        val raw = parseJson(text) ?: return ThemeImport.Refused(listOf(ThemeIssue(ThemeIssue.Code.NotJson)))
        if (raw !is JSONObject || raw.opt("format") != EXPORT_FORMAT) return ThemeImport.Refused(listOf(ThemeIssue(ThemeIssue.Code.WrongFormat)))
        val (prefs, issues) = validatePreferences(raw, listOf("format"))
        return if (issues.isEmpty()) ThemeImport.Accepted(prefs) else ThemeImport.Refused(issues)
    }

    /** What the phone keeps of its overrides: `{ light, dark }`, as in the file's `overrides`. */
    fun storeOverrides(prefs: ThemePreferences): String {
        fun obj(o: ThemeOverrides) = JSONObject().apply { for ((k, v) in o.fields()) put(k, v) }
        return JSONObject().put("light", obj(prefs.light)).put("dark", obj(prefs.dark)).toString()
    }

    /** The kept overrides into [prefs]; what cannot be read is dropped, part by part. */
    fun readStoredOverrides(text: String?, prefs: ThemePreferences): ThemePreferences {
        val raw = text?.let { parseJson(it) } ?: return prefs
        return readOverrides(raw, prefs, ArrayList())
    }

    /**
     * A JSON document, or null when the text is not strict JSON as `JSON.parse` reads it: org.json's
     * tokener alone also takes unquoted words and single quotes, which the panel would refuse.
     */
    private fun parseJson(text: String): Any? {
        if (!StrictJson.valid(text)) return null
        return try {
            JSONTokener(text).nextValue()
        } catch (e: JSONException) {
            null
        }
    }
}

/** A syntax check of RFC 8259 JSON, nothing kept: the gate before org.json's lenient tokener. */
internal object StrictJson {
    fun valid(text: String): Boolean {
        val p = Parser(text)
        return try {
            p.space()
            p.value(0)
            p.space()
            p.i == text.length
        } catch (e: IllegalArgumentException) {
            false
        }
    }

    private class Parser(val s: String) {
        var i = 0

        fun fail(): Nothing = throw IllegalArgumentException()
        fun peek(): Char = if (i < s.length) s[i] else fail()
        fun space() {
            while (i < s.length && (s[i] == ' ' || s[i] == '\t' || s[i] == '\n' || s[i] == '\r')) i++
        }
        fun expect(word: String) {
            if (!s.startsWith(word, i)) fail()
            i += word.length
        }

        fun value(depth: Int) {
            if (depth > 64) fail()
            when (peek()) {
                '{' -> {
                    i++
                    space()
                    if (peek() == '}') { i++; return }
                    while (true) {
                        space()
                        if (peek() != '"') fail()
                        string()
                        space()
                        expect(":")
                        space()
                        value(depth + 1)
                        space()
                        when (peek()) {
                            ',' -> i++
                            '}' -> { i++; return }
                            else -> fail()
                        }
                    }
                }
                '[' -> {
                    i++
                    space()
                    if (peek() == ']') { i++; return }
                    while (true) {
                        space()
                        value(depth + 1)
                        space()
                        when (peek()) {
                            ',' -> i++
                            ']' -> { i++; return }
                            else -> fail()
                        }
                    }
                }
                '"' -> string()
                't' -> expect("true")
                'f' -> expect("false")
                'n' -> expect("null")
                else -> number()
            }
        }

        fun string() {
            i++
            while (true) {
                val c = peek()
                i++
                when {
                    c == '"' -> return
                    c == '\\' -> {
                        when (peek()) {
                            '"', '\\', '/', 'b', 'f', 'n', 'r', 't' -> i++
                            'u' -> {
                                i++
                                repeat(4) { if (peek().digitToIntOrNull(16) == null) fail(); i++ }
                            }
                            else -> fail()
                        }
                    }
                    c < ' ' -> fail()
                }
            }
        }

        fun number() {
            if (i < s.length && s[i] == '-') i++
            if (peek() == '0') i++
            else if (peek() in '1'..'9') while (i < s.length && s[i].isAsciiDigit()) i++
            else fail()
            if (i < s.length && s[i] == '.') {
                i++
                if (!peek().isAsciiDigit()) fail()
                while (i < s.length && s[i].isAsciiDigit()) i++
            }
            if (i < s.length && (s[i] == 'e' || s[i] == 'E')) {
                i++
                if (i < s.length && (s[i] == '+' || s[i] == '-')) i++
                if (!peek().isAsciiDigit()) fail()
                while (i < s.length && s[i].isAsciiDigit()) i++
            }
        }

        private fun Char.isAsciiDigit() = this in '0'..'9'
    }
}
