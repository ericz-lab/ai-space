@file:OptIn(ExperimentalMaterial3Api::class)

package dev.aispace.android.ui.hub

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Search
import androidx.compose.material.icons.outlined.AddCircleOutline
import androidx.compose.material.icons.outlined.Bolt
import androidx.compose.material.icons.outlined.PlayCircleOutline
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.rememberModalBottomSheetState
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
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import dev.aispace.android.AppModel
import dev.aispace.android.HubPage
import dev.aispace.android.R
import dev.aispace.android.core.Connection
import dev.aispace.android.core.ShortcutAction
import dev.aispace.android.core.ShortcutRules
import dev.aispace.android.core.ShortcutRun
import dev.aispace.android.core.SpaceApi
import dev.aispace.android.core.Times
import dev.aispace.android.core.Urls
import dev.aispace.android.live.ShortcutExecution
import dev.aispace.android.live.ShortcutsStore
import dev.aispace.android.ui.home.RunStatusBadge
import dev.aispace.android.ui.home.ShortcutActionSheet
import dev.aispace.android.ui.home.ShortcutRunCard
import dev.aispace.android.ui.theme.AiTheme

/*
 * The Shortcuts page (src/web/Shortcuts.tsx, docs/shortcuts.md#user-experience): the actions that
 * can run, with a search; one action's form and result in a sheet (the same form universal search
 * opens); and the recent runs with their state, each opening to its result card with Retry where it
 * is safe. A run keeps going on the Space when the page closes.
 */

@Composable
internal fun ShortcutsPage(model: AppModel, connection: Connection, api: SpaceApi) {
    val scope = rememberCoroutineScope()
    val store = remember(api) { ShortcutsStore(api, scope) }
    var query by rememberSaveable { mutableStateOf("") }
    var selected by remember { mutableStateOf<ShortcutAction?>(null) }
    LaunchedEffect(store) { store.refresh() }
    // The runs are read while the list shows: an open action form holds the poll, and closing it
    // reads them at once (the form may have started one).
    val formOpen = selected != null
    LaunchedEffect(store, formOpen) {
        if (formOpen) return@LaunchedEffect
        if (store.loaded) store.loadRuns()
        store.follow()
    }
    var openRun by rememberSaveable { mutableStateOf<Long?>(null) }
    val openTasks = {
        selected = null
        model.hubPage = HubPage.Tasks
    }
    val open: (String) -> Unit = { link ->
        Urls.resolve(connection.url, link)?.takeIf { Urls.scheme(it) in setOf("http", "https") }?.let { url ->
            selected = null
            model.openFromHub(url, link, connection)
        }
    }
    val actionsHeader = stringResource(R.string.sc_actions)
    val recentHeader = stringResource(R.string.sc_recent)
    HubScaffold(stringResource(R.string.sc_title)) { padding ->
        HubList(padding, onRefresh = { store.refresh() }) {
            item(key = "head") {
                Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text(stringResource(R.string.sc_blurb), style = MaterialTheme.typography.bodyMedium, color = AiTheme.tokens.secondaryText)
                    if (store.loaded) {
                        OutlinedTextField(
                            value = query, onValueChange = { query = it }, singleLine = true,
                            placeholder = { Text(stringResource(R.string.sc_search)) },
                            leadingIcon = { Icon(Icons.Filled.Search, contentDescription = null) },
                            shape = RoundedCornerShape(24.dp),
                            modifier = Modifier.fillMaxWidth(),
                        )
                    }
                }
            }
            group(key = "notice") { HubNotice(store) }
            if (store.loaded) {
                val shown = ShortcutRules.shown(store.actions, query)
                if (shown.isEmpty()) {
                    group(key = "none", header = actionsHeader) {
                        NoteCell(stringResource(if (query.isNotBlank()) R.string.sc_no_match else R.string.sc_none))
                    }
                } else {
                    groupItems(shown, key = { "action:${it.key}" }, header = actionsHeader) { a -> ActionRow(a) { selected = a } }
                }
                if (store.runs.isEmpty()) {
                    group(key = "no-runs", header = recentHeader) { NoteCell(stringResource(R.string.sc_no_runs)) }
                } else {
                    groupItems(store.runs, key = { "run:${it.id}" }, header = recentHeader) { r ->
                        RunRow(model, store, api, r, open = openRun == r.id, onToggle = { openRun = if (openRun == r.id) null else r.id }, link = open, onOpenTasks = openTasks)
                    }
                }
            }
        }
    }
    selected?.let { action ->
        val sheet = rememberModalBottomSheetState(skipPartiallyExpanded = true)
        ModalBottomSheet(onDismissRequest = { selected = null }, sheetState = sheet, containerColor = AiTheme.tokens.solid) {
            // The run belongs to the app's scope: closing the sheet does not abandon an accepted write.
            ShortcutActionSheet(
                api, action, emptyMap(), model.scope, autoRun = false, open = open, onOpenTasks = openTasks,
                onRun = { store.update(it) },
            ) { selected = null }
        }
    }
}

/** One action of the catalogue: its title, who provides it, where, and what it does when not a read. */
@Composable
private fun ActionRow(a: ShortcutAction, onClick: () -> Unit) {
    val t = AiTheme.tokens
    val sub = listOfNotNull(
        if (a.builtin) stringResource(R.string.sc_builtin) else a.app,
        a.peer,
        when (a.effect) {
            "write" -> stringResource(R.string.sc_effect_write)
            "run" -> stringResource(R.string.sc_effect_run)
            else -> null
        },
    ).filter { it.isNotEmpty() }.joinToString(" · ")
    Cell(onClick = onClick, chevron = true) {
        Icon(
            when (a.effect) {
                "write" -> Icons.Outlined.AddCircleOutline
                "run" -> Icons.Outlined.PlayCircleOutline
                else -> Icons.Outlined.Bolt
            },
            contentDescription = null, tint = t.accent,
        )
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(a.displayTitle(), color = t.text, fontWeight = FontWeight.Medium)
            if (sub.isNotEmpty()) Text(sub, style = MaterialTheme.typography.bodySmall, color = t.secondaryText, maxLines = 1, overflow = TextOverflow.Ellipsis)
            a.displayDescription()?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = t.secondaryText, maxLines = 2, overflow = TextOverflow.Ellipsis) }
        }
    }
}

/** One run: its state, its action, what it was given and when; tapped, its result card. */
@Composable
private fun RunRow(
    model: AppModel,
    store: ShortcutsStore,
    api: SpaceApi,
    r: ShortcutRun,
    open: Boolean,
    onToggle: () -> Unit,
    link: (String) -> Unit,
    onOpenTasks: () -> Unit,
) {
    val t = AiTheme.tokens
    val action = store.action(r)
    Cell(onClick = onToggle) {
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                RunStatusBadge(r.status)
                Text(action?.displayTitle() ?: r.title, color = t.text, fontWeight = FontWeight.Medium, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f))
                Times.parse(r.createdAt)?.let { Text(Times.ago(it), style = MaterialTheme.typography.bodySmall, color = t.secondaryText, maxLines = 1) }
            }
            val summary = ShortcutRules.summary(r)
            if (summary.isNotEmpty()) Text(summary, style = MaterialTheme.typography.bodySmall, color = t.secondaryText, maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
    }
    if (open) {
        // The card follows the run while it runs and retries it, in the app's scope.
        val execution = remember(r.id) { ShortcutExecution(api, action, scope = model.scope, initial = r, onRun = { store.update(it) }) }
        HorizontalDivider(Modifier.padding(start = 16.dp), color = t.hairline)
        Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 10.dp)) {
            ShortcutRunCard(execution.run ?: r, action, execution, link, onOpenTasks)
            execution.error?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = dev.aispace.android.ui.theme.ThemeTokens.danger) }
        }
    }
}
