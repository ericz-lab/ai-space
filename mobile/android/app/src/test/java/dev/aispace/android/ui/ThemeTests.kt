package dev.aispace.android.ui

import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.compositeOver
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.unit.dp
import dev.aispace.android.core.PagePlaceholders
import dev.aispace.android.core.ThemeColors
import dev.aispace.android.core.ThemeFile
import dev.aispace.android.core.ThemeOverrides
import dev.aispace.android.core.ThemePreferences
import dev.aispace.android.ui.theme.ThemePreset
import dev.aispace.android.ui.theme.customized
import dev.aispace.android.ui.theme.rgb
import dev.aispace.android.ui.theme.ThemeTokens
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ThemeTests {
    private fun contrast(a: Color, b: Color): Double {
        val (hi, lo) = listOf(a.luminance().toDouble(), b.luminance().toDouble()).sortedDescending()
        return (hi + 0.05) / (lo + 0.05)
    }

    /** Secondary text stays readable on every surface of every preset and mode (src/web/theme.test.ts). */
    @Test fun secondaryTextReachesFourAndAHalfToOneOnEverySurface() {
        for (preset in ThemePreset.all) for (dark in listOf(false, true)) {
            val t = ThemeTokens(preset, dark)
            for ((name, surface) in listOf("ground" to t.ground, "solid" to t.solid, "glass" to t.glass.compositeOver(t.ground))) {
                val ratio = contrast(t.secondaryText.compositeOver(surface), surface)
                assertTrue("${preset.id} ${if (dark) "dark" else "light"} on $name: $ratio", ratio >= 4.5)
            }
        }
    }

    /** The dark sheet is the web's `color-mix(color-mix(panel 40%, #05060a) 74%, transparent)` (92f32d5). */
    @Test fun theDarkSheetIsThePanelPulledTowardBlack() {
        val sheet = ThemeTokens(ThemePreset.aurora, dark = true).sheet
        // Aurora's dark panel is rgba(40, 45, 62, .97): mixed with premultiplied alpha, then at 74 %.
        assertEquals(18.74f / 255, sheet.red, 0.01f)
        assertEquals(21.32f / 255, sheet.green, 0.01f)
        assertEquals(30.42f / 255, sheet.blue, 0.01f)
        assertEquals(0.988f * 0.74f, sheet.alpha, 0.01f)
        val light = ThemeTokens(ThemePreset.aurora, dark = false).sheet
        assertEquals(0.94f * 0.8f, light.alpha, 0.01f)
    }

    /** Text keeps its contrast on the sheet, opaque or over the ground and the brightest glow. */
    @Test fun secondaryTextReachesFourAndAHalfToOneOnTheSheet() {
        for (preset in ThemePreset.all) for (dark in listOf(false, true)) {
            val t = ThemeTokens(preset, dark)
            val behind = listOf(t.ground) + if (preset.glow) listOf(t.glowA, t.glowB, t.glowC) else emptyList()
            for (under in behind) {
                val surface = t.sheet.compositeOver(under)
                val ratio = contrast(t.secondaryText.compositeOver(surface), surface)
                assertTrue("${preset.id} ${if (dark) "dark" else "light"} sheet over $under: $ratio", ratio >= 4.5)
            }
            val ratio = contrast(t.secondaryText.compositeOver(t.sheetSolid), t.sheetSolid)
            assertTrue("${preset.id} ${if (dark) "dark" else "light"} solid sheet: $ratio", ratio >= 4.5)
        }
    }

    /** The phone has the panel's presets, in its order (src/web/theme.ts PRESETS). */
    @Test fun thePresetsAreThePanels() {
        assertEquals(ThemeFile.PRESET_IDS, ThemePreset.all.map { it.id })
        assertEquals("window", ThemePreset.default.id)
        assertEquals("aurora", ThemePreset.named("gone").id)
    }

    /** Window Light, Contour and Ribbons with theme.ts's tokens and their artwork. */
    @Test fun theNewPresetsCarryThePanelsTokens() {
        fun check(id: String, scheme: String, ground: String, text: String, solid: String, accent: String, panel: String) {
            val preset = ThemePreset.named(id)
            assertEquals(id, preset.backdrop)
            val p = if (scheme == "dark") preset.dark else preset.light
            assertEquals("$id $scheme ground", ThemeColors.rgbOf(ground), p.ground)
            assertEquals("$id $scheme text", ThemeColors.rgbOf(text), p.text)
            assertEquals("$id $scheme solid", ThemeColors.rgbOf(solid), p.solid)
            assertEquals("$id $scheme accent", ThemeColors.rgbOf(accent), p.accent)
            val c = ThemeColors.parse(panel)!!
            assertEquals("$id $scheme panel", (c.r.toLong() shl 16) or (c.g.toLong() shl 8) or c.b.toLong(), p.panel and 0xFFFFFF)
            assertEquals("$id $scheme panel alpha", c.a, ((p.panel shr 24) and 0xFF) / 255.0, 0.003)
        }
        check("window", "light", "#ece6d9", "#1c1a17", "#fffdf7", "#3560d8", "rgba(255, 253, 247, 0.96)")
        check("window", "dark", "#141822", "#eef1f6", "#232937", "#8fb0ff", "rgba(30, 35, 48, 0.97)")
        check("contour", "light", "#e9ece3", "#18201b", "#fcfef9", "#1f7a5a", "rgba(252, 254, 249, 0.96)")
        check("contour", "dark", "#111815", "#ecf2ee", "#1e2a24", "#6fd3a8", "rgba(26, 36, 31, 0.97)")
        check("ribbons", "light", "#f6efe9", "#231a1d", "#fffcfa", "#ba3567", "rgba(255, 252, 250, 0.96)")
        check("ribbons", "dark", "#1a1320", "#f4eef2", "#2a2030", "#ff8fb1", "rgba(40, 30, 46, 0.97)")
        // The accent app pages get for the default theme (theme.test.ts "accent for app pages").
        val w = ThemePreset.default
        assertEquals("3560d8.8fb0ff", PagePlaceholders.accent(w.light.accent, w.dark.accent))
    }

    /** Default, then preset, then the adjustments of the scheme in effect (theme.test.ts "resolution"). */
    @Test fun adjustmentsApplyToTheTokens() {
        val warm = ThemePreset.named("warm")
        val prefs = ThemePreferences(
            presetId = "warm",
            light = ThemeOverrides(colors = mapOf("accent" to "#abc"), radius = 4.0),
            dark = ThemeOverrides(colors = mapOf("background" to "#000000", "accent" to "rgba(16, 32, 48, 0.5)")),
        )
        val light = ThemeTokens(warm.customized(prefs, dark = false), dark = false)
        assertEquals(4.dp, light.radius)
        assertEquals(Color(0xFFAABBCC), light.accent)
        assertEquals(rgb(warm.light.ground), light.ground)
        val dark = ThemeTokens(warm.customized(prefs, dark = true), dark = true)
        assertEquals(Color.Black, dark.ground)
        assertEquals(20.dp, dark.radius)
        // Alpha is dropped, as the `{accent}` of app pages drops it; both schemes' accents travel.
        assertEquals(Color(0xFF102030), dark.accent)
        assertEquals("aabbcc.102030", PagePlaceholders.accent(dark.preset.light.accent, dark.preset.dark.accent))
        // No adjustments: the preset itself.
        assertEquals(warm, warm.customized(ThemePreferences(presetId = "warm"), dark = true))
    }

    /** The glow switched off is a plain field: no glows, no artwork (theme.ts backdropOf). */
    @Test fun glowOffDropsTheArtworkForThatSchemeOnly() {
        val orbit = ThemePreset.named("orbit")
        val prefs = ThemePreferences(presetId = "orbit", dark = ThemeOverrides(glow = false))
        val dark = orbit.customized(prefs, dark = true)
        assertEquals(false, dark.glow)
        assertNull(dark.backdrop)
        val light = orbit.customized(prefs, dark = false)
        assertEquals("orbit", light.backdrop)
        assertTrue(light.glow)
        val simple = ThemePreset.named("simple").customized(ThemePreferences(light = ThemeOverrides(glow = true)), dark = false)
        assertTrue(simple.glow)
    }
}
