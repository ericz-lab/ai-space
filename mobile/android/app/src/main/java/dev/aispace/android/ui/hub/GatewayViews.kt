@file:OptIn(ExperimentalLayoutApi::class)

package dev.aispace.android.ui.hub

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.ArrowDownward
import androidx.compose.material.icons.filled.ArrowUpward
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.UnfoldMore
import androidx.compose.material3.Button
import androidx.compose.material3.Checkbox
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import dev.aispace.android.R
import dev.aispace.android.core.Gateway
import dev.aispace.android.core.GatewayInfo
import dev.aispace.android.core.GatewayKind
import dev.aispace.android.core.GatewayModelList
import dev.aispace.android.core.GatewayPreset
import dev.aispace.android.core.GatewayProvider
import dev.aispace.android.core.GatewaySite
import dev.aispace.android.core.MagpieInfo
import dev.aispace.android.core.SpaceApi
import dev.aispace.android.live.GatewayStore
import dev.aispace.android.ui.theme.AiTheme
import dev.aispace.android.ui.theme.ThemeTokens
import kotlinx.coroutines.launch

/**
 * Settings → Gateway (src/web/GatewaySettings.tsx): the built-in model gateway end to end, on the
 * translucent sheet like the other settings pages. Where the panel opens a form in place (a
 * provider's edit, adding one, the groups, speech, pictures) the phone goes one page in, on the
 * cover's own back stack; the tiers, the runtime and magpie stay on the first page.
 */
sealed class GatewayScreen {
    data object Main : GatewayScreen()
    data class Provider(val name: String) : GatewayScreen()
    data object Add : GatewayScreen()
    data class Edit(val name: String) : GatewayScreen()
    data object Groups : GatewayScreen()
    data object Speech : GatewayScreen()
    data object Pictures : GatewayScreen()
}

@Composable
internal fun GatewayPage(api: SpaceApi) {
    val scope = rememberCoroutineScope()
    val store = remember(api) { GatewayStore(api, scope) }
    LaunchedEffect(store) { store.refresh() }
    when (val screen = (LocalHubNav.current.top as? HubDest.Gateway)?.screen ?: GatewayScreen.Main) {
        GatewayScreen.Main -> GatewayMain(store)
        is GatewayScreen.Provider -> ProviderScreen(store, screen.name)
        GatewayScreen.Add -> AddProviderScreen(store)
        is GatewayScreen.Edit -> EditProviderScreen(store, screen.name)
        GatewayScreen.Groups -> GroupsScreen(store)
        GatewayScreen.Speech -> SpeechScreen(store)
        GatewayScreen.Pictures -> PicturesScreen(store)
    }
}

internal fun HubNav.open(screen: GatewayScreen) = push(HubDest.Gateway(screen))

// The first page

@Composable
private fun GatewayMain(store: GatewayStore) {
    val nav = LocalHubNav.current
    val scope = rememberCoroutineScope()
    val providersTitle = stringResource(R.string.gw_providers)
    val groupsTitle = stringResource(R.string.gw_groups)
    val tiersTitle = stringResource(R.string.gw_tiers_title)
    val speechTitle = stringResource(R.string.gws_title)
    val picturesTitle = stringResource(R.string.gwi_title)
    val runtimesTitle = stringResource(R.string.gw_runtimes)
    HubScaffold(stringResource(R.string.gw_section)) { padding ->
        HubList(padding, onRefresh = { store.refresh() }) {
            group(key = "gateway") {
                TopNotice(store)
                store.info?.let { Overview(it) }
            }
            val g = store.info ?: return@HubList
            if (g.unavailable == null) {
                group(key = "providers", header = providersTitle, footer = g.watch?.let { w -> @Composable { WatchNote(w) } }) {
                    if (g.providers.isEmpty()) NoteCell(stringResource(R.string.gw_no_providers))
                    g.providers.forEachIndexed { i, p ->
                        if (i > 0) Divider()
                        ProviderCell(p) { nav.open(GatewayScreen.Provider(p.name)) }
                    }
                    if (g.editable) {
                        Divider()
                        Cell(onClick = { nav.open(GatewayScreen.Add) }) {
                            Icon(Icons.Filled.Add, contentDescription = null, tint = AiTheme.tokens.accent, modifier = Modifier.size(20.dp))
                            Text(stringResource(R.string.gw_add), color = AiTheme.tokens.accent)
                        }
                    }
                    Messages(store, GatewayStore.Card.Providers)
                }
            }
            if (g.providers.isNotEmpty()) {
                group(key = "groups", header = groupsTitle, footer = { Text(stringResource(R.string.gw_groups_help)) }) {
                    Cell(onClick = { nav.open(GatewayScreen.Groups) }, chevron = true) {
                        Text(
                            if (g.groups.isEmpty()) stringResource(R.string.gw_no_groups) else g.groups.entries.joinToString(", ") { "${it.key} (${it.value.size})" },
                            color = AiTheme.tokens.text, modifier = Modifier.weight(1f), maxLines = 2, overflow = TextOverflow.Ellipsis,
                        )
                    }
                    Messages(store, GatewayStore.Card.Groups)
                }
                group(key = "tiers", header = tiersTitle, footer = { Text(stringResource(R.string.gw_tiers_help)) }) {
                    TierPickers(
                        list = Gateway.textPickList(g),
                        start = g.tiers.filterKeys { it in Gateway.TIER_NAMES },
                        empty = stringResource(R.string.gwm_no_tier),
                        stale = stringResource(R.string.gw_stale_warn),
                        saveLabel = stringResource(R.string.gwm_save),
                        mustChange = true,
                        needOne = false,
                        typed = g.editable,
                        busy = store.isSaving || !g.editable,
                    ) { picked -> scope.launch { store.saveTiers(picked) } }
                    Messages(store, GatewayStore.Card.Tiers)
                }
            }
            if (g.unavailable == null) {
                group(key = "speech", header = speechTitle, footer = { Text(stringResource(R.string.gws_intro)) }) {
                    Cell(onClick = { nav.open(GatewayScreen.Speech) }, chevron = true) {
                        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                            val s = store.speech
                            val none = stringResource(R.string.gws_none)
                            if (s != null) {
                                Small("${stringResource(R.string.gws_asr)}: ${s.order.asr.joinToString(" → ") { it.name }.ifEmpty { none }}", AiTheme.tokens.text)
                                Small("${stringResource(R.string.gws_tts)}: ${s.order.tts.joinToString(" → ") { it.name }.ifEmpty { none }}", AiTheme.tokens.text)
                            } else {
                                Small(store.speechError?.let { stringResource(R.string.gw_load_failed, it) } ?: stringResource(R.string.gw_loading))
                            }
                        }
                    }
                    Messages(store, GatewayStore.Card.Speech)
                }
                group(key = "pictures", header = picturesTitle, footer = { Text(stringResource(R.string.gwi_intro)) }) {
                    Cell(onClick = { nav.open(GatewayScreen.Pictures) }, chevron = true) {
                        Text(
                            if (g.imageModels.isEmpty()) stringResource(R.string.gwi_none) else g.imageModels.joinToString(", "),
                            color = AiTheme.tokens.text, modifier = Modifier.weight(1f), maxLines = 3, overflow = TextOverflow.Ellipsis,
                        )
                    }
                    Messages(store, GatewayStore.Card.Image)
                }
            }
            if (g.providers.isNotEmpty()) {
                group(
                    key = "runtimes", header = runtimesTitle,
                    footer = { Text(stringResource(if (g.offerClaude) R.string.gw_runtime_help else R.string.gw_runtime_help_no_claude)) },
                ) {
                    val pending = stringResource(R.string.gwm_pending)
                    NoteCell(
                        if (g.runtimes.isEmpty()) stringResource(R.string.gw_unused)
                        else stringResource(R.string.gw_used, g.runtimes.joinToString(", ") { if (it.loaded) it.runtime else "${it.runtime} ($pending)" }),
                    )
                    if (Gateway.offersClaude(g)) {
                        Cell {
                            Spacer(Modifier.weight(1f))
                            OutlinedButton(enabled = !store.isSaving, onClick = { scope.launch { store.addRuntime() } }) { Text(stringResource(R.string.gw_add_claude)) }
                        }
                    }
                    Messages(store, GatewayStore.Card.Runtimes)
                }
            }
            store.magpie?.let { m ->
                group(key = "magpie", header = "magpie") {
                    MagpieRow(m, store.isSaving, onAdd = { scope.launch { store.addMagpie(it) } }, onSave = { r, t -> scope.launch { store.saveMagpie(r, t) } })
                    Messages(store, GatewayStore.Card.Magpie)
                }
            }
        }
    }
}

/** What the page says before its groups: that it is reading, or why it could not. */
@Composable
private fun TopNotice(store: GatewayStore) {
    val error = store.error
    if (error != null) {
        Warning(stringResource(R.string.gw_load_failed, error))
    } else if (!store.loaded) {
        Cell {
            CircularProgressIndicator(Modifier.size(18.dp), strokeWidth = 2.dp, color = AiTheme.tokens.accent)
            Text(stringResource(R.string.hub_loading), color = AiTheme.tokens.secondaryText)
        }
    }
}

@Composable
private fun Overview(g: GatewayInfo) {
    val t = AiTheme.tokens
    Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 12.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Text(stringResource(R.string.gw_title), color = t.text, fontWeight = FontWeight.SemiBold)
        Small(stringResource(R.string.gw_intro))
        when {
            g.unavailable != null -> WarnText(stringResource(R.string.gw_unavailable, g.unavailable))
            !g.exists -> Small(stringResource(R.string.gw_empty))
            g.answers -> StateLine(ThemeTokens.success, stringResource(R.string.gw_up, g.models.size))
            else -> StateLine(ThemeTokens.warning, stringResource(R.string.gw_down, g.problem ?: ""))
        }
        if (g.readOnly != null) {
            WarnText(stringResource(R.string.gw_read_only, g.readOnly))
            g.text?.let { Code(it) }
        }
        Small(stringResource(R.string.gw_file, g.file))
    }
}

/** One provider on the first page: its state, its key's state; a tap opens it. */
@Composable
private fun ProviderCell(p: GatewayProvider, open: () -> Unit) {
    val t = AiTheme.tokens
    Cell(onClick = open, chevron = true) {
        Dot(stateColor(p))
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                Text(p.name, color = t.text, fontWeight = FontWeight.Medium)
                p.label?.let { Badge(it) }
            }
            Small(stateText(p))
            Small(keyText(p))
        }
    }
}

// A provider

@Composable
private fun ProviderScreen(store: GatewayStore, name: String) {
    val nav = LocalHubNav.current
    val scope = rememberCoroutineScope()
    val g = store.info
    val p = g?.provider(name)
    var open by remember { mutableStateOf("") }
    HubScaffold(name) { padding ->
        HubList(padding, onRefresh = { store.refresh() }) {
            if (g == null || p == null) {
                group(key = "gone") { TopNotice(store); Messages(store, GatewayStore.Card.Providers) }
                return@HubList
            }
            val preset = g.preset(p.preset)
            val editable = g.editable
            group(key = "about") {
                Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 12.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        Dot(stateColor(p))
                        Text(stateText(p), color = AiTheme.tokens.text)
                        p.label?.let { Badge(it) }
                    }
                    Gateway.bases(p.messages, p.openai).takeIf { it.isNotEmpty() }?.let { Small(it) }
                    Small(keyText(p))
                    val kinds = kindNames()
                    Small(
                        if (p.models.isEmpty()) stringResource(R.string.gw_no_models)
                        else stringResource(R.string.gw_models, p.models.size, Gateway.modelSummary(p) { kinds.getValue(it) }),
                    )
                    Serves(p)
                }
            }
            if (p.prices != null && p.models.isNotEmpty()) {
                group(key = "prices", footer = { Text(stringResource(R.string.gw_price_unit)) }) { PriceList(p) }
            }
            // The vendor's base for speech or pictures that the preset leaves out: one tap here.
            val offer = if (editable && preset != null && p.openai == null) Gateway.offerBase(preset, Gateway.siteOf(preset.sites, p.messages), "") else null
            if (offer != null && preset != null) {
                group(key = "offer") {
                    OpenaiOffer(preset, Gateway.siteOf(preset.sites, p.messages), offer, store.isSaving, padded = true) { scope.launch { store.useOffer(p, offer) } }
                }
            }
            val costNote: (@Composable () -> Unit)? = if (store.tests[p.name] == null && p.messages != null) costNoteText else null
            group(key = "test", footer = costNote) {
                val testing = p.name in store.testing
                Cell {
                    Text(stringResource(R.string.gw_test), color = AiTheme.tokens.text, modifier = Modifier.weight(1f))
                    OutlinedButton(enabled = !testing && !store.isSaving, onClick = { scope.launch { store.test(p) } }) {
                        Text(stringResource(if (testing) R.string.gw_testing else R.string.gw_test))
                    }
                }
                store.tests[p.name]?.forEach { r ->
                    Cell {
                        Dot(if (r.ok) ThemeTokens.success else ThemeTokens.danger)
                        Column(Modifier.weight(1f)) {
                            Text(r.base, color = AiTheme.tokens.text, fontWeight = FontWeight.Medium)
                            Small(if (r.ok) stringResource(R.string.gw_test_ok, r.ms, r.detail ?: "") else stringResource(R.string.gw_test_fail, r.ms, r.error ?: ""))
                        }
                    }
                }
            }
            if (editable) {
                group(key = "actions") {
                    ActionCell(stringResource(R.string.gw_edit), enabled = !store.isSaving) { nav.open(GatewayScreen.Edit(p.name)) }
                    Divider()
                    ActionCell(stringResource(R.string.gw_replace_key), enabled = !store.isSaving && Gateway.canReplaceKey(p)) { open = if (open == "key") "" else "key" }
                    if (open == "key") KeyForm(store.isSaving) { key -> scope.launch { if (store.replaceKey(p, key)) open = "" } }
                    Divider()
                    ActionCell(stringResource(if (p.disabled) R.string.gw_turn_on else R.string.gw_turn_off), enabled = !store.isSaving) { scope.launch { store.toggle(p) } }
                    Divider()
                    ActionCell(stringResource(R.string.gw_remove), enabled = !store.isSaving, danger = true) { open = if (open == "remove") "" else "remove" }
                    if (open == "remove") RemoveForm(p, store.isSaving, onCancel = { open = "" }) { delete ->
                        scope.launch { if (store.remove(p, delete)) nav.back() }
                    }
                    Messages(store, GatewayStore.Card.Providers)
                }
            } else {
                group(key = "messages") { Messages(store, GatewayStore.Card.Providers) }
            }
        }
    }
}

@Composable
private fun ActionCell(label: String, enabled: Boolean, danger: Boolean = false, onClick: () -> Unit) {
    Cell(onClick = onClick, enabled = enabled) {
        Text(label, color = if (danger) ThemeTokens.danger else AiTheme.tokens.accent)
    }
}

/** What a provider can serve, each kind, or why not. */
@Composable
private fun Serves(p: GatewayProvider) {
    val names = kindNames()
    FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Small(stringResource(R.string.gw_serves))
        for (k in GatewayKind.entries) {
            val can = k in p.can
            Chip((if (can) "✓ " else "✕ ") + names.getValue(k), on = can, description = if (can) null else "${names.getValue(k)}: ${p.why[k] ?: ""}")
        }
    }
    p.why.filterKeys { it !in p.can && !p.why[it].isNullOrEmpty() }.forEach { (k, why) -> Small("${names.getValue(k)}: $why") }
}

/** Each model's price, its source under it; the unpriced ones named. */
@Composable
private fun PriceList(p: GatewayProvider) {
    val words = priceWords()
    val (priced, unpriced) = Gateway.priced(p)
    Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 10.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
        for ((m, v) in priced) {
            val shown = if (v.needsRate) stringResource(R.string.gw_price_needs_rate, Gateway.figures(v, "¥", words)) else Gateway.figures(v, "$", words)
            Text("$m $shown", style = MaterialTheme.typography.bodySmall, color = if (v.needsRate) ThemeTokens.warning else AiTheme.tokens.text)
            val symbol = if (v.needsRate && v.currency == "CNY") "¥" else "$"
            val notes = listOfNotNull(
                v.cacheRead?.let { stringResource(R.string.gw_price_cache, Gateway.money(it, symbol), Gateway.money(v.cacheWrite ?: v.input ?: 0.0, symbol)) },
                if (v.longPrompt) stringResource(R.string.gw_price_tiers) else null,
                stringResource(R.string.gw_price_source, v.source),
                v.checkedAt?.let { stringResource(R.string.gw_price_checked, Gateway.utc(it)) },
                if (v.printed != null && !v.needsRate) stringResource(R.string.gw_price_printed, Gateway.figures(v.printed, "¥", words)) else null,
            )
            Small(notes.joinToString(" · "))
        }
        if (unpriced.isNotEmpty()) Text(stringResource(R.string.gw_unpriced, unpriced.joinToString(", ")), style = MaterialTheme.typography.bodySmall, color = ThemeTokens.warning)
    }
}

@Composable
private fun priceWords(): Gateway.PriceWords {
    val image = stringResource(R.string.gw_per_image, "\u0000")
    val minute = stringResource(R.string.gw_per_minute, "\u0000")
    val chars = stringResource(R.string.gw_per_million_chars, "\u0000")
    return object : Gateway.PriceWords {
        override fun perImage(v: String) = image.replace("\u0000", v)
        override fun perMinute(v: String) = minute.replace("\u0000", v)
        override fun perMillionChars(v: String) = chars.replace("\u0000", v)
    }
}

private val costNoteText: @Composable () -> Unit = { Text(stringResource(R.string.gw_test_cost)) }

/** Where Model Watch's prices came from, the CNY rate, and the rows not used. */
@Composable
private fun WatchNote(w: dev.aispace.android.core.GatewayWatch) {
    val checkedWord = stringResource(R.string.gw_price_checked, "\u0000")
    val checked = { at: String -> checkedWord.replace("\u0000", Gateway.utc(at)) }
    val parts = ArrayList<String>()
    parts += if (w.syncedAt != null) {
        stringResource(R.string.gw_watch_from, Gateway.utc(w.syncedAt), w.sources.joinToString("; ") { s -> "${s.name} (${s.currency}${s.checkedAt?.let { ", ${checked(it)}" } ?: ""})" })
    } else {
        stringResource(R.string.gw_watch_none)
    }
    if (w.rate != null) parts += stringResource(R.string.gw_rate_set, w.rate.toString(), w.rateFrom ?: "")
    w.rateError?.let { parts += it }
    if (w.needsRate) parts += stringResource(R.string.gw_rate_missing, "SPACE_GATEWAY_USD_PER_CNY")
    if (w.skipped.isNotEmpty()) parts += stringResource(R.string.gw_watch_skipped, w.skipped.joinToString(", "))
    Text(parts.joinToString(" "))
}

/** A key field: written, never read back, never suggested or saved by the keyboard. */
@Composable
internal fun KeyField(value: String, onValueChange: (String) -> Unit, label: String, enabled: Boolean, placeholder: String? = null, onDone: (() -> Unit)? = null) {
    OutlinedTextField(
        value = value,
        onValueChange = onValueChange,
        label = { Text(label) },
        placeholder = placeholder?.let { { Text(it) } },
        singleLine = true,
        enabled = enabled,
        visualTransformation = PasswordVisualTransformation(),
        keyboardOptions = KeyboardOptions(
            keyboardType = KeyboardType.Password,
            autoCorrectEnabled = false,
            capitalization = KeyboardCapitalization.None,
            imeAction = ImeAction.Done,
        ),
        keyboardActions = androidx.compose.foundation.text.KeyboardActions(onDone = { onDone?.invoke() }),
        modifier = Modifier.fillMaxWidth(),
    )
}

/** Replacing a key: the field is emptied the moment the key is sent. */
@Composable
private fun KeyForm(busy: Boolean, onSave: (String) -> Unit) {
    // Plain `remember`: the key is never written to the saved instance state.
    var key by remember { mutableStateOf("") }
    val send = {
        val k = key.trim()
        key = ""
        if (k.isNotEmpty()) onSave(k)
    }
    Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        KeyField(key, { key = it }, stringResource(R.string.gw_new_key), enabled = !busy, onDone = { if (!busy) send() })
        Row {
            Spacer(Modifier.weight(1f))
            Button(enabled = !busy && key.isNotBlank(), onClick = send) { Text(stringResource(R.string.gwm_save)) }
        }
    }
}

/** Removing a provider: what names it goes too, and whether its stored key does. */
@Composable
private fun RemoveForm(p: GatewayProvider, busy: Boolean, onCancel: () -> Unit, onRemove: (Boolean) -> Unit) {
    var delete by remember(p.name) { mutableStateOf(Gateway.deletesKeyByDefault(p)) }
    Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        if (p.usedByGroups.isNotEmpty() || p.usedByTiers.isNotEmpty()) {
            WarnText(stringResource(R.string.gw_remove_used, p.usedByGroups.joinToString(", ").ifEmpty { "—" }, p.usedByTiers.joinToString(", ").ifEmpty { "—" }))
        }
        if (p.key.inWorkspace) {
            Row(Modifier.clickable(enabled = !busy) { delete = !delete }, verticalAlignment = Alignment.CenterVertically) {
                Checkbox(checked = delete, onCheckedChange = { delete = it }, enabled = !busy)
                Text(stringResource(R.string.gw_remove_key, p.key.variable ?: ""), style = MaterialTheme.typography.bodyMedium, color = AiTheme.tokens.text)
            }
        } else if (p.key.fromEnvironment) {
            Small(stringResource(R.string.gw_remove_key_env, p.key.variable ?: ""))
        }
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Spacer(Modifier.weight(1f))
            TextButton(enabled = !busy, onClick = onCancel) { Text(stringResource(R.string.gw_cancel)) }
            Button(
                enabled = !busy, onClick = { onRemove(delete) },
                colors = androidx.compose.material3.ButtonDefaults.buttonColors(containerColor = ThemeTokens.danger),
            ) { Text(stringResource(R.string.gw_remove_confirm, p.name)) }
        }
    }
}

// Adding and editing

@Composable
private fun AddProviderScreen(store: GatewayStore) {
    val nav = LocalHubNav.current
    val scope = rememberCoroutineScope()
    val g = store.info
    HubScaffold(stringResource(R.string.gw_add)) { padding ->
        HubList(padding, onRefresh = { store.refresh() }) {
            if (g == null) return@HubList
            group(key = "add", footer = { Text(stringResource(R.string.gw_key_where)) }) {
                AddProviderForm(g, store) { draft, key ->
                    scope.launch { if (store.addProvider(draft, key)) nav.back() }
                }
                Messages(store, GatewayStore.Card.Providers)
            }
        }
    }
}

@Composable
private fun AddProviderForm(g: GatewayInfo, store: GatewayStore, onAdd: (Gateway.NewProvider, String?) -> Unit) {
    val taken = g.providers.map { it.name }
    val busy = store.isSaving
    var preset by remember { mutableStateOf(g.presets.firstOrNull()) }
    var draft by remember { mutableStateOf(Gateway.NewProvider(preset, Gateway.freeName(preset?.name ?: "", taken), models = preset?.defaults ?: emptyList())) }
    // The key lives in this form only, and is emptied when it is sent.
    var key by remember { mutableStateOf("") }
    var advanced by remember { mutableStateOf(false) }
    val p = draft.preset
    val custom = p == null
    val customLabel = stringResource(R.string.gw_custom)
    Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 12.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
        PickRow(
            label = stringResource(R.string.gw_vendor),
            shown = p?.label ?: customLabel,
            enabled = !busy,
            options = g.presets.map { PickOption(it.name, it.label) } + PickOption("", customLabel),
            selected = p?.name ?: "",
        ) { name ->
            val q = g.presets.firstOrNull { it.name == name }
            preset = q
            draft = Gateway.NewProvider(q, Gateway.freeName(q?.name ?: "", taken), models = q?.defaults ?: emptyList())
            advanced = false
        }
        Field(draft.name, { draft = draft.copy(name = it.lowercase()) }, stringResource(R.string.gw_name), enabled = !busy)
        KeyField(key, { key = it }, stringResource(R.string.gw_key), enabled = !busy, placeholder = if (custom) stringResource(R.string.gw_key_optional) else null)
        if (p?.sites != null) {
            SiteSwitch(Gateway.siteOf(p.sites, draft.messages.trim().ifEmpty { p.messages }), busy) { site ->
                draft = draft.copy(messages = Gateway.siteBase(p, site))
            }
        }
        if (custom || advanced) {
            Field(draft.messages, { draft = draft.copy(messages = it) }, stringResource(R.string.gw_messages_base), enabled = !busy, placeholder = p?.messages ?: "https://…/anthropic", url = true)
            Field(draft.openai, { draft = draft.copy(openai = it) }, stringResource(R.string.gw_openai_base), enabled = !busy, placeholder = p?.openai ?: "https://…/v1", url = true)
            if (custom) {
                PickRow(
                    label = stringResource(R.string.gw_auth),
                    shown = if (draft.auth == "x-api-key") "x-api-key" else "Authorization: Bearer",
                    enabled = !busy,
                    options = listOf(PickOption("bearer", "Authorization: Bearer"), PickOption("x-api-key", "x-api-key")),
                    selected = draft.auth,
                ) { draft = draft.copy(auth = it) }
            }
        } else {
            Small(Gateway.bases(draft.messages.trim().ifEmpty { p?.messages }, p?.openai))
            Text(
                stringResource(R.string.gw_other_base), color = AiTheme.tokens.accent, style = MaterialTheme.typography.bodySmall,
                modifier = Modifier.clickable { advanced = true },
            )
        }
        ModelChooser(
            selected = draft.models, onChange = { draft = draft.copy(models = it) },
            kinds = draft.kinds, onKinds = { draft = draft.copy(kinds = it) }, busy = busy,
        ) { store.fetchModels(draft.target(key)) }
        val site = p?.let { Gateway.siteOf(it.sites, draft.messages.trim().ifEmpty { it.messages }) }
        val offer = Gateway.offerBase(p, site, draft.openai)
        if (p != null && offer != null) {
            OpenaiOffer(p, site, offer, busy) {
                draft = draft.copy(openai = offer)
                advanced = true
            }
        }
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Spacer(Modifier.weight(1f))
            Button(enabled = !busy && draft.ready(taken, key.isNotBlank()), onClick = {
                val k = key.trim().ifEmpty { null }
                key = ""
                onAdd(draft, k)
            }) { Text(stringResource(R.string.gw_add_confirm)) }
        }
    }
}

@Composable
private fun EditProviderScreen(store: GatewayStore, name: String) {
    val nav = LocalHubNav.current
    val scope = rememberCoroutineScope()
    val g = store.info
    val p = g?.provider(name)
    HubScaffold(name) { padding ->
        HubList(padding, onRefresh = { store.refresh() }) {
            if (g == null || p == null) return@HubList
            group(key = "edit") {
                EditForm(p, g.preset(p.preset), store) { body -> scope.launch { if (store.editProvider(p, body)) nav.back() } }
                Messages(store, GatewayStore.Card.Providers)
            }
        }
    }
}

@Composable
private fun EditForm(p: GatewayProvider, preset: GatewayPreset?, store: GatewayStore, onSave: (org.json.JSONObject) -> Unit) {
    val busy = store.isSaving
    var models by remember(p.name) { mutableStateOf(p.models) }
    var kinds by remember(p.name) { mutableStateOf(p.kinds) }
    var messages by remember(p.name) { mutableStateOf(p.messages ?: "") }
    var openai by remember(p.name) { mutableStateOf(p.openai ?: "") }
    val sites = preset?.sites
    Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 12.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
        ModelChooser(models, { models = it }, kinds, { kinds = it }, busy) { store.fetchModels(Gateway.modelsBody(p.name)) }
        Small(stringResource(R.string.gw_kind_help))
        if (sites != null) SiteSwitch(Gateway.siteOf(sites, messages.trim()), busy) { messages = sites[it] ?: "" }
        Field(messages, { messages = it }, stringResource(R.string.gw_messages_base), enabled = !busy, url = true)
        Field(openai, { openai = it }, stringResource(R.string.gw_openai_base), enabled = !busy, url = true)
        if (preset != null && p.openai == null) {
            val site = Gateway.siteOf(sites, messages.trim().ifEmpty { preset.messages })
            Gateway.offerBase(preset, site, openai)?.let { base -> OpenaiOffer(preset, site, base, busy) { openai = base } }
        }
        if (p.preset != null) Small(stringResource(R.string.gw_base_clear))
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Spacer(Modifier.weight(1f))
            Button(enabled = !busy, onClick = { onSave(Gateway.editBody(p, models, kinds, messages, openai)) }) { Text(stringResource(R.string.gwm_save)) }
        }
    }
}

/** International / China: one account works on one site only, so the key decides which. */
@Composable
private fun SiteSwitch(current: GatewaySite?, busy: Boolean, onPick: (GatewaySite) -> Unit) {
    Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
        Small(stringResource(R.string.gw_site))
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            for (s in GatewaySite.entries) {
                val label = stringResource(if (s == GatewaySite.Intl) R.string.gw_site_intl else R.string.gw_site_cn)
                if (current == s) Button(enabled = !busy, onClick = { onPick(s) }) { Text(label) }
                else OutlinedButton(enabled = !busy, onClick = { onPick(s) }) { Text(label) }
            }
        }
        Small(stringResource(R.string.gw_site_note))
    }
}

/** A vendor's OpenAI-style base its preset leaves out: offered, never added by itself. */
@Composable
private fun OpenaiOffer(p: GatewayPreset, site: GatewaySite?, base: String, busy: Boolean, padded: Boolean = false, onUse: () -> Unit) {
    val uri = LocalUriHandler.current
    val offer = p.offer ?: return
    Column(Modifier.fillMaxWidth().padding(horizontal = if (padded) 16.dp else 0.dp, vertical = 8.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Small(stringResource(R.string.gw_offer, offerNote(p.name, offer.note)), AiTheme.tokens.text)
        Small(stringResource(R.string.gw_offer_key))
        if (offer.source.startsWith("https://")) {
            Text(
                stringResource(R.string.gw_offer_source), color = AiTheme.tokens.accent, style = MaterialTheme.typography.bodySmall,
                modifier = Modifier.clickable { runCatching { uri.openUri(offer.source) } },
            )
        }
        if (Gateway.offerElsewhere(p, site)) WarnText(stringResource(R.string.gw_offer_other_site))
        OutlinedButton(enabled = !busy, onClick = onUse) { Text(stringResource(R.string.gw_offer_use, base), maxLines = 2, overflow = TextOverflow.Ellipsis) }
    }
}

@Composable
private fun offerNote(preset: String, note: String): String = when (preset) {
    "zhipu" -> stringResource(R.string.gw_offer_note_zhipu)
    "zai" -> stringResource(R.string.gw_offer_note_zai)
    "minimax" -> stringResource(R.string.gw_offer_note_minimax)
    "ark" -> stringResource(R.string.gw_offer_note_ark)
    "ark-plan" -> stringResource(R.string.gw_offer_note_ark_plan)
    else -> note
}

/**
 * Which models a provider exposes: the vendor's list (or its documented ids where it has none),
 * each ticked or not with its kind, plus ids typed by hand. Refresh asks the vendor again.
 */
@Composable
private fun ModelChooser(
    selected: List<String>,
    onChange: (List<String>) -> Unit,
    kinds: Map<String, GatewayKind>,
    onKinds: (Map<String, GatewayKind>) -> Unit,
    busy: Boolean,
    fetch: suspend () -> GatewayModelList,
) {
    val scope = rememberCoroutineScope()
    var list by remember { mutableStateOf<GatewayModelList?>(null) }
    var loading by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    var typed by remember { mutableStateOf("") }
    val names = kindNames()
    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text(stringResource(R.string.gw_models_pick), color = AiTheme.tokens.text, modifier = Modifier.weight(1f))
            OutlinedButton(enabled = !busy && !loading, onClick = {
                loading = true
                error = null
                scope.launch {
                    try {
                        val l = fetch()
                        list = l
                        onKinds(Gateway.mergeKinds(l.kinds, kinds))
                    } catch (e: GatewayStore.ModelListError) {
                        error = e.message
                    } finally {
                        loading = false
                    }
                }
            }) {
                Text(stringResource(if (loading) R.string.gw_loading else if (list != null) R.string.gw_refresh else R.string.gw_load_models))
            }
        }
        list?.let { l ->
            when {
                l.fromVendor -> Small(stringResource(R.string.gw_from_vendor, l.models.size))
                l.error != null -> WarnText(stringResource(R.string.gw_list_failed, l.error))
                else -> Small(stringResource(R.string.gw_no_list))
            }
        }
        error?.let { WarnText(it) }
        for (m in Gateway.allModels(list?.models, selected)) {
            val on = m in selected
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                Checkbox(checked = on, onCheckedChange = { onChange(Gateway.toggle(selected, m)) }, enabled = !busy)
                Text(m, color = AiTheme.tokens.text, style = MaterialTheme.typography.bodyMedium, modifier = Modifier.weight(1f), maxLines = 2, overflow = TextOverflow.Ellipsis)
                if (on) {
                    val k = kinds[m] ?: GatewayKind.Text
                    Chip(
                        names.getValue(k), on = true, enabled = !busy,
                        description = stringResource(R.string.gw_kind_aria, m, names.getValue(k), names.getValue(k.next)),
                    ) { onKinds(kinds + (m to k.next)) }
                }
            }
        }
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            val add = {
                val ids = Gateway.typedIds(typed)
                if (ids.isNotEmpty()) onChange((selected + ids).distinct())
                typed = ""
            }
            Box(Modifier.weight(1f)) {
                Field(typed, { typed = it }, stringResource(R.string.gw_type_models), enabled = !busy, onDone = add)
            }
            OutlinedButton(enabled = !busy && typed.isNotBlank(), onClick = add) { Text(stringResource(R.string.gw_add_model)) }
        }
    }
}

// Groups

@Composable
private fun GroupsScreen(store: GatewayStore) {
    val g = store.info
    val scope = rememberCoroutineScope()
    HubScaffold(stringResource(R.string.gw_groups)) { padding ->
        HubList(padding, onRefresh = { store.refresh() }) {
            if (g == null) return@HubList
            group(key = "groups", footer = { Text(stringResource(R.string.gw_groups_help)) }) {
                GroupsEditor(g, store.isSaving) { draft -> scope.launch { store.saveGroups(draft) } }
                Messages(store, GatewayStore.Card.Groups)
            }
        }
    }
}

/** Groups: a name and its members in order (tried in that order), reordered with ↑ ↓. */
@Composable
private fun GroupsEditor(g: GatewayInfo, busy: Boolean, onSave: (Map<String, List<String>>) -> Unit) {
    var draft by remember(g.groups) { mutableStateOf(g.groups) }
    var newName by remember { mutableStateOf("") }
    val editable = g.editable
    val candidates = Gateway.groupCandidates(g)
    val t = AiTheme.tokens
    Column(Modifier.fillMaxWidth().padding(vertical = 8.dp)) {
        if (draft.isEmpty()) NoteCell(stringResource(R.string.gw_no_groups))
        for ((name, members) in draft) {
            Row(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 4.dp), verticalAlignment = Alignment.CenterVertically) {
                Text(name, color = t.text, fontWeight = FontWeight.SemiBold, modifier = Modifier.weight(1f))
                if (editable) {
                    val inUse = Gateway.groupInUse(name, g.tiers)
                    TextButton(enabled = !busy && !inUse, onClick = { draft = draft - name }) { Text(stringResource(R.string.gw_remove), color = if (inUse) t.secondaryText else ThemeTokens.danger) }
                }
            }
            if (editable && Gateway.groupInUse(name, g.tiers)) Box(Modifier.padding(horizontal = 16.dp)) { Small(stringResource(R.string.gw_group_in_use)) }
            members.forEachIndexed { i, m ->
                Row(Modifier.fillMaxWidth().padding(start = 16.dp, end = 4.dp), verticalAlignment = Alignment.CenterVertically) {
                    Text("${i + 1}. $m", color = t.text, style = MaterialTheme.typography.bodyMedium, modifier = Modifier.weight(1f), maxLines = 1, overflow = TextOverflow.Ellipsis)
                    if (editable) {
                        Order(i, members.size, busy, onMove = { by -> draft = draft + (name to Gateway.moved(members, i, by)) }, removeLabel = stringResource(R.string.gw_remove_member)) {
                            draft = draft + (name to members.filter { it != m })
                        }
                    }
                }
            }
            if (editable) {
                val offered = candidates.filter { it !in members }
                if (offered.isNotEmpty()) {
                    Box(Modifier.padding(horizontal = 16.dp)) {
                        PickRow(stringResource(R.string.gw_add_member), "", !busy, offered.map { PickOption(it, it) }, null) { draft = draft + (name to members + it) }
                    }
                }
            }
            HorizontalDivider(Modifier.padding(start = 16.dp, top = 6.dp, bottom = 6.dp), color = t.hairline)
        }
        if (editable) {
            Row(Modifier.fillMaxWidth().padding(horizontal = 16.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Box(Modifier.weight(1f)) { Field(newName, { newName = it.lowercase() }, stringResource(R.string.gw_new_group), enabled = !busy) }
                OutlinedButton(enabled = !busy && Gateway.newGroupOk(newName, draft), onClick = {
                    draft = draft + (newName to emptyList())
                    newName = ""
                }) { Text(stringResource(R.string.gw_add_group)) }
            }
            val empty = Gateway.groupsHaveEmpty(draft)
            if (empty) Box(Modifier.padding(horizontal = 16.dp, vertical = 4.dp)) { Small(stringResource(R.string.gw_group_empty)) }
            Row(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp)) {
                Spacer(Modifier.weight(1f))
                Button(enabled = !busy && draft != g.groups && !empty, onClick = { onSave(draft) }) { Text(stringResource(R.string.gwm_save)) }
            }
        }
    }
}

/** ↑ ↓ ✕ for one place in an order. */
@Composable
internal fun Order(i: Int, size: Int, busy: Boolean, onMove: (Int) -> Unit, removeLabel: String, onRemove: () -> Unit) {
    IconButton(enabled = !busy && i > 0, onClick = { onMove(-1) }) { Icon(Icons.Filled.ArrowUpward, contentDescription = stringResource(R.string.gw_up1), modifier = Modifier.size(18.dp)) }
    IconButton(enabled = !busy && i < size - 1, onClick = { onMove(1) }) { Icon(Icons.Filled.ArrowDownward, contentDescription = stringResource(R.string.gw_down1), modifier = Modifier.size(18.dp)) }
    IconButton(enabled = !busy, onClick = onRemove) { Icon(Icons.Filled.Close, contentDescription = removeLabel, modifier = Modifier.size(18.dp)) }
}

// Tiers

/**
 * One picker per tier, from a gateway's list: its routing groups first, then its models. A saved
 * value the gateway no longer lists stays, marked and warned; while it does not answer the saved
 * values are only shown. [typed] adds a choice to type an id by hand (MachineClis.tsx `TierPickers`).
 */
@Composable
internal fun TierPickers(
    list: Gateway.PickList,
    start: Map<String, String>,
    empty: String,
    stale: String,
    saveLabel: String,
    mustChange: Boolean,
    needOne: Boolean,
    typed: Boolean,
    busy: Boolean,
    heading: String? = null,
    onSave: (Map<String, String>) -> Unit,
) {
    var picked by remember(start) { mutableStateOf(start) }
    var typing by remember(start) { mutableStateOf(emptySet<String>()) }
    val groupsHeader = stringResource(R.string.gwm_groups)
    val modelsHeader = stringResource(R.string.gwm_models)
    val typeId = stringResource(R.string.gw_type_id)
    Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
        heading?.let { Text(it, color = AiTheme.tokens.text, fontWeight = FontWeight.Medium) }
        for (tier in Gateway.TIER_NAMES) {
            val value = picked[tier] ?: ""
            val label = tierName(tier)
            if (tier in typing) {
                Field(value, { v -> picked = picked + (tier to v.trim()) }, label, enabled = !busy, placeholder = "provider/model")
            } else {
                val notListed = if (value.isNotEmpty() && value !in list.models) (if (list.running) stringResource(R.string.gwm_not_listed, value) else value) else null
                val options = ArrayList<PickOption>()
                options += PickOption("", empty)
                if (notListed != null) options += PickOption(value, notListed)
                if (list.groupChoices.isNotEmpty()) {
                    options += PickOption("", groupsHeader, header = true)
                    list.groupChoices.forEach { options += PickOption(it, stringResource(R.string.gwm_group_option, it)) }
                }
                if (list.modelChoices.isNotEmpty()) {
                    options += PickOption("", modelsHeader, header = true)
                    list.modelChoices.forEach { options += PickOption(it, it) }
                }
                if (typed) options += PickOption(TYPE_ID, typeId)
                val shown = when {
                    value.isEmpty() -> empty
                    notListed != null -> notListed
                    value in list.groups -> stringResource(R.string.gwm_group_option, value)
                    else -> value
                }
                PickRow(label, shown, enabled = !busy && list.running, options = options, selected = value) { v ->
                    if (v == TYPE_ID) typing = typing + tier else picked = picked + (tier to v)
                }
                if (list.stale(value)) WarnText(stale)
            }
        }
        Row {
            Spacer(Modifier.weight(1f))
            Button(enabled = !busy && Gateway.tiersSavable(picked, start, list, mustChange, needOne, typed), onClick = { onSave(picked) }) { Text(saveLabel) }
        }
    }
}

/** The value a picker takes to show a text field, for an id typed by hand (no model id starts with `_`). */
private const val TYPE_ID = "_type"

// magpie

/**
 * magpie on this machine: absent (a pointer), installed but not answering, answering (the tier
 * pickers and add), or used by runtimes (their tier pickers, saved to runtimes.yaml).
 */
@Composable
private fun MagpieRow(m: MagpieInfo, busy: Boolean, onAdd: (Map<String, String>) -> Unit, onSave: (String, Map<String, String>) -> Unit) {
    val pad = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 10.dp)
    when (m.state) {
        MagpieInfo.State.Absent -> Box(pad) { Small(stringResource(R.string.gwm_absent)) }
        MagpieInfo.State.Down -> Box(pad) { Small(listOfNotNull(stringResource(R.string.gwm_down, m.url), m.error).joinToString(" · ")) }
        MagpieInfo.State.NoModels -> Box(pad) { Small(stringResource(R.string.gwm_no_models, m.url)) }
        MagpieInfo.State.Up -> {
            Box(pad) { Small(stringResource(R.string.gwm_up, m.url, m.models.size), AiTheme.tokens.text) }
            MagpieTiers(m, null, busy) { onAdd(it) }
            Box(pad) { Small(stringResource(if (m.adds == "claude-code") R.string.gwm_adds_claude else R.string.gwm_adds_api)) }
        }
        MagpieInfo.State.Used -> {
            Box(pad) {
                Small(if (m.running) stringResource(R.string.gwm_used, m.url, m.runtimes.joinToString(", ")) else stringResource(R.string.gwm_down_saved, m.url), AiTheme.tokens.text)
            }
            for (pins in m.pins) MagpieTiers(m, pins, busy) { onSave(pins.runtime, it) }
        }
    }
}

/** magpie's pickers: a runtime's saved pins, or what adding it writes, from the suggested groups. */
@Composable
private fun MagpieTiers(m: MagpieInfo, pins: dev.aispace.android.core.GatewayPins?, busy: Boolean, onSave: (Map<String, String>) -> Unit) {
    val claude = (pins?.kind ?: m.adds) == "claude-code"
    val pending = stringResource(R.string.gwm_pending)
    TierPickers(
        list = m.pickList,
        start = pins?.models ?: m.suggested,
        heading = pins?.let { stringResource(R.string.gwm_runtime, it.runtime) + if (it.loaded) "" else " · $pending" },
        empty = stringResource(if (claude) R.string.gwm_claude_default else R.string.gwm_no_tier),
        stale = stringResource(R.string.gwm_stale_warn),
        saveLabel = stringResource(if (pins != null) R.string.gwm_save else R.string.gwm_add),
        mustChange = pins != null,
        needOne = !claude,
        typed = false,
        busy = busy,
        onSave = onSave,
    )
}

// Shared pieces

/** The message of the last change, in the group whose action wrote it. */
@Composable
internal fun Messages(store: GatewayStore, card: GatewayStore.Card) {
    if (store.where != card) return
    store.status?.let { NoteCell(it, AiTheme.tokens.text) }
    store.saveError?.let { Warning(it) }
}

@Composable
internal fun Small(text: String, color: androidx.compose.ui.graphics.Color = AiTheme.tokens.secondaryText) {
    Text(text, style = MaterialTheme.typography.bodySmall, color = color)
}

@Composable
internal fun WarnText(text: String) {
    Text(text, style = MaterialTheme.typography.bodySmall, color = ThemeTokens.warning)
}

@Composable
private fun StateLine(color: androidx.compose.ui.graphics.Color, text: String) {
    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        Dot(color)
        Text(text, style = MaterialTheme.typography.bodyMedium, color = AiTheme.tokens.text)
    }
}

@Composable
private fun Code(text: String) {
    Text(
        text, style = MaterialTheme.typography.bodySmall, fontFamily = FontFamily.Monospace, color = AiTheme.tokens.text,
        modifier = Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).clip(RoundedCornerShape(8.dp)).background(AiTheme.tokens.hairline).padding(8.dp),
        softWrap = false,
    )
}

@Composable
internal fun Divider() {
    HorizontalDivider(Modifier.padding(start = 16.dp), color = AiTheme.tokens.hairline)
}

/** A small rounded label; with [onClick] it can be tapped. */
@Composable
internal fun Chip(text: String, on: Boolean, enabled: Boolean = true, description: String? = null, onClick: (() -> Unit)? = null) {
    val t = AiTheme.tokens
    var m = Modifier.clip(RoundedCornerShape(50)).background(if (on) t.accent.copy(alpha = 0.14f) else t.hairline)
    if (onClick != null) m = m.clickable(enabled = enabled, onClick = onClick)
    if (description != null) m = m.semantics { contentDescription = description }
    Text(
        text, style = MaterialTheme.typography.labelSmall, fontWeight = FontWeight.Medium, maxLines = 1,
        color = if (on) t.text else t.secondaryText, modifier = m.padding(horizontal = 8.dp, vertical = 3.dp),
    )
}

/** A one-line text field; [url] keeps the keyboard from capitalising or correcting. */
@Composable
internal fun Field(value: String, onValueChange: (String) -> Unit, label: String, enabled: Boolean, placeholder: String? = null, url: Boolean = true, onDone: (() -> Unit)? = null) {
    OutlinedTextField(
        value = value,
        onValueChange = onValueChange,
        label = { Text(label) },
        placeholder = placeholder?.let { { Text(it) } },
        singleLine = true,
        enabled = enabled,
        keyboardOptions = KeyboardOptions(
            keyboardType = if (url) KeyboardType.Uri else KeyboardType.Text,
            autoCorrectEnabled = false,
            capitalization = KeyboardCapitalization.None,
            imeAction = ImeAction.Done,
        ),
        keyboardActions = androidx.compose.foundation.text.KeyboardActions(onDone = { onDone?.invoke() }),
        modifier = Modifier.fillMaxWidth(),
    )
}

/** One choice of a [PickRow]; a [header] names the choices under it and cannot be picked. */
internal data class PickOption(val value: String, val label: String, val header: Boolean = false)

/** A label and the value picked, opening a menu of [options]. */
@Composable
internal fun PickRow(label: String, shown: String, enabled: Boolean, options: List<PickOption>, selected: String?, pick: (String) -> Unit) {
    var open by remember { mutableStateOf(false) }
    val t = AiTheme.tokens
    Box {
        Row(
            Modifier.fillMaxWidth().clip(RoundedCornerShape(8.dp)).clickable(enabled = enabled) { open = true }.padding(vertical = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Text(label, color = if (enabled) t.text else t.secondaryText, modifier = Modifier.weight(1f))
            Text(shown, color = if (enabled) t.accent else t.secondaryText, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f, fill = false))
            Icon(Icons.Filled.UnfoldMore, contentDescription = null, tint = if (enabled) t.accent else t.secondaryText, modifier = Modifier.size(16.dp))
        }
        DropdownMenu(expanded = open, onDismissRequest = { open = false }) {
            for (o in options) {
                if (o.header) {
                    Text(o.label, style = MaterialTheme.typography.labelSmall, color = t.secondaryText, modifier = Modifier.padding(horizontal = 16.dp, vertical = 6.dp))
                } else {
                    DropdownMenuItem(
                        text = { Text(o.label + if (o.value == selected && selected.isNotEmpty()) "  ✓" else "") },
                        onClick = {
                            open = false
                            pick(o.value)
                        },
                    )
                }
            }
        }
    }
}

@Composable
private fun stateColor(p: GatewayProvider) = when (Gateway.state(p)) {
    Gateway.State.On -> ThemeTokens.success
    is Gateway.State.Resting -> ThemeTokens.warning
    else -> AiTheme.tokens.secondaryText
}

@Composable
private fun stateText(p: GatewayProvider): String = when (val s = Gateway.state(p)) {
    Gateway.State.On -> stringResource(R.string.gw_on)
    Gateway.State.TurnedOff -> stringResource(R.string.gw_turned_off)
    is Gateway.State.Off -> stringResource(R.string.gw_off, s.why)
    is Gateway.State.Resting -> stringResource(R.string.gw_resting, restKind(s.kind), Gateway.untilTime(s.until))
}

@Composable
private fun restKind(kind: String): String = when (kind) {
    "credit" -> stringResource(R.string.gw_rest_credit)
    "quota" -> stringResource(R.string.gw_rest_quota)
    "rate" -> stringResource(R.string.gw_rest_rate)
    "transport" -> stringResource(R.string.gw_rest_transport)
    else -> kind
}

@Composable
private fun keyText(p: GatewayProvider): String = when {
    p.key.fromEnvironment -> stringResource(R.string.gw_key_env, p.key.variable ?: "", Gateway.last4(p.key))
    p.key.inWorkspace -> stringResource(R.string.gw_key_set, Gateway.last4(p.key))
    p.key.variable != null -> stringResource(R.string.gw_key_missing, p.key.variable)
    else -> stringResource(R.string.gw_key_none)
}

@Composable
internal fun kindNames(): Map<GatewayKind, String> = mapOf(
    GatewayKind.Text to stringResource(R.string.gw_kind_text),
    GatewayKind.Asr to stringResource(R.string.gw_kind_asr),
    GatewayKind.Tts to stringResource(R.string.gw_kind_tts),
    GatewayKind.Image to stringResource(R.string.gw_kind_image),
)

@Composable
private fun tierName(tier: String): String = when (tier) {
    "basic" -> stringResource(R.string.gw_tier_basic)
    "junior" -> stringResource(R.string.gw_tier_junior)
    "intermediate" -> stringResource(R.string.gw_tier_intermediate)
    "advanced" -> stringResource(R.string.gw_tier_advanced)
    else -> tier
}

/** Where the runtimes through a model gateway get their tiers: Settings → Gateway (MachineClis.tsx `GatewayLink`). */
@Composable
internal fun GatewayLink(names: List<String>, onOpen: () -> Unit) {
    Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 10.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Text(stringResource(R.string.gw_link_title), color = AiTheme.tokens.text, fontWeight = FontWeight.Medium)
        Small(if (names.isNotEmpty()) stringResource(R.string.gw_link_used, names.joinToString(", ")) else stringResource(R.string.gw_link_none))
        Row {
            Spacer(Modifier.weight(1f))
            OutlinedButton(onClick = onOpen) { Text(stringResource(R.string.gw_open)) }
        }
    }
}
