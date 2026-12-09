package dev.aispace.android.ui.settings

import android.content.ActivityNotFoundException
import android.content.ClipData
import android.content.Context
import android.content.Intent
import android.net.Uri
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowRight
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.filled.KeyboardArrowDown
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Icon
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Slider
import androidx.compose.material3.SliderDefaults
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import androidx.core.content.FileProvider
import dev.aispace.android.AppModel
import dev.aispace.android.R
import dev.aispace.android.core.ThemeColors
import dev.aispace.android.core.ThemeFile
import dev.aispace.android.core.ThemeImport
import dev.aispace.android.core.ThemeIssue
import dev.aispace.android.core.ThemeOverrides
import dev.aispace.android.core.ThemePreferences
import dev.aispace.android.core.jsNumber
import dev.aispace.android.live.AppPaths
import dev.aispace.android.ui.home.HomeType
import dev.aispace.android.ui.theme.AiTheme
import dev.aispace.android.ui.theme.Appearance
import dev.aispace.android.ui.theme.ThemePreset
import dev.aispace.android.ui.theme.ThemeTokens
import dev.aispace.android.ui.theme.hexOf
import dev.aispace.android.ui.theme.rgb
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.File
import java.util.UUID

/**
 * Settings › Appearance as the panel has it (src/web/ThemeSettings.tsx, docs/panel.md#appearance):
 * the mode, the theme, and under Customize the adjustments of the scheme on show (accent, background,
 * corner radius, background glow) with Export, Import and Reset to default. On the phone every change
 * applies and is kept at once, as the theme rows always did; there is no draft to save.
 */
internal fun LazyListScope.appearanceSection(model: AppModel) {
    val rows = ArrayList<SettingsRow>()
    rows += SettingsRow("appearance", content = {
        val t = AiTheme.tokens
        Text(stringResource(R.string.settings_appearance), style = HomeType.body, color = t.text, modifier = Modifier.weight(1f))
        Segments(
            options = listOf(
                Appearance.System to stringResource(R.string.settings_system),
                Appearance.Light to stringResource(R.string.settings_light),
                Appearance.Dark to stringResource(R.string.settings_dark),
            ),
            selected = model.appearance,
            onSelect = { model.updateAppearance(it) },
        )
    })
    rows += ThemePreset.all.map { preset ->
        SettingsRow("theme-${preset.id}", onClick = { pickPreset(model, preset.id) }, content = { PresetRow(model, preset) })
    }
    rows += SettingsRow("customize", onClick = { AppearanceUi.customizing = !AppearanceUi.customizing }, content = {
        val t = AiTheme.tokens
        Text(stringResource(R.string.appearance_customize), style = HomeType.body, color = t.text, modifier = Modifier.weight(1f))
        Icon(
            if (AppearanceUi.customizing) Icons.Filled.KeyboardArrowDown else Icons.AutoMirrored.Filled.KeyboardArrowRight,
            contentDescription = null, tint = t.secondaryText, modifier = Modifier.size(22.dp),
        )
    })
    if (AppearanceUi.customizing) {
        rows += SettingsRow("editing", content = {
            val t = AiTheme.tokens
            val scheme = stringResource(if (t.dark) R.string.appearance_scheme_dark else R.string.appearance_scheme_light)
            Text(stringResource(R.string.appearance_editing, scheme), style = HomeType.footnote, color = t.secondaryText)
        })
        rows += SettingsRow("accent", content = { ColorRow(model, "accent") })
        rows += SettingsRow("background", content = { ColorRow(model, "background") })
        rows += SettingsRow("radius", content = { RadiusRow(model) })
        rows += SettingsRow("glow", content = { GlowRow(model) })
        rows += SettingsRow("file", content = { FileButtons(model) })
    }
    section(
        "appearance",
        header = { stringResource(R.string.settings_appearance) },
        footer = {
            val note = AppearanceUi.note
            if (note != null) {
                Text(note.text, style = HomeType.footnote, color = if (note.error) ThemeTokens.danger else AiTheme.tokens.secondaryText)
            } else {
                Footer(stringResource(R.string.settings_display_footer))
            }
        },
        rows = rows,
    )
}

/** What the section keeps while the page is up: Customize open, the theme asked about, the last import's note. */
private object AppearanceUi {
    var customizing by mutableStateOf(false)
    var pendingPreset by mutableStateOf<String?>(null)
    var note by mutableStateOf<Note?>(null)

    class Note(val text: String, val error: Boolean)
}

/** A theme's name in the app's language (the panel's `preset.*`). */
@Composable
private fun presetName(id: String): String = when (id) {
    "aurora" -> stringResource(R.string.preset_aurora)
    "simple" -> stringResource(R.string.preset_simple)
    "warm" -> stringResource(R.string.preset_warm)
    "orbit" -> stringResource(R.string.preset_orbit)
    "northern" -> stringResource(R.string.preset_northern)
    "papercut" -> stringResource(R.string.preset_papercut)
    "prism" -> stringResource(R.string.preset_prism)
    "window" -> stringResource(R.string.preset_window)
    "contour" -> stringResource(R.string.preset_contour)
    "ribbons" -> stringResource(R.string.preset_ribbons)
    else -> ThemePreset.named(id).name
}

/** Switching the theme while adjustments exist asks whether to keep or clear them, as the panel does. */
private fun pickPreset(model: AppModel, id: String) {
    AppearanceUi.note = null
    if (id == model.themeID) return
    if (model.themeAdjustments.hasOverrides) AppearanceUi.pendingPreset = id else model.updateTheme(id)
}

@Composable
private fun RowScope.PresetRow(model: AppModel, preset: ThemePreset) {
    val t = AiTheme.tokens
    val on = model.themeID == preset.id
    val name = presetName(preset.id)
    Swatch(preset, t.dark)
    Text(name, style = HomeType.body, color = t.text, modifier = Modifier.weight(1f))
    if (on) Icon(Icons.Filled.Check, contentDescription = stringResource(R.string.settings_selected), tint = t.accent, modifier = Modifier.size(22.dp))
    if (AppearanceUi.pendingPreset == preset.id) {
        AlertDialog(
            onDismissRequest = { AppearanceUi.pendingPreset = null },
            text = { Text(stringResource(R.string.appearance_preset_prompt, name)) },
            confirmButton = {
                TextButton(onClick = {
                    AppearanceUi.pendingPreset = null
                    model.updateTheme(preset.id)
                }) { Text(stringResource(R.string.appearance_keep)) }
            },
            dismissButton = {
                Row {
                    TextButton(onClick = { AppearanceUi.pendingPreset = null }) { Text(stringResource(R.string.appearance_cancel)) }
                    TextButton(onClick = {
                        AppearanceUi.pendingPreset = null
                        model.updateTheme(preset.id)
                        model.updateThemeAdjustments(ThemePreferences())
                    }) { Text(stringResource(R.string.appearance_clear)) }
                }
            },
        )
    }
}

/** A theme as a small picture: its ground, its glows when it has them, its accent in the middle. */
@Composable
private fun Swatch(preset: ThemePreset, dark: Boolean) {
    val t = AiTheme.tokens
    val p = if (dark) preset.dark else preset.light
    val ground = rgb(p.ground)
    val accent = rgb(p.accent)
    val glows = if (preset.glow) listOf(rgb(p.glowA), rgb(p.glowB), rgb(p.glowC)) else emptyList()
    Canvas(Modifier.size(30.dp).border(1.dp, t.hairline, RoundedCornerShape(8.dp)).clearAndSetSemantics {}) {
        val w = size.width
        val corner = CornerRadius(8.dp.toPx())
        drawRoundRect(ground, cornerRadius = corner)
        val spots = listOf(Offset(w * 0.25f, w * 0.25f), Offset(w * 0.8f, w * 0.45f), Offset(w * 0.35f, w * 0.85f))
        glows.forEachIndexed { i, c -> drawCircle(c.copy(alpha = 0.8f), radius = w * 0.26f, center = spots[i]) }
        drawCircle(accent, radius = w * 0.17f, center = Offset(w / 2, w / 2))
    }
}

// Adjustments of the scheme on show

@Composable
private fun shownDark(): Boolean = AiTheme.tokens.dark

private fun adjust(model: AppModel, dark: Boolean, change: (ThemeOverrides) -> ThemeOverrides) {
    AppearanceUi.note = null
    val prefs = model.themeAdjustments
    model.updateThemeAdjustments(prefs.withOverrides(dark, change(prefs.overrides(dark))))
}

/** The glow in effect for the scheme on show (the adjustment, else the theme's), switched for that scheme. */
@Composable
private fun RowScope.GlowRow(model: AppModel) {
    val t = AiTheme.tokens
    val dark = shownDark()
    val on = t.preset.glow
    Row(
        Modifier.weight(1f).clickable { adjust(model, dark) { it.copy(glow = !on) } },
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(stringResource(R.string.appearance_glow), style = HomeType.body, color = t.text, modifier = Modifier.weight(1f))
        Switch(checked = on, onCheckedChange = { value -> adjust(model, dark) { it.copy(glow = value) } })
    }
}

@Composable
private fun RowScope.ColorRow(model: AppModel, token: String) {
    val t = AiTheme.tokens
    val dark = shownDark()
    val palette = if (dark) t.preset.dark else t.preset.light
    val current = rgb(if (token == "accent") palette.accent else palette.ground)
    val overridden = model.themeAdjustments.overrides(dark).colors.containsKey(token)
    var open by remember { mutableStateOf(false) }
    val label = stringResource(if (token == "accent") R.string.appearance_accent else R.string.appearance_background)
    val hex = hexOf(if (token == "accent") palette.accent else palette.ground)
    Row(
        Modifier.weight(1f).clickable { open = true }.semantics { stateDescription = hex },
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Text(label, style = HomeType.body, color = t.text, modifier = Modifier.weight(1f))
        Text(hex, style = HomeType.footnote, color = t.secondaryText)
        Box(Modifier.size(26.dp).background(current, CircleShape).border(1.dp, t.hairline, CircleShape))
    }
    if (open) {
        // The other presets' colours for this scheme are the swatches: each was picked to work here.
        val swatches = ThemePreset.all.map { p -> (if (dark) p.dark else p.light).let { if (token == "accent") it.accent else it.ground } }.distinct()
        ColorDialog(
            title = label,
            initial = hex,
            swatches = swatches,
            canReset = overridden,
            onDismiss = { open = false },
            onPick = { value ->
                open = false
                adjust(model, dark) { it.withColor(token, value) }
            },
        )
    }
}

/** A hex field and the swatches; [onPick] with null returns the colour to the theme's. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun ColorDialog(title: String, initial: String, swatches: List<Long>, canReset: Boolean, onDismiss: () -> Unit, onPick: (String?) -> Unit) {
    val t = AiTheme.tokens
    var text by remember { mutableStateOf(initial) }
    val parsed = ThemeColors.parse(text.trim().let { if (it.startsWith("#") || it.startsWith("rgb", ignoreCase = true)) it else "#$it" })
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(title) },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(14.dp)) {
                FlowRow(horizontalArrangement = Arrangement.spacedBy(10.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    for (c in swatches) {
                        val h = hexOf(c)
                        val on = parsed != null && ThemeColors.format(parsed.copy(a = 1.0)) == h
                        Box(
                            Modifier
                                .size(34.dp)
                                .background(rgb(c), CircleShape)
                                .border(if (on) 3.dp else 1.dp, if (on) t.text else t.hairline, CircleShape)
                                .clickable { text = h }
                                .semantics {
                                    role = Role.RadioButton
                                    contentDescription = h
                                },
                        )
                    }
                }
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                    OutlinedTextField(
                        value = text,
                        onValueChange = { text = it.take(40) },
                        label = { Text(stringResource(R.string.appearance_hex)) },
                        singleLine = true,
                        isError = parsed == null,
                        supportingText = if (parsed == null) {
                            { Text(stringResource(R.string.appearance_not_color)) }
                        } else {
                            null
                        },
                        keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.None, keyboardType = KeyboardType.Ascii, autoCorrectEnabled = false),
                        modifier = Modifier.weight(1f),
                    )
                    Box(
                        Modifier.size(40.dp)
                            .background(parsed?.let { Color(it.r, it.g, it.b) } ?: Color.Transparent, CircleShape)
                            .border(1.dp, t.hairline, CircleShape),
                    )
                }
            }
        },
        confirmButton = {
            TextButton(enabled = parsed != null, onClick = { parsed?.let { onPick(ThemeColors.format(it)) } }) {
                Text(stringResource(R.string.appearance_save))
            }
        },
        dismissButton = {
            Row {
                if (canReset) TextButton(onClick = { onPick(null) }) { Text(stringResource(R.string.appearance_reset)) }
                TextButton(onClick = onDismiss) { Text(stringResource(R.string.appearance_cancel)) }
            }
        },
    )
}

@Composable
private fun RowScope.RadiusRow(model: AppModel) {
    val t = AiTheme.tokens
    val dark = shownDark()
    val (min, max) = ThemeFile.NUMBER_BOUNDS.getValue("radius")
    val shown = t.radius.value
    // The slider moves freely; the radius is kept when the finger lifts, not on every step.
    var dragging by remember { mutableStateOf(false) }
    var value by remember { mutableFloatStateOf(shown) }
    val v = if (dragging) value else shown
    Column(Modifier.weight(1f)) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text(stringResource(R.string.appearance_radius), style = HomeType.body, color = t.text, modifier = Modifier.weight(1f))
            Text("${jsNumber(Math.round(v).toDouble())}px", style = HomeType.footnote, color = t.secondaryText)
        }
        Slider(
            value = v,
            onValueChange = {
                dragging = true
                value = it
            },
            onValueChangeFinished = {
                dragging = false
                val r = Math.round(value).toDouble().coerceIn(min, max)
                adjust(model, dark) { it.copy(radius = r) }
            },
            valueRange = min.toFloat()..max.toFloat(),
            steps = (max - min).toInt() - 1,
            // The theme's accent over a hairline track, not Material's own palette: no tick marks.
            colors = SliderDefaults.colors(
                thumbColor = t.accent,
                activeTrackColor = t.accent,
                inactiveTrackColor = t.hairline,
                activeTickColor = Color.Transparent,
                inactiveTickColor = Color.Transparent,
            ),
        )
    }
}

/** Export through the share sheet, Import through the system's file picker, Reset to default. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun RowScope.FileButtons(model: AppModel) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val imported = stringResource(R.string.appearance_imported)
    val picker = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
        if (uri == null) return@rememberLauncherForActivityResult
        scope.launch {
            val result = withContext(Dispatchers.IO) { readThemeFile(context, uri) }
            AppearanceUi.note = when (result) {
                is ThemeImport.Accepted -> {
                    model.applyThemePreferences(result.prefs)
                    AppearanceUi.Note(imported, error = false)
                }
                is ThemeImport.Refused -> AppearanceUi.Note(context.getString(R.string.appearance_import_failed, issueText(context, result.issues)), error = true)
            }
        }
    }
    FlowRow(Modifier.weight(1f), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        OutlinedButton(onClick = {
            AppearanceUi.note = null
            val text = ThemeFile.export(model.themePreferences)
            scope.launch {
                val file = withContext(Dispatchers.IO) { writeExport(text) }
                if (file != null) share(context, file)
            }
        }) { Text(stringResource(R.string.appearance_export)) }
        OutlinedButton(onClick = {
            AppearanceUi.note = null
            try {
                picker.launch(arrayOf("application/json", "text/*", "application/octet-stream"))
            } catch (e: ActivityNotFoundException) {
                // No document picker on this phone: nothing to import from.
            }
        }) { Text(stringResource(R.string.appearance_import)) }
        OutlinedButton(onClick = {
            AppearanceUi.note = null
            model.updateTheme(ThemeFile.DEFAULT_PRESET_ID)
            model.updateThemeAdjustments(ThemePreferences())
        }) { Text(stringResource(R.string.appearance_reset)) }
    }
}

/** The file Export shares, under the downloads the FileProvider serves (emptied at launch). */
private fun writeExport(text: String): File? = try {
    val dir = File(AppPaths.downloads, UUID.randomUUID().toString())
    dir.mkdirs()
    File(dir, ThemeFile.FILE_NAME).also { it.writeText(text, Charsets.UTF_8) }
} catch (e: Exception) {
    null
}

private fun share(context: Context, file: File) {
    val uri = try {
        FileProvider.getUriForFile(context, "${context.packageName}.files", file)
    } catch (e: IllegalArgumentException) {
        return
    }
    val send = Intent(Intent.ACTION_SEND)
        .setType("application/json")
        .putExtra(Intent.EXTRA_STREAM, uri)
        .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
    send.clipData = ClipData.newRawUri(file.name, uri)
    try {
        context.startActivity(Intent.createChooser(send, file.name))
    } catch (e: ActivityNotFoundException) {
        // Nothing on the phone takes a file.
    }
}

/** At most one byte past the limit is read: a larger file is refused as the panel refuses it. */
private fun readThemeFile(context: Context, uri: Uri): ThemeImport {
    val bytes = try {
        context.contentResolver.openInputStream(uri)?.use { input ->
            val buffer = ByteArray(ThemeFile.MAX_IMPORT_BYTES + 1)
            var n = 0
            while (n < buffer.size) {
                val r = input.read(buffer, n, buffer.size - n)
                if (r < 0) break
                n += r
            }
            buffer.copyOf(n)
        }
    } catch (e: Exception) {
        null
    } ?: return ThemeImport.Refused(listOf(ThemeIssue(ThemeIssue.Code.NotJson)))
    if (bytes.size > ThemeFile.MAX_IMPORT_BYTES) {
        return ThemeImport.Refused(listOf(ThemeIssue(ThemeIssue.Code.TooLarge, max = (ThemeFile.MAX_IMPORT_BYTES / 1024).toDouble())))
    }
    return ThemeFile.import(String(bytes, Charsets.UTF_8))
}

/** The first three problems in the panel's words (`themeIssue.*`), joined as it joins them. */
private fun issueText(context: Context, issues: List<ThemeIssue>): String = issues.take(3).joinToString("; ") { i ->
    val path = i.path ?: "/"
    val min = jsNumber(i.min ?: 0.0)
    val max = jsNumber(i.max ?: 0.0)
    when (i.code) {
        ThemeIssue.Code.NotJson -> context.getString(R.string.theme_issue_not_json)
        ThemeIssue.Code.TooLarge -> context.getString(R.string.theme_issue_too_large, max)
        ThemeIssue.Code.WrongFormat -> context.getString(R.string.theme_issue_wrong_format)
        ThemeIssue.Code.Version -> context.getString(R.string.theme_issue_version)
        ThemeIssue.Code.NotObject -> context.getString(R.string.theme_issue_not_object, path)
        ThemeIssue.Code.UnknownField -> context.getString(R.string.theme_issue_unknown_field, path)
        ThemeIssue.Code.NotColor -> context.getString(R.string.theme_issue_not_color, path)
        ThemeIssue.Code.NotNumber -> context.getString(R.string.theme_issue_not_number, path, min, max)
        ThemeIssue.Code.NotBoolean -> context.getString(R.string.theme_issue_not_boolean, path)
        ThemeIssue.Code.NotMode -> context.getString(R.string.theme_issue_not_mode, path)
        ThemeIssue.Code.UnknownPreset -> context.getString(R.string.theme_issue_unknown_preset, path)
    }
}
