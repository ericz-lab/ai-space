package dev.aispace.android.ui.theme

import androidx.compose.ui.unit.dp
import dev.aispace.android.core.ThemeColors
import dev.aispace.android.core.ThemeOverrides
import dev.aispace.android.core.ThemePreferences

/**
 * The preset with the operator's adjustments laid over it (src/web/theme.ts `resolveTokens`: the
 * preset's tokens, then the overrides of the scheme in effect). The accent and the background change
 * in each scheme's palette, so app pages get both adjusted accents through `{accent}`; the radius and
 * the glow are the shown scheme's. The glow switched off is a plain field, the artwork included
 * (theme.ts `backdropOf`). The phone draws the accent and the ground opaque: their alpha is dropped.
 * Blur, surface opacity and the other tokens a file may carry are kept and exported, not drawn: the
 * phone's glass is a fixed translucent fill (ThemeTokens.glass).
 */
fun ThemePreset.customized(prefs: ThemePreferences, dark: Boolean): ThemePreset {
    if (!prefs.hasOverrides) return this
    val shown = prefs.overrides(dark)
    val glow = shown.glow ?: this.glow
    return copy(
        light = light.with(prefs.light),
        dark = this.dark.with(prefs.dark),
        glow = glow,
        radius = shown.radius?.let { it.toFloat().dp } ?: radius,
        backdrop = if (glow) backdrop else null,
    )
}

private fun ThemePreset.Palette.with(o: ThemeOverrides): ThemePreset.Palette {
    if (o.isEmpty) return this
    return copy(
        accent = o.accent?.let(ThemeColors::rgbOf) ?: accent,
        ground = o.background?.let(ThemeColors::rgbOf) ?: ground,
    )
}

/** A palette's accent or ground as the settings' colour field shows it: `#rrggbb`. */
fun hexOf(rgb: Long): String = "#" + (rgb and 0xFFFFFF).toString(16).padStart(6, '0')
