package dev.aispace.android.core

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** The panel's theme rules and file format, with src/web/theme.test.ts's cases. */
class ThemeFileTests {
    private fun codes(text: String): List<ThemeIssue.Code> = when (val r = ThemeFile.import(text)) {
        is ThemeImport.Accepted -> emptyList()
        is ThemeImport.Refused -> r.issues.map { it.code }
    }

    private val prefs = ThemePreferences(
        mode = ThemeMode.Light,
        presetId = "simple",
        light = ThemeOverrides(colors = mapOf("accent" to "#0ea5e9"), radius = 6.0, surfaceAlpha = 0.4),
        dark = ThemeOverrides(glow = false),
    )

    /** What the panel's exportPreferences writes for [prefs]: `JSON.stringify(…, null, 2)`. */
    private val webFile = """
        {
          "format": "ai-space-panel-theme",
          "version": 1,
          "mode": "light",
          "presetId": "simple",
          "overrides": {
            "light": {
              "accent": "#0ea5e9",
              "radius": 6,
              "surfaceAlpha": 0.4
            },
            "dark": {
              "glow": false
            }
          }
        }
    """.trimIndent()

    @Test fun colorsAcceptHexAndRgbOnly() {
        assertEquals(Rgba(255, 255, 255, 1.0), ThemeColors.parse("#fff"))
        assertEquals(Rgba(99, 102, 241, 1.0), ThemeColors.parse("#6366f1"))
        assertEquals(Rgba(14, 17, 22, 0.55), ThemeColors.parse("rgba(14, 17, 22, .55)"))
        assertEquals(0.502, ThemeColors.parse("#00000080")!!.a, 0.0005)
        for (bad in listOf("red", "#12", "rgb(256, 0, 0)", "rgba(0,0,0,2)", "url(x)", "#fff; background:url(x)", "var(--x)", 12, null, "#" + "a".repeat(60))) {
            assertNull("$bad", ThemeColors.parse(bad))
        }
    }

    @Test fun picksAReadableColorOnAnAccent() {
        assertEquals("#ffffff", ThemeColors.contrastOn("#1d4ed8"))
        assertEquals("#0e1116", ThemeColors.contrastOn("#fde68a"))
    }

    @Test fun formatsAsThePanelDoes() {
        assertEquals("#aabbcc", ThemeColors.format(ThemeColors.parse("#ABC")!!))
        assertEquals("rgba(16, 32, 48, 0.5)", ThemeColors.format(ThemeColors.parse("rgba(16,32,48,0.5)")!!))
        assertEquals("rgba(0, 0, 0, 0)", ThemeColors.withAlpha("#000", 0.0))
        assertEquals("#102030", ThemeColors.toHex("rgba(16, 32, 48, 0.5)"))
        assertEquals(0x102030L, ThemeColors.rgbOf("rgba(16, 32, 48, 0.5)"))
    }

    @Test fun validationKeepsValidPartsAndReportsTheRest() {
        val raw = JSONObject("""{"version":1,"mode":"dusk","presetId":"warm","overrides":{"light":{"accent":"javascript:alert(1)","radius":99,"blur":8,"glow":"yes","extra":1},"sepia":{}}}""")
        val (p, issues) = ThemeFile.validatePreferences(raw)
        assertEquals(ThemeMode.System, p.mode)
        assertEquals("warm", p.presetId)
        assertEquals(ThemeOverrides(blur = 8.0), p.light)
        assertEquals(
            listOf("NotMode mode", "NotColor overrides.light.accent", "NotNumber overrides.light.radius", "NotBoolean overrides.light.glow", "UnknownField overrides.light.extra", "UnknownField overrides.sepia").sorted(),
            issues.map { "${it.code} ${it.path}" }.sorted(),
        )
    }

    @Test fun aDifferentVersionOrShapeIsAurora() {
        val (p, issues) = ThemeFile.validatePreferences(JSONObject("""{"version":2,"mode":"dark"}"""))
        assertEquals(ThemePreferences(presetId = "aurora"), p)
        assertEquals(listOf(ThemeIssue(ThemeIssue.Code.Version, "version")), issues)
        assertEquals(ThemeIssue.Code.NotObject, ThemeFile.validatePreferences(org.json.JSONArray()).second.first().code)
    }

    @Test fun colorsAreNormalized() {
        val (p, _) = ThemeFile.validatePreferences(JSONObject("""{"version":1,"overrides":{"dark":{"accent":"#ABC"}}}"""))
        assertEquals("#aabbcc", p.dark.accent)
    }

    @Test fun theDefaultIsWindowLightAndAStoredChoiceKeepsWhatItShowed() {
        assertEquals("window", ThemeFile.DEFAULT_PRESET_ID)
        assertEquals("window", ThemePreferences().presetId)
        // Nothing stored: the default.
        assertEquals("window", ThemeFile.initialPresetId(storedTheme = null, storedMode = false))
        // A stored theme stays, Aurora included; one no longer known is Aurora.
        assertEquals("aurora", ThemeFile.initialPresetId("aurora", storedMode = true))
        assertEquals("warm", ThemeFile.initialPresetId("warm", storedMode = false))
        assertEquals("aurora", ThemeFile.initialPresetId("gone", storedMode = false))
        // Only a light/dark choice stored: the phone showed Aurora then (theme.ts's legacy switch).
        assertEquals("aurora", ThemeFile.initialPresetId(null, storedMode = true))
        // Data that names no preset meant Aurora when it was written.
        assertEquals(ThemeImport.Accepted(ThemePreferences(mode = ThemeMode.Dark, presetId = "aurora")), ThemeFile.import("""{"format":"ai-space-panel-theme","version":1,"mode":"dark"}"""))
    }

    @Test fun roundTrip() {
        assertEquals(ThemeImport.Accepted(prefs), ThemeFile.import(ThemeFile.export(prefs)))
    }

    @Test fun theExportIsThePanelsFileByteForByteAndThePanelsFileImports() {
        assertEquals(webFile, ThemeFile.export(prefs))
        assertEquals(ThemeImport.Accepted(prefs), ThemeFile.import(webFile))
        val empty = ThemePreferences()
        assertTrue(ThemeFile.export(empty).contains("\"light\": {},\n    \"dark\": {}\n"))
        assertEquals(ThemeImport.Accepted(empty), ThemeFile.import(ThemeFile.export(empty)))
    }

    @Test fun refusesTheWholeFileOnAnyProblem() {
        fun file(patch: String): String {
            val o = JSONObject(webFile)
            val p = JSONObject(patch)
            for (k in p.keys()) o.put(k, p.get(k))
            return o.toString()
        }
        assertEquals(listOf(ThemeIssue.Code.NotJson), codes("not json"))
        assertEquals(listOf(ThemeIssue.Code.NotJson), codes("{format: 'ai-space-panel-theme', version: 1}"))
        assertEquals(listOf(ThemeIssue.Code.NotJson), codes("$webFile x"))
        assertEquals(listOf(ThemeIssue.Code.WrongFormat), codes("""{"version":1,"mode":"light","presetId":"simple","overrides":{"light":{},"dark":{}}}"""))
        assertEquals(listOf(ThemeIssue.Code.WrongFormat), codes("[]"))
        assertEquals(listOf(ThemeIssue.Code.Version), codes(file("""{"version":9}""")))
        assertEquals(listOf(ThemeIssue.Code.UnknownField), codes(file("""{"css":"body{display:none}"}""")))
        assertEquals(listOf(ThemeIssue.Code.NotColor), codes(file("""{"overrides":{"light":{"background":"url(https://x/y.png)"}}}""")))
        assertEquals(listOf(ThemeIssue.Code.NotNumber), codes(file("""{"overrides":{"dark":{"blur":-1}}}""")))
        assertEquals(listOf(ThemeIssue.Code.UnknownPreset), codes(file("""{"presetId":"../../etc"}""")))
        assertEquals(listOf(ThemeIssue.Code.TooLarge), codes(file("""{"pad":"${"x".repeat(ThemeFile.MAX_IMPORT_BYTES)}"}""")))
        assertEquals(listOf(ThemeIssue.Code.NotBoolean), codes(file("""{"overrides":{"dark":{"glow":null}}}""")))
        assertEquals(listOf(ThemeIssue.Code.NotMode), codes(file("""{"mode":"dusk"}""")))
    }

    @Test fun theNewPresetsAreKnown() {
        for (id in listOf("window", "contour", "ribbons")) {
            assertEquals(ThemeImport.Accepted(ThemePreferences(presetId = id)), ThemeFile.import("""{"format":"ai-space-panel-theme","version":1,"presetId":"$id"}"""))
        }
    }

    @Test fun storedOverridesComeBackAndBadPartsAreDropped() {
        val stored = ThemeFile.storeOverrides(prefs)
        val back = ThemeFile.readStoredOverrides(stored, ThemePreferences())
        assertEquals(prefs.light, back.light)
        assertEquals(prefs.dark, back.dark)
        val partly = ThemeFile.readStoredOverrides("""{"light":{"accent":"nope","radius":4},"dark":7}""", ThemePreferences())
        assertEquals(ThemeOverrides(radius = 4.0), partly.light)
        assertEquals(ThemeOverrides.NONE, partly.dark)
        assertEquals(ThemePreferences(), ThemeFile.readStoredOverrides("garbage", ThemePreferences()))
        assertEquals(ThemePreferences(), ThemeFile.readStoredOverrides(null, ThemePreferences()))
    }

    @Test fun aColorAdjustmentIsNormalizedAndCanBeReset() {
        val o = ThemeOverrides.NONE.withColor("accent", "#ABC")
        assertEquals("#aabbcc", o.accent)
        assertEquals(o, o.withColor("accent", "red"))
        assertTrue(o.withColor("accent", null).isEmpty)
    }
}
