package dev.aispace.android.ui.hub

import android.content.Context
import android.net.Uri
import android.provider.OpenableColumns
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.filled.Language
import androidx.compose.material.icons.filled.NorthEast
import androidx.compose.material.icons.filled.UnfoldMore
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import dev.aispace.android.AppModel
import dev.aispace.android.R
import dev.aispace.android.core.Connection
import dev.aispace.android.core.ISO8601
import dev.aispace.android.core.PackageApp
import dev.aispace.android.core.Packages
import dev.aispace.android.core.SpaceApi
import dev.aispace.android.core.SpaceLink
import dev.aispace.android.core.Urls
import dev.aispace.android.live.PackagesStore
import dev.aispace.android.ui.theme.AiTheme
import dev.aispace.android.ui.theme.ThemeTokens
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/** An "are you sure" before a change: the panel's own dialog's words (Packages.tsx `sure`). */
private data class Ask(val title: String, val body: String, val confirm: String, val danger: Boolean, val work: () -> Unit)

/** A package file read from the picker, held until it is sent. */
private class PickedFile(val name: String, val data: ByteArray)

/**
 * The packages of this Space and of the Spaces it is connected to, and the connections
 * (src/web/Packages.tsx, docs/app-packages.md): installing or upgrading a package file, a package's
 * process (start, stop, restart, run mode), rolling back and uninstalling, and each connection's
 * switch, sharing, peer name, scopes and full trust; making and removing a connection. A change that
 * takes something away or grants full trust asks first.
 */
@Composable
internal fun PackagesPage(model: AppModel, connection: Connection, api: SpaceApi) {
    val scope = rememberCoroutineScope()
    val store = remember(api) { PackagesStore(api, scope) }
    var ask by remember { mutableStateOf<Ask?>(null) }
    LaunchedEffect(store) { store.refresh() }
    // An upload still installing is asked after every 3 s, as the panel does.
    val pending = store.pending
    LaunchedEffect(pending, store.isSaving) {
        if (pending == null || store.isSaving) return@LaunchedEffect
        while (store.pending != null) {
            store.check()
            delay(3_000)
        }
    }
    val sure: (Ask) -> Unit = { ask = it }
    HubScaffold(stringResource(R.string.hub_packages)) { padding ->
        val catalogue = store.catalogue
        val local = store.local
        val links = store.links
        val loaded = store.loaded
        val busy = store.isSaving
        HubList(padding, onRefresh = { store.refresh() }) {
            group(key = "install", headerContent = { Header(stringResource(R.string.packages_manage)) }) {
                HubNotice(store)
                if (pending != null) PendingCells(store, sure) else InstallCells(store)
            }
            group(
                key = "local",
                headerContent = { Header(stringResource(R.string.packages_local)) },
                footer = { catalogue?.spaceId?.let { Text("${stringResource(R.string.packages_identity)}: $it") } },
            ) {
                if (!loaded) {
                    Cell { CircularProgressIndicator(Modifier.size(18.dp), strokeWidth = 2.dp, color = AiTheme.tokens.accent) }
                } else if (local.isEmpty()) {
                    NoteCell(stringResource(R.string.hub_no_packages))
                }
            }
            for (app in local) {
                group(key = "app:${app.app}") { LocalPackage(model, connection, store, app, busy, sure) }
            }
            for (remote in catalogue?.remotes ?: emptyList()) {
                val apps = remote.apps ?: emptyList()
                group(
                    key = "remote:${remote.id}",
                    headerContent = { Header(stringResource(R.string.hub_shared_by, SpaceLink.name(remote, links))) },
                    footer = { if (remote.available == false) Text(stringResource(R.string.hub_not_answering)) },
                ) {
                    if (apps.isEmpty()) NoteCell(stringResource(R.string.hub_nothing_shared))
                    for (app in apps) PackageRow(model, connection, app, opens = remote.available != false)
                }
            }
            for (link in links) {
                group(
                    key = "link:${link.id}",
                    headerContent = { Header(stringResource(R.string.hub_connection_to, link.name)) },
                    footer = { Text(stringResource(R.string.hub_connection_footer)) },
                ) { LinkCells(store, link, busy, sure) }
            }
            group(key = "new-link", headerContent = { Header(stringResource(R.string.packages_add_connection)) }) { NewLinkCells(store) }
            group(key = "web", footer = { Text(stringResource(R.string.packages_web_panel_footer)) }) {
                Cell(onClick = { model.webPanelFromHub() }) {
                    Icon(Icons.Filled.Language, contentDescription = null, tint = AiTheme.tokens.accent)
                    Text(stringResource(R.string.hub_web_panel_button), color = AiTheme.tokens.accent)
                }
            }
        }
    }
    ask?.let { a ->
        AlertDialog(
            onDismissRequest = { ask = null },
            title = { Text(a.title) },
            text = { Text(a.body) },
            confirmButton = {
                TextButton(onClick = {
                    ask = null
                    a.work()
                }) { Text(a.confirm, color = if (a.danger) ThemeTokens.danger else AiTheme.tokens.accent) }
            },
            dismissButton = { TextButton(onClick = { ask = null }) { Text(stringResource(R.string.packages_cancel)) } },
        )
    }
}

// Installing

@Composable
private fun InstallCells(store: PackagesStore) {
    val scope = rememberCoroutineScope()
    val context = LocalContext.current
    var file by remember { mutableStateOf<PickedFile?>(null) }
    var fileError by remember { mutableStateOf<String?>(null) }
    var upgrade by rememberSaveable { mutableStateOf(false) }
    var unsigned by rememberSaveable { mutableStateOf(false) }
    val tooLarge = stringResource(R.string.packages_file_too_large)
    val unreadable = stringResource(R.string.packages_file_unreadable)
    // A .spaceapp has no registered type, so any file can be picked; the Space checks it.
    val picker = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
        if (uri == null) return@rememberLauncherForActivityResult
        scope.launch {
            fileError = null
            file = try {
                withContext(Dispatchers.IO) { read(context, uri) }
            } catch (e: TooLarge) {
                fileError = tooLarge
                null
            } catch (e: Exception) {
                fileError = unreadable.format(e.localizedMessage ?: e.toString())
                null
            }
        }
    }
    val busy = store.isSaving
    Cell(onClick = { picker.launch(arrayOf("*/*")) }, enabled = !busy) {
        Text(stringResource(R.string.packages_file), color = AiTheme.tokens.text)
        Text(
            file?.name ?: stringResource(R.string.packages_choose_file),
            color = AiTheme.tokens.accent, maxLines = 1, overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f), textAlign = androidx.compose.ui.text.style.TextAlign.End,
        )
    }
    fileError?.let { NoteCell(it, ThemeTokens.danger) }
    SwitchCell(stringResource(R.string.packages_upgrade), upgrade, enabled = !busy) { upgrade = it }
    SwitchCell(stringResource(R.string.packages_unsigned), unsigned, enabled = !busy) { unsigned = it }
    val picked = file
    Cell(
        onClick = {
            if (picked != null) scope.launch { if (store.install(picked.data, upgrade, unsigned)) file = null }
        },
        enabled = picked != null && !busy,
    ) {
        if (busy && picked != null) {
            CircularProgressIndicator(Modifier.size(18.dp), strokeWidth = 2.dp, color = AiTheme.tokens.accent)
            Text(stringResource(R.string.packages_working), color = AiTheme.tokens.secondaryText)
        } else {
            Text(stringResource(R.string.packages_install), color = AiTheme.tokens.accent)
        }
    }
}

private class TooLarge : Exception()

/** The picked file's name and bytes, refused past the Space's limit before it is read whole. */
private fun read(context: Context, uri: Uri): PickedFile {
    var name = uri.lastPathSegment ?: "package.spaceapp"
    var size = -1L
    context.contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE), null, null, null)?.use { c ->
        if (c.moveToFirst()) {
            c.getString(0)?.let { name = it }
            if (!c.isNull(1)) size = c.getLong(1)
        }
    }
    if (size > Packages.MAX_BYTES) throw TooLarge()
    // The size may be unknown or wrong: read at most one byte past the limit, never the whole file.
    val data = context.contentResolver.openInputStream(uri)?.use { Packages.readCapped(it) } ?: throw IllegalStateException(uri.toString())
    if (data.size > Packages.MAX_BYTES) throw TooLarge()
    return PickedFile(name, data)
}

/** An upload not seen settled: where it is, Check operation, and Clear this notice. */
@Composable
private fun PendingCells(store: PackagesStore, sure: (Ask) -> Unit) {
    val scope = rememberCoroutineScope()
    val state = store.pendingState
    val text = when {
        store.isSaving -> stringResource(R.string.packages_working)
        state != null -> operationState(state)
        store.notRecorded -> stringResource(R.string.packages_not_recorded)
        else -> stringResource(R.string.packages_uncertain)
    }
    Cell {
        if (store.isSaving || state?.let { Packages.isMoving(it) } == true) {
            CircularProgressIndicator(Modifier.size(18.dp), strokeWidth = 2.dp, color = AiTheme.tokens.accent)
        }
        Text(text, color = AiTheme.tokens.secondaryText, style = MaterialTheme.typography.bodyMedium)
    }
    if (!store.isSaving) {
        ActionText(stringResource(R.string.packages_check_operation)) { scope.launch { store.check() } }
        val title = stringResource(R.string.packages_dismiss_title)
        val body = stringResource(R.string.packages_dismiss_confirm)
        val label = stringResource(R.string.packages_dismiss)
        ActionText(label) { sure(Ask(title, body, label, danger = false) { store.dismiss() }) }
    }
}

// This Space's packages

@Composable
private fun LocalPackage(model: AppModel, connection: Connection, store: PackagesStore, app: PackageApp, busy: Boolean, sure: (Ask) -> Unit) {
    val scope = rememberCoroutineScope()
    val t = AiTheme.tokens
    PackageRow(model, connection, app, opens = true)
    val runtime = app.runtime
    val facts = buildList {
        add(runtimeState(app.state))
        runtime?.pid?.let { add("${stringResource(R.string.packages_runtime_pid)} $it") }
        runtime?.startedAt?.let { ISO8601.parse(it) }?.let { add("${stringResource(R.string.packages_runtime_since)} ${dateTime(it)}") }
    }.joinToString(" · ")
    Cell {
        Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(facts, style = MaterialTheme.typography.bodySmall, color = t.secondaryText)
            runtime?.unit?.let { Text("${stringResource(R.string.packages_runtime_unit)}: $it", style = MaterialTheme.typography.bodySmall, color = t.secondaryText) }
            runtime?.error?.takeIf { app.state != "running" }?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = ThemeTokens.danger) }
            app.offline?.let { o ->
                val none = stringResource(R.string.packages_none)
                Text(
                    "${stringResource(R.string.packages_offline)}: ${o.features.joinToString(" · ").ifEmpty { none }}\n" +
                        "${stringResource(R.string.packages_online)}: ${o.online.joinToString(" · ").ifEmpty { none }}",
                    style = MaterialTheme.typography.bodySmall, color = t.secondaryText,
                )
            }
            Text(
                stringResource(if (app.sourceIncluded == true) R.string.packages_source_yes else R.string.packages_source_no),
                style = MaterialTheme.typography.bodySmall, color = t.secondaryText,
            )
        }
    }
    if (app.hasProcess) {
        if (app.isRunning) {
            val title = stringResource(R.string.packages_stop_title)
            val body = stringResource(R.string.packages_stop_confirm)
            val label = stringResource(R.string.packages_stop)
            ActionText(label, enabled = !busy, danger = true) { sure(Ask(title, body, label, danger = true) { scope.launch { store.control(app.app, "stop") } }) }
        } else {
            ActionText(stringResource(R.string.packages_start), enabled = !busy && app.canStart) { scope.launch { store.control(app.app, "start") } }
        }
        ActionText(stringResource(R.string.packages_restart), enabled = !busy && app.canStart) { scope.launch { store.control(app.app, "restart") } }
        ModeMenu(app, enabled = !busy) { mode -> scope.launch { store.setMode(app, mode) } }
    }
    val retained = Packages.retained(store.operations, app.app)
    if (retained.isNotEmpty()) {
        val title = stringResource(R.string.packages_rollback_title)
        val body = stringResource(R.string.packages_rollback_confirm)
        val label = stringResource(R.string.packages_rollback)
        PickMenu(label, retained.map { "${it.version ?: ""} · ${it.id.take(8)}" }, enabled = !busy) { i ->
            sure(Ask(title, body, label, danger = false) { scope.launch { store.rollback(app.app, retained[i].id) } })
        }
    }
    val title = stringResource(R.string.packages_remove_title)
    val body = stringResource(R.string.packages_remove_confirm)
    val label = stringResource(R.string.packages_remove)
    ActionText(label, enabled = !busy, danger = true) { sure(Ask(title, body, label, danger = true) { scope.launch { store.remove(app.app) } }) }
}

@Composable
private fun PackageRow(model: AppModel, connection: Connection, app: PackageApp, opens: Boolean) {
    val url = if (opens && app.page != false) app.url?.let { Urls.resolve(connection.url, it) } else null
    val title = app.title ?: app.app
    Cell(onClick = url?.let { { model.openFromHub(it, title, connection) } }) {
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(title, color = AiTheme.tokens.text)
            Text(listOfNotNull(app.version, app.state).joinToString(" · "), style = MaterialTheme.typography.bodySmall, color = AiTheme.tokens.secondaryText)
        }
        if (url != null) Icon(Icons.Filled.NorthEast, contentDescription = null, tint = AiTheme.tokens.secondaryText, modifier = Modifier.size(14.dp))
    }
}

/** Run mode: the three ways, the package's own marked; picking its own saves `default`. */
@Composable
private fun ModeMenu(app: PackageApp, enabled: Boolean, pick: (String) -> Unit) {
    val declared = app.runtime?.declaredMode
    val labels = Packages.MODES.map { m ->
        val text = modeText(m)
        if (m == declared) "$text (${stringResource(R.string.packages_mode_declared)})" else text
    }
    var open by remember { mutableStateOf(false) }
    val current = app.runtime?.mode
    Box {
        Cell(onClick = { open = true }, enabled = enabled) {
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Text(stringResource(R.string.packages_mode), color = AiTheme.tokens.text)
                Packages.MODES.indexOf(current).takeIf { it >= 0 }?.let {
                    Text(labels[it], style = MaterialTheme.typography.bodySmall, color = AiTheme.tokens.accent)
                }
            }
            Icon(Icons.Filled.UnfoldMore, contentDescription = null, tint = AiTheme.tokens.accent, modifier = Modifier.size(16.dp))
        }
        DropdownMenu(expanded = open, onDismissRequest = { open = false }) {
            Packages.MODES.forEachIndexed { i, m ->
                DropdownMenuItem(
                    text = { Text(labels[i]) },
                    onClick = {
                        open = false
                        if (m != current) pick(m)
                    },
                    trailingIcon = if (m == current) ({ Icon(Icons.Filled.Check, contentDescription = null) }) else null,
                )
            }
        }
    }
}

/** A row that opens a menu of [choices]. */
@Composable
private fun PickMenu(label: String, choices: List<String>, enabled: Boolean, pick: (Int) -> Unit) {
    var open by remember { mutableStateOf(false) }
    Box {
        Cell(onClick = { open = true }, enabled = enabled) {
            Text(label, color = AiTheme.tokens.accent, modifier = Modifier.weight(1f))
            Icon(Icons.Filled.UnfoldMore, contentDescription = null, tint = AiTheme.tokens.accent, modifier = Modifier.size(16.dp))
        }
        DropdownMenu(expanded = open, onDismissRequest = { open = false }) {
            choices.forEachIndexed { i, c ->
                DropdownMenuItem(text = { Text(c) }, onClick = {
                    open = false
                    pick(i)
                })
            }
        }
    }
}

// Connections

@Composable
private fun LinkCells(store: PackagesStore, link: SpaceLink, busy: Boolean, sure: (Ask) -> Unit) {
    val scope = rememberCoroutineScope()
    val t = AiTheme.tokens
    LabeledRow(stringResource(R.string.hub_status)) {
        Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
            Dot(if (link.connected == true) ThemeTokens.success else t.secondaryText)
            val via = link.fallbackHost?.let { stringResource(R.string.packages_via_fallback, it) }
                ?: link.mesh?.let {
                    stringResource(
                        when (it.path) {
                            "direct" -> R.string.packages_via_mesh_direct
                            "relay" -> R.string.packages_via_mesh_relay
                            else -> R.string.packages_via_mesh
                        },
                    )
                }
            Text(
                listOfNotNull(stringResource(if (link.connected == true) R.string.hub_connected else R.string.hub_not_connected), via).joinToString(" · "),
                color = t.secondaryText,
            )
        }
    }
    link.direction?.let { direction ->
        LabeledRow(
            stringResource(R.string.hub_direction),
            stringResource(if (direction == "outgoing") R.string.hub_direction_out else R.string.hub_direction_in),
        )
    }
    link.url?.let { LabeledRow(stringResource(R.string.hub_address), it) }
    SwitchCell(stringResource(R.string.hub_connection_on), link.enabled != false, enabled = !busy) { on -> scope.launch { store.setEnabled(link, on) } }
    for (app in store.catalogue?.grantable ?: emptyList()) {
        val label = stringResource(R.string.hub_share, app.title) + if (!app.page) " · ${stringResource(R.string.packages_api_only)}" else ""
        SwitchCell(label, (link.apps ?: emptyList()).contains(app.app), enabled = !busy) { on -> scope.launch { store.setShared(link, app.app, on) } }
    }
    link.peer?.state?.let { state ->
        val name = link.peer?.name ?: ""
        val text = when (state) {
            "peer" -> stringResource(R.string.packages_peer_peer, name)
            "no-panel" -> stringResource(R.string.packages_peer_no_panel)
            "shadowed" -> stringResource(R.string.packages_peer_shadowed)
            "reserved" -> stringResource(R.string.packages_peer_reserved, name)
            "invalid-name" -> stringResource(R.string.packages_peer_invalid_name, name)
            else -> null
        }
        text?.let { NoteCell(it) }
    }
    AliasCell(store, link, busy)

    Cell {
        Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(stringResource(R.string.packages_peer_access), color = t.text)
            Text(stringResource(R.string.packages_peer_access_hint), style = MaterialTheme.typography.bodySmall, color = t.secondaryText)
        }
    }
    val trustTitle = stringResource(R.string.packages_full_trust_title)
    val trustBody = stringResource(R.string.packages_full_trust_confirm)
    val trustGrant = stringResource(R.string.packages_full_trust_grant)
    SwitchCell(stringResource(R.string.packages_full_trust), link.fullTrust == true, enabled = !busy) { on ->
        if (!on) scope.launch { store.setFullTrust(link, false) }
        else sure(Ask(trustTitle, trustBody, trustGrant, danger = true) { scope.launch { store.setFullTrust(link, true) } })
    }
    NoteCell(stringResource(R.string.packages_full_trust_warning))
    // Under full trust every scope is granted; the ticks are kept for when it is turned off.
    for (s in Packages.SCOPES) {
        SwitchCell(scopeText(s), link.grants(s), enabled = !busy && link.fullTrust != true) { on -> scope.launch { store.setScope(link, s, on) } }
    }
    val title = stringResource(R.string.packages_remove_connection_title)
    val body = stringResource(R.string.packages_remove_connection_confirm)
    val label = stringResource(R.string.packages_remove_connection)
    ActionText(label, enabled = !busy, danger = true) { sure(Ask(title, body, label, danger = true) { scope.launch { store.removeConnection(link) } }) }
}

@Composable
private fun AliasCell(store: PackagesStore, link: SpaceLink, busy: Boolean) {
    val scope = rememberCoroutineScope()
    var text by remember(link.id, link.alias) { mutableStateOf(link.alias ?: "") }
    Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            OutlinedTextField(
                value = text,
                onValueChange = { text = it },
                label = { Text(stringResource(R.string.packages_alias)) },
                placeholder = { Text(link.remoteName ?: (link.remoteSpaceId ?: link.id).take(8)) },
                singleLine = true,
                enabled = !busy,
                modifier = Modifier.weight(1f),
            )
            TextButton(onClick = { scope.launch { store.setAlias(link, text) } }, enabled = !busy && text.trim() != (link.alias ?: "")) {
                Text(stringResource(R.string.packages_save))
            }
        }
        Text(stringResource(R.string.packages_alias_hint), style = MaterialTheme.typography.bodySmall, color = AiTheme.tokens.secondaryText)
    }
}

/** Connect to a hub (outgoing, with its address and the env variable that holds the credential) or accept a peer (incoming). */
@Composable
private fun NewLinkCells(store: PackagesStore) {
    val scope = rememberCoroutineScope()
    val clipboard = LocalClipboardManager.current
    var outgoing by rememberSaveable { mutableStateOf(true) }
    var remote by rememberSaveable { mutableStateOf("") }
    var endpoint by rememberSaveable { mutableStateOf("") }
    var credential by rememberSaveable { mutableStateOf("") }
    val busy = store.isSaving
    Segmented(
        listOf("out" to stringResource(R.string.packages_connect_hub), "in" to stringResource(R.string.packages_accept_peer)),
        if (outgoing) "out" else "in",
    ) { outgoing = it == "out" }
    Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 6.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
        OutlinedTextField(remote, { remote = it }, label = { Text(stringResource(R.string.packages_remote_id)) }, singleLine = true, enabled = !busy, modifier = Modifier.fillMaxWidth())
        if (outgoing) {
            OutlinedTextField(endpoint, { endpoint = it }, label = { Text(stringResource(R.string.packages_endpoint)) }, singleLine = true, enabled = !busy, modifier = Modifier.fillMaxWidth())
            OutlinedTextField(credential, { credential = it }, label = { Text(stringResource(R.string.packages_credential)) }, singleLine = true, enabled = !busy, modifier = Modifier.fillMaxWidth())
        }
    }
    val ready = remote.isNotBlank() && (!outgoing || (endpoint.isNotBlank() && credential.isNotBlank()))
    ActionText(stringResource(R.string.packages_add_connection), enabled = ready && !busy) {
        scope.launch {
            if (store.addConnection(remote, outgoing, endpoint, credential)) {
                remote = ""
                endpoint = ""
                credential = ""
            }
        }
    }
    store.invite?.let { token ->
        Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Text(stringResource(R.string.packages_invite), style = MaterialTheme.typography.bodySmall, color = AiTheme.tokens.secondaryText)
            SelectionContainer { Text(token, fontFamily = FontFamily.Monospace, color = AiTheme.tokens.text) }
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                TextButton(onClick = { clipboard.setText(AnnotatedString(token)) }) { Text(stringResource(R.string.packages_copy)) }
                TextButton(onClick = { store.invite = null }) { Text(stringResource(R.string.packages_close)) }
            }
        }
    }
}

// Pieces

@Composable
private fun SwitchCell(label: String, checked: Boolean, enabled: Boolean, onChange: (Boolean) -> Unit) {
    Cell {
        Text(label, color = AiTheme.tokens.text, modifier = Modifier.weight(1f))
        Switch(checked = checked, onCheckedChange = onChange, enabled = enabled)
    }
}

@Composable
private fun ActionText(label: String, enabled: Boolean = true, danger: Boolean = false, onClick: () -> Unit) {
    Cell(onClick = onClick, enabled = enabled) {
        Text(label, color = if (danger) ThemeTokens.danger else AiTheme.tokens.accent)
    }
}

@Composable
private fun runtimeState(state: String?): String = stringResource(
    when (state) {
        "static" -> R.string.packages_runtime_static
        "idle" -> R.string.packages_runtime_idle
        "starting" -> R.string.packages_runtime_starting
        "running" -> R.string.packages_runtime_running
        "failed" -> R.string.packages_runtime_failed
        "stopped" -> R.string.packages_runtime_stopped
        "paused" -> R.string.packages_runtime_paused
        "archived" -> R.string.packages_runtime_archived
        else -> R.string.packages_runtime_unavailable
    },
)

@Composable
private fun operationState(state: String): String = when (state) {
    "pending" -> stringResource(R.string.packages_state_pending)
    "installing" -> stringResource(R.string.packages_state_installing)
    "installed" -> stringResource(R.string.packages_state_installed)
    "done" -> stringResource(R.string.packages_state_done)
    "failed" -> stringResource(R.string.packages_state_failed)
    "retired" -> stringResource(R.string.packages_state_retired)
    "removed" -> stringResource(R.string.packages_state_removed)
    else -> state
}

@Composable
private fun modeText(mode: String): String = when (mode) {
    "on-demand" -> stringResource(R.string.packages_mode_on_demand)
    "background" -> stringResource(R.string.packages_mode_background)
    else -> stringResource(R.string.packages_mode_standalone)
}

@Composable
private fun scopeText(scope: String): String = stringResource(
    when (scope) {
        "panel" -> R.string.packages_scope_panel
        "agents" -> R.string.packages_scope_agents
        "events" -> R.string.packages_scope_events
        "model" -> R.string.packages_scope_model
        "tasks" -> R.string.packages_scope_tasks
        "terminal" -> R.string.packages_scope_terminal
        "desktop" -> R.string.packages_scope_desktop
        "apps" -> R.string.packages_scope_apps
        else -> R.string.packages_scope_manage
    },
)
