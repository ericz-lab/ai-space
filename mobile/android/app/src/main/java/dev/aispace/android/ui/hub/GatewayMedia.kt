@file:OptIn(ExperimentalLayoutApi::class)

package dev.aispace.android.ui.hub

import android.graphics.BitmapFactory
import android.media.MediaDataSource
import android.media.MediaPlayer
import android.util.Base64
import androidx.compose.foundation.Image
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.PlayArrow
import androidx.compose.material3.Button
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import dev.aispace.android.R
import dev.aispace.android.core.Gateway
import dev.aispace.android.core.GatewayKind
import dev.aispace.android.core.SpeechCustom
import dev.aispace.android.core.SpeechInfo
import dev.aispace.android.core.SpeechItem
import dev.aispace.android.core.SpeechOrder
import dev.aispace.android.core.SpeechRole
import dev.aispace.android.live.GatewayStore
import dev.aispace.android.ui.theme.AiTheme
import dev.aispace.android.ui.theme.ThemeTokens
import kotlinx.coroutines.launch

/*
 * Settings → Gateway's Speech and Pictures groups (src/web/GatewayMedia.tsx,
 * docs/model-gateway.md#speech-group, #image-group). Every test runs on a tap only and costs a
 * little at the vendor.
 */

// Speech

@Composable
internal fun SpeechScreen(store: GatewayStore) {
    val nav = LocalHubNav.current
    val scope = rememberCoroutineScope()
    val asrTitle = stringResource(R.string.gws_asr_title)
    val ttsTitle = stringResource(R.string.gws_tts_title)
    HubScaffold(stringResource(R.string.gws_title)) { padding ->
        HubList(padding, onRefresh = { store.refresh() }) {
            val info = store.speech
            val draft = store.draft
            val g = store.info
            if (info == null || draft == null || g == null) {
                group(key = "loading") {
                    store.speechError?.let { Warning(stringResource(R.string.gw_load_failed, it)) } ?: NoteCell(stringResource(R.string.gw_loading))
                }
                return@HubList
            }
            val editable = g.editable
            val lock = !editable || info.readOnly != null || store.isSaving
            val addProvider = if (editable) ({ nav.open(GatewayScreen.Add) }) else null
            group(key = "providers", footer = { Text(stringResource(R.string.gws_intro)) }) {
                info.readOnly?.let { Box(Modifier.padding(16.dp)) { WarnText(stringResource(R.string.gws_read_only, it)) } }
                info.problem?.let { Box(Modifier.padding(16.dp)) { WarnText(it) } }
                val gw = Gateway.speechProviders(info)
                if (info.custom.isEmpty() && gw.isEmpty()) {
                    NoteCell(stringResource(R.string.gws_nothing))
                } else {
                    info.custom.forEachIndexed { i, c ->
                        if (i > 0) Divider()
                        CustomRow(store, c)
                    }
                    gw.forEachIndexed { i, p ->
                        if (i > 0 || info.custom.isNotEmpty()) Divider()
                        ProviderSpeechRow(store, p.name, p.label, Gateway.canGw(p, SpeechRole.Asr), Gateway.canGw(p, SpeechRole.Tts))
                    }
                }
                if (addProvider != null) {
                    Divider()
                    Cell(onClick = addProvider) { Text(stringResource(R.string.gw_add_can), color = AiTheme.tokens.accent) }
                }
            }
            for (role in SpeechRole.entries) {
                group(key = "order-${role.wire}", header = if (role == SpeechRole.Asr) asrTitle else ttsTitle) {
                    OrderEditor(info, draft, role, lock) { store.edit(it) }
                }
            }
            group(key = "save", footer = info.live?.let { live -> @Composable { LiveNote(live) } }) {
                store.after?.let { a ->
                    Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 10.dp), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                        val none = stringResource(R.string.gws_none)
                        Small(stringResource(R.string.gws_after))
                        Small("${stringResource(R.string.gws_asr)}: ${a.asr.joinToString(" → ").ifEmpty { none }}", AiTheme.tokens.text)
                        Small("${stringResource(R.string.gws_tts)}: ${a.tts.joinToString(" → ").ifEmpty { none }}", AiTheme.tokens.text)
                    }
                }
                if (editable && info.readOnly == null) {
                    Row(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        Spacer(Modifier.weight(1f))
                        TextButton(enabled = !store.isSaving && store.speechChanged, onClick = { store.cancelSpeech() }) { Text(stringResource(R.string.gw_cancel)) }
                        Button(enabled = !store.isSaving && store.speechChanged && Gateway.complete(draft), onClick = { scope.launch { store.saveSpeech() } }) {
                            Text(stringResource(R.string.gwm_save))
                        }
                    }
                }
                Messages(store, GatewayStore.Card.Speech)
                if (info.exists) Box(Modifier.padding(horizontal = 16.dp, vertical = 8.dp)) { Small(stringResource(R.string.gws_file, info.file)) }
            }
            group(key = "tests", footer = { Text(stringResource(R.string.gws_test_cost)) }) {
                store.clip?.let { ClipPlayer(it) }
                store.heard?.let { NoteCell(stringResource(R.string.gws_heard, it.text, it.ms), AiTheme.tokens.text) }
                store.speechTestError?.let { Warning(it) }
                if (store.clip == null && store.heard == null && store.speechTestError == null) NoteCell(stringResource(R.string.gws_need_clip))
            }
        }
    }
}

@Composable
private fun LiveNote(live: List<String>) {
    Text("${stringResource(R.string.gws_live)}: ${live.joinToString(" → ").ifEmpty { stringResource(R.string.gws_none) }} · ${stringResource(R.string.gws_live_note)}")
}

/** Where a custom provider is, in the page's words. */
@Composable
private fun whereOf(c: SpeechCustom): String? = when {
    c.located == false -> stringResource(R.string.gws_not_found)
    c.machine == null -> null
    c.machine.isNotEmpty() -> stringResource(R.string.gws_on_machine, c.machine)
    else -> stringResource(R.string.gws_here)
}

@Composable
private fun CustomRow(store: GatewayStore, c: SpeechCustom) {
    Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 10.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
        FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Text(c.name, color = AiTheme.tokens.text, fontWeight = FontWeight.Medium)
            Chip(stringResource(R.string.gws_custom), on = false)
            ServesChips(c.asr, c.tts, c.live)
        }
        val where = listOfNotNull(whereOf(c), c.off).joinToString(" · ")
        if (where.isNotEmpty()) {
            if (c.located == false || c.off != null) WarnText(where) else Small(where)
        }
        if (c.testable) TestButtons(store, c.name, c.asr, c.tts) { role -> store.testSpeech(role, custom = c.name) }
    }
}

@Composable
private fun ProviderSpeechRow(store: GatewayStore, name: String, label: String, asr: Boolean, tts: Boolean) {
    Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 10.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
        FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Text(name, color = AiTheme.tokens.text, fontWeight = FontWeight.Medium)
            if (label != name) Small(label)
            Chip(stringResource(R.string.gws_via_gateway), on = true)
            ServesChips(asr, tts, null)
        }
        TestButtons(store, name, asr, tts) { role -> store.testSpeech(role, gateway = name) }
    }
}

@Composable
private fun ServesChips(asr: Boolean, tts: Boolean, live: Boolean?) {
    Chip((if (asr) "✓ " else "✕ ") + stringResource(R.string.gws_asr), on = asr)
    Chip((if (tts) "✓ " else "✕ ") + stringResource(R.string.gws_tts), on = tts)
    if (live != null) Chip((if (live) "✓ " else "✕ ") + stringResource(R.string.gws_live), on = live)
}

/** Its TTS speaks; its ASR transcribes the last clip, so it waits for one. */
@Composable
private fun TestButtons(store: GatewayStore, name: String, asr: Boolean, tts: Boolean, test: suspend (SpeechRole) -> Unit) {
    val scope = rememberCoroutineScope()
    val busy = store.speechTesting != null
    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        if (tts) {
            OutlinedButton(enabled = !busy, onClick = { scope.launch { test(SpeechRole.Tts) } }) {
                Text(stringResource(if (store.speechTesting == "tts:$name") R.string.gw_testing else R.string.gws_test_tts))
            }
        }
        if (asr) {
            OutlinedButton(enabled = !busy && store.clip != null, onClick = { scope.launch { test(SpeechRole.Asr) } }) {
                Text(stringResource(if (store.speechTesting == "asr:$name") R.string.gw_testing else R.string.gws_test_asr))
            }
        }
    }
}

/** One role's order: first to last, each gateway item with its model and voice, and what can join it. */
@Composable
private fun OrderEditor(info: SpeechInfo, draft: SpeechOrder, role: SpeechRole, lock: Boolean, edit: (SpeechOrder) -> Unit) {
    val list = draft[role]
    val t = AiTheme.tokens
    if (list.isEmpty()) NoteCell(stringResource(R.string.gws_empty))
    list.forEachIndexed { i, item ->
        if (i > 0) Divider()
        val p = (item as? SpeechItem.Via)?.let { info.provider(it.gateway) }
        Column(Modifier.fillMaxWidth().padding(start = 16.dp, end = 4.dp, top = 6.dp, bottom = 6.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Column(Modifier.weight(1f)) {
                    Text(item.name, color = t.text, fontWeight = FontWeight.Medium)
                    val kind = when {
                        item is SpeechItem.Via -> " · ${stringResource(R.string.gws_via_gateway)}"
                        info.custom(item.name) != null -> " · ${stringResource(R.string.gws_custom)}"
                        else -> ""
                    }
                    Small(stringResource(if (i == 0) R.string.gws_first else R.string.gws_then) + kind)
                }
                if (!lock) {
                    Order(i, list.size, false, onMove = { by -> edit(draft.with(role, Gateway.moved(list, i, by))) }, removeLabel = stringResource(R.string.gws_take_out, item.name)) {
                        edit(draft.with(role, list.filterIndexed { j, _ -> j != i }))
                    }
                }
            }
            if (item is SpeechItem.Via && p == null) WarnText(stringResource(R.string.gws_gone))
            if (item is SpeechItem.Via && p != null) {
                Column(Modifier.padding(end = 12.dp)) {
                    val models = p.models(role)
                    if (models.isNotEmpty()) {
                        val options = (if (item.model !in models) listOf(item.model) else emptyList()) + models
                        PickRow(stringResource(R.string.gws_model), item.model, !lock, options.map { PickOption(it, it) }, item.model) { m ->
                            edit(Gateway.patch(info, draft, role, i, model = m))
                        }
                    } else {
                        Field(item.model, { edit(Gateway.patch(info, draft, role, i, model = it.trim())) }, stringResource(R.string.gws_model), enabled = !lock, placeholder = stringResource(R.string.gws_model_typed))
                    }
                    if (role == SpeechRole.Tts) {
                        val voices = p.voices[item.model] ?: emptyList()
                        val voice = item.voice ?: ""
                        if (voices.isNotEmpty() && !p.voicesOpen) {
                            PickRow(stringResource(R.string.gws_voice), voice, !lock, voices.map { PickOption(it, it) }, voice) { v ->
                                edit(Gateway.patch(info, draft, role, i, voice = v))
                            }
                        } else {
                            // The vendor's documented voices to pick from, and any other voice id it has (a cloned one) typed.
                            Field(voice, { edit(Gateway.patch(info, draft, role, i, voice = it)) }, stringResource(R.string.gws_voice), enabled = !lock, placeholder = stringResource(R.string.gws_voice_typed))
                            if (voices.isNotEmpty() && !lock) {
                                FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(4.dp), modifier = Modifier.padding(top = 4.dp)) {
                                    for (v in voices) Chip(v, on = v == voice) { edit(Gateway.patch(info, draft, role, i, voice = v)) }
                                }
                            }
                        }
                    }
                }
            }
        }
    }
    val more = Gateway.addable(info, draft, role)
    if (!lock && more.isNotEmpty()) {
        Divider()
        val custom = stringResource(R.string.gws_custom)
        val via = stringResource(R.string.gws_via_gateway)
        Box(Modifier.padding(horizontal = 16.dp)) {
            PickRow(
                stringResource(R.string.gws_add), "", true,
                more.map { PickOption(it.key, if (it.custom) "${it.item.name} · $custom" else "${it.item.name} · ${it.label} · $via") }, null,
            ) { key -> more.firstOrNull { it.key == key }?.let { edit(draft.with(role, list + it.item)) } }
        }
    }
}

/** The last TTS test's clip, played from memory. */
@Composable
private fun ClipPlayer(clip: GatewayStore.Clip) {
    val player = remember { MediaPlayer() }
    DisposableEffect(player) { onDispose { player.release() } }
    val bytes = remember(clip) { runCatching { Base64.decode(clip.audio, Base64.DEFAULT) }.getOrNull() }
    Cell {
        Column(Modifier.weight(1f)) {
            Small(stringResource(R.string.gws_spoke, clip.by, clip.ms), AiTheme.tokens.text)
        }
        OutlinedButton(enabled = bytes != null, onClick = {
            val b = bytes ?: return@OutlinedButton
            runCatching {
                player.reset()
                player.setDataSource(BytesSource(b))
                player.prepare()
                player.start()
            }
        }) {
            Icon(Icons.Filled.PlayArrow, contentDescription = null, modifier = Modifier.size(18.dp))
            Text(stringResource(R.string.gw_play))
        }
    }
}

private class BytesSource(private val bytes: ByteArray) : MediaDataSource() {
    override fun readAt(position: Long, buffer: ByteArray, offset: Int, size: Int): Int {
        if (position >= bytes.size) return -1
        val n = minOf(size, bytes.size - position.toInt())
        System.arraycopy(bytes, position.toInt(), buffer, offset, n)
        return n
    }

    override fun getSize(): Long = bytes.size.toLong()
    override fun close() {}
}

// Pictures

/**
 * The Pictures group: which providers can draw, their picture models (and adding one), and a test
 * picture from the model picked here. There is no picture tier: an app's picture call names its model.
 */
@Composable
internal fun PicturesScreen(store: GatewayStore) {
    val nav = LocalHubNav.current
    val scope = rememberCoroutineScope()
    var model by remember { mutableStateOf<String?>(null) }
    HubScaffold(stringResource(R.string.gwi_title)) { padding ->
        HubList(padding, onRefresh = { store.refresh() }) {
            val g = store.info ?: return@HubList
            val editable = g.editable
            group(key = "who", footer = { Text(stringResource(R.string.gwi_intro)) }) {
                g.providers.forEachIndexed { i, p ->
                    if (i > 0) Divider()
                    val can = GatewayKind.Image in p.can
                    Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 10.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            Dot(if (can) ThemeTokens.success else AiTheme.tokens.secondaryText)
                            Text(p.name, color = AiTheme.tokens.text, fontWeight = FontWeight.Medium)
                            Small(if (can) stringResource(R.string.gwi_can, p.imageCount) else p.why[GatewayKind.Image] ?: "")
                        }
                        if (editable && can) AddImageModel(p.imageOffer, p.models, store.isSaving) { m -> scope.launch { store.addImageModel(p, m) } }
                    }
                }
                if (g.imageModels.isEmpty()) {
                    if (g.providers.isNotEmpty()) Divider()
                    NoteCell(stringResource(R.string.gwi_none))
                    if (editable) Cell(onClick = { nav.open(GatewayScreen.Add) }) { Text(stringResource(R.string.gw_add_can), color = AiTheme.tokens.accent) }
                }
                // gateway.yaml from before: its picture tier loads and nothing reads it.
                g.tiers["image"]?.let { Box(Modifier.padding(16.dp)) { WarnText(stringResource(R.string.gwi_tier_ignored, it)) } }
                Messages(store, GatewayStore.Card.Image)
            }
            group(key = "test", footer = { Text(stringResource(R.string.gwi_url_rule)) }) {
                if (g.imageModels.isNotEmpty()) {
                    val picked = Gateway.imagePick(g.imageModels, model)
                    Box(Modifier.padding(horizontal = 16.dp)) {
                        PickRow(
                            stringResource(R.string.gwi_test_model),
                            if (picked in g.groups) stringResource(R.string.gwm_group_option, picked) else picked,
                            !store.pictureTesting,
                            g.imageModels.map { PickOption(it, if (it in g.groups) stringResource(R.string.gwm_group_option, it) else it) },
                            picked,
                        ) { model = it }
                    }
                    Cell {
                        Spacer(Modifier.weight(1f))
                        OutlinedButton(enabled = !store.pictureTesting && picked.isNotEmpty(), onClick = { scope.launch { store.testImage(picked) } }) {
                            Text(stringResource(if (store.pictureTesting) R.string.gw_testing else R.string.gwi_test))
                        }
                    }
                }
                Box(Modifier.padding(horizontal = 16.dp, vertical = 6.dp)) { Small(stringResource(R.string.gwi_test_cost)) }
                store.picture?.let { Picture(it) }
                store.pictureError?.let { Warning(it) }
            }
        }
    }
}

@Composable
private fun Picture(p: GatewayStore.Picture) {
    val bitmap = remember(p) { runCatching { Base64.decode(p.image, Base64.DEFAULT).let { BitmapFactory.decodeByteArray(it, 0, it.size) } }.getOrNull() }
    Column(Modifier.fillMaxWidth().padding(16.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
        if (bitmap != null) {
            Image(
                bitmap.asImageBitmap(), contentDescription = stringResource(R.string.gwi_alt),
                contentScale = ContentScale.Fit, modifier = Modifier.fillMaxWidth().heightIn(max = 320.dp),
            )
        }
        Small(stringResource(R.string.gwi_made, p.model, p.ms))
    }
}

/** A picture model for a provider that can draw: the ids its vendor documents, one tap each, or one typed. */
@Composable
private fun AddImageModel(offered: List<String>, taken: List<String>, busy: Boolean, onAdd: (String) -> Unit) {
    var id by remember { mutableStateOf("") }
    val typed = id.trim()
    if (offered.isNotEmpty()) {
        FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            for (m in offered) OutlinedButton(enabled = !busy, onClick = { onAdd(m) }) { Text(stringResource(R.string.gwi_add_offered, m), maxLines = 1, overflow = TextOverflow.Ellipsis) }
        }
    }
    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        val add = {
            if (typed.isNotEmpty() && typed !in taken) {
                onAdd(typed)
                id = ""
            }
        }
        Box(Modifier.weight(1f)) { Field(id, { id = it }, stringResource(R.string.gwi_add_placeholder), enabled = !busy, onDone = add) }
        OutlinedButton(enabled = !busy && typed.isNotEmpty() && typed !in taken, onClick = add) { Text(stringResource(R.string.gwi_add)) }
    }
}
