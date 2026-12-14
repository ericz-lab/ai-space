@file:OptIn(ExperimentalMaterial3Api::class)

package dev.aispace.android.ui.shell

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowRight
import androidx.compose.material.icons.outlined.Storefront
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.SegmentedButton
import androidx.compose.material3.SegmentedButtonDefaults
import androidx.compose.material3.SingleChoiceSegmentedButtonRow
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import dev.aispace.android.AppModel
import dev.aispace.android.R
import dev.aispace.android.core.AppForms
import dev.aispace.android.core.CatalogueEntry
import dev.aispace.android.core.Connection
import dev.aispace.android.live.HubStore
import dev.aispace.android.ui.theme.AiTheme
import dev.aispace.android.ui.theme.ThemeTokens
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch

/*
 * The panel's two dialogs of its edit mode (src/web/AppForms.tsx), as the phone has them: add an
 * app (the App Store at the top, then a new app made by Studio or a link app), opened from a
 * screen's long-press menu; and the confirmation of an uninstall, from a tile's long-press menu.
 */

/** Add app, for the screen [screen]: what is made or linked is pinned there. */
@Composable
internal fun AddAppSheet(model: AppModel, connection: Connection, screen: String) {
    val t = AiTheme.tokens
    val scope = rememberCoroutineScope()
    var mode by remember { mutableStateOf("new") }
    var link by remember { mutableStateOf("") }
    var name by remember { mutableStateOf("") }
    var title by remember { mutableStateOf("") }
    var description by remember { mutableStateOf("") }
    var nameTouched by remember { mutableStateOf(false) }
    var err by remember { mutableStateOf<String?>(null) }
    var busy by remember { mutableStateOf(false) }
    val needName = stringResource(R.string.create_need_name)
    val needWhat = stringResource(R.string.create_need_what)
    val needLink = stringResource(R.string.add_need_link)
    val askTemplate = stringResource(R.string.create_ask, "\u0000", "\u0001")
    // What was typed is not lost to a stray swipe: the sheet only closes on Cancel, or when untouched.
    val dirty = link.isNotBlank() || title.isNotBlank() || name.isNotBlank() || description.isNotBlank()
    val sheet = rememberModalBottomSheetState(skipPartiallyExpanded = true, confirmValueChange = { !(busy || dirty) || it != androidx.compose.material3.SheetValue.Hidden })
    fun close() { if (!busy) model.addingApp = null }
    fun create() {
        val n = name.trim()
        if (!AppForms.validName(n)) { err = needName; return }
        if (description.isBlank()) { err = needWhat; return }
        err = null
        busy = true
        scope.launch {
            try {
                val made = model.admin(connection).create(n, title, description)
                busy = false
                model.addingApp = null
                model.appCreated(connection, made, screen, askTemplate.replace("\u0000", made.app).replace("\u0001", made.description))
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                err = HubStore.message(e)
                busy = false
            }
        }
    }
    fun save() {
        if (!AppForms.validLink(link)) { err = needLink; return }
        err = null
        busy = true
        scope.launch {
            try {
                val app = model.admin(connection).addLink(link)
                busy = false
                model.addingApp = null
                model.appAdded(connection, app, screen)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                err = HubStore.message(e)
                busy = false
            }
        }
    }
    ModalBottomSheet(onDismissRequest = { if (!busy && !dirty) close() }, sheetState = sheet, containerColor = t.solid) {
        Column(
            Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).imePadding().navigationBarsPadding().padding(horizontal = 20.dp).padding(bottom = 16.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Text(stringResource(R.string.add_title), style = MaterialTheme.typography.titleLarge, fontWeight = FontWeight.SemiBold, color = t.text)
                Text(stringResource(if (mode == "new") R.string.create_sub else R.string.add_sub), style = MaterialTheme.typography.bodySmall, color = t.secondaryText)
            }
            // The App Store first: signed apps from the catalog.
            Row(
                Modifier.fillMaxWidth().clip(RoundedCornerShape(14.dp)).clickable(enabled = !busy) { model.openStore(connection) }
                    .padding(vertical = 8.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Icon(Icons.Outlined.Storefront, contentDescription = null, tint = t.accent)
                Column(Modifier.weight(1f)) {
                    Text(stringResource(R.string.store_open_store), color = t.text, fontWeight = FontWeight.Medium)
                    Text(stringResource(R.string.store_open_store_hint), style = MaterialTheme.typography.bodySmall, color = t.secondaryText)
                }
                Icon(Icons.AutoMirrored.Filled.KeyboardArrowRight, contentDescription = null, tint = t.secondaryText)
            }
            SingleChoiceSegmentedButtonRow(Modifier.fillMaxWidth()) {
                listOf("new" to stringResource(R.string.create_tab), "link" to stringResource(R.string.add_tab)).forEachIndexed { i, (id, label) ->
                    SegmentedButton(
                        selected = mode == id,
                        onClick = { if (!busy) { mode = id; err = null } },
                        shape = SegmentedButtonDefaults.itemShape(i, 2),
                        icon = {},
                        label = { Text(label, maxLines = 1) },
                    )
                }
            }
            if (mode == "new") {
                OutlinedTextField(
                    value = title, enabled = !busy, singleLine = true,
                    onValueChange = { title = it; if (!nameTouched) name = AppForms.slug(it) },
                    label = { Text(stringResource(R.string.create_title)) },
                    placeholder = { Text(stringResource(R.string.create_title_placeholder)) },
                    modifier = Modifier.fillMaxWidth(),
                )
                OutlinedTextField(
                    value = name, enabled = !busy, singleLine = true,
                    onValueChange = { name = it; nameTouched = true },
                    label = { Text(stringResource(R.string.create_name)) },
                    placeholder = { Text("my-app") },
                    keyboardOptions = KeyboardOptions(autoCorrectEnabled = false, keyboardType = KeyboardType.Ascii),
                    modifier = Modifier.fillMaxWidth(),
                )
                OutlinedTextField(
                    value = description, enabled = !busy, minLines = 3,
                    onValueChange = { description = it },
                    label = { Text(stringResource(R.string.create_what)) },
                    placeholder = { Text(stringResource(R.string.create_what_placeholder)) },
                    modifier = Modifier.fillMaxWidth(),
                )
                Text(stringResource(R.string.create_hint), style = MaterialTheme.typography.bodySmall, color = t.secondaryText)
            } else {
                OutlinedTextField(
                    value = link, enabled = !busy, singleLine = true,
                    onValueChange = { link = it },
                    label = { Text(stringResource(R.string.add_link)) },
                    placeholder = { Text(stringResource(R.string.add_placeholder)) },
                    keyboardOptions = KeyboardOptions(autoCorrectEnabled = false, keyboardType = KeyboardType.Uri, imeAction = ImeAction.Done),
                    keyboardActions = KeyboardActions(onDone = { if (!busy) save() }),
                    modifier = Modifier.fillMaxWidth(),
                )
                Text(stringResource(R.string.add_hint), style = MaterialTheme.typography.bodySmall, color = t.secondaryText)
            }
            err?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = ThemeTokens.danger) }
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(10.dp, Alignment.End)) {
                TextButton(enabled = !busy, onClick = { close() }) { Text(stringResource(R.string.store_cancel)) }
                if (mode == "new") {
                    Button(enabled = !busy, onClick = { create() }) { Text(stringResource(if (busy) R.string.create_making else R.string.create_make)) }
                } else {
                    Button(enabled = !busy, onClick = { save() }) { Text(stringResource(if (busy) R.string.add_resolving else R.string.add_save)) }
                }
            }
        }
    }
}

/**
 * The confirmation of an uninstall: what happens to this app (its service, its directory, its
 * data), then the DELETE, through the hub for a peer's app.
 */
@Composable
internal fun UninstallDialog(model: AppModel, connection: Connection, entry: CatalogueEntry) {
    val facts = entry.app ?: return
    val scope = rememberCoroutineScope()
    var busy by remember { mutableStateOf(false) }
    var err by remember { mutableStateOf<String?>(null) }
    fun close() { if (!busy) model.uninstalling = null }
    AlertDialog(
        onDismissRequest = { close() },
        title = { Text(stringResource(R.string.uninstall_title, entry.displayTitle())) },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                entry.peer?.let { Text(stringResource(R.string.uninstall_on_peer, it), style = MaterialTheme.typography.bodySmall, color = AiTheme.tokens.secondaryText) }
                val lines = listOf(
                    facts.servicePort?.let { stringResource(R.string.uninstall_stop_service, it) } ?: stringResource(R.string.uninstall_no_service),
                    stringResource(if (facts.manifestOnly) R.string.uninstall_delete_link else R.string.uninstall_move_dir),
                    stringResource(R.string.uninstall_forget),
                )
                for (line in lines) Text("• $line", style = MaterialTheme.typography.bodyMedium)
                err?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = ThemeTokens.danger) }
            }
        },
        confirmButton = {
            TextButton(enabled = !busy, onClick = {
                busy = true
                err = null
                scope.launch {
                    try {
                        model.admin(connection).uninstall(facts.name, entry.peer)
                        busy = false
                        model.uninstalling = null
                        model.storeChanged(connection, dev.aispace.android.live.CatalogChange(facts.name, "removed"))
                    } catch (e: CancellationException) {
                        throw e
                    } catch (e: Exception) {
                        err = HubStore.message(e)
                        busy = false
                    }
                }
            }) { Text(stringResource(if (busy) R.string.uninstall_busy else R.string.uninstall_action), color = ThemeTokens.danger) }
        },
        dismissButton = { TextButton(enabled = !busy, onClick = { close() }) { Text(stringResource(R.string.store_cancel)) } },
    )
}
