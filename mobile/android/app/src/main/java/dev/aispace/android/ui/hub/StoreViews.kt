@file:OptIn(ExperimentalLayoutApi::class)

package dev.aispace.android.ui.hub

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material.icons.filled.Search
import androidx.compose.material.icons.outlined.Inventory2
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Checkbox
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import dev.aispace.android.AppModel
import dev.aispace.android.R
import dev.aispace.android.core.Connection
import dev.aispace.android.core.Lang
import dev.aispace.android.core.StoreApp
import dev.aispace.android.core.StoreButton
import dev.aispace.android.core.StoreProgress
import dev.aispace.android.core.StoreRequest
import dev.aispace.android.core.StoreRules
import dev.aispace.android.core.StoreTab
import dev.aispace.android.core.StoreView
import dev.aispace.android.core.Times
import dev.aispace.android.core.Urls
import dev.aispace.android.live.CatalogStore
import dev.aispace.android.live.CatalogueLoader
import dev.aispace.android.live.IconStore
import dev.aispace.android.live.StoreWorking
import dev.aispace.android.ui.common.EntryIcon
import dev.aispace.android.ui.theme.AiTheme
import dev.aispace.android.ui.theme.ThemeTokens
import java.net.URI

/*
 * The App Store (docs/app-catalog.md#the-app-store, src/web/Store.tsx): Discover lists every catalog
 * app, recommended first, with a search; Installed the catalog apps on this Space; Updates those with
 * a newer release, with Update all. A card opens the app's details, where every change is: install
 * (with or without its source), from source, rebuild, update, update over changed source, uninstall.
 * Batch Install, in the bar, puts a tick on every installable card and a button that installs the
 * ticked ones. The store lives in the app model, so a change under way outlives the page.
 */

@Composable
internal fun StorePage(model: AppModel, connection: Connection, loader: CatalogueLoader, icons: IconStore, start: String?) {
    val store = remember(connection, loader.api) { model.catalog(connection) }
    val nav = LocalHubNav.current
    // A change's step is read only while this page shows it and the app is in front.
    val inFront = dev.aispace.android.ui.orders.rememberInFront()
    androidx.compose.runtime.DisposableEffect(store, inFront) {
        val gone = if (inFront) store.showing() else null
        onDispose { gone?.invoke() }
    }
    LaunchedEffect(store) {
        store.load()
        if (start != null && nav.depth == 0) nav.push(HubDest.StoreApp(start))
    }
    val catalogue by loader.catalogue.collectAsState()
    val canOpen: (String) -> Boolean = { name -> catalogue?.apps?.any { it.ref == name && it.peer == null } == true }
    val open: (String) -> Unit = { name -> model.openFromStore(connection, name) }
    when (val top = nav.top) {
        is HubDest.StoreApp -> StoreDetailPage(model, store, icons, top.name, canOpen, open)
        else -> StoreListPage(store, icons, canOpen, open) { nav.push(HubDest.StoreApp(it)) }
    }
    StoreAsks(store)
}

@Composable
private fun StoreListPage(store: CatalogStore, icons: IconStore, canOpen: (String) -> Boolean, open: (String) -> Unit, onDetail: (String) -> Unit) {
    val t = AiTheme.tokens
    val v = store.view
    var tab by rememberSaveable { mutableStateOf(StoreTab.Discover) }
    var query by rememberSaveable { mutableStateOf("") }
    // Batch Install: the ticks show only while it is on, and leaving it forgets them.
    var selecting by rememberSaveable { mutableStateOf(false) }
    var picked by remember { mutableStateOf<List<String>>(emptyList()) }
    val canSelect = tab == StoreTab.Discover && v != null && StoreRules.canBatch(v.apps)
    val ticking = selecting && canSelect
    HubScaffold(
        stringResource(R.string.store_title),
        actions = {
            if (canSelect) {
                TextButton(enabled = !store.busy, onClick = { selecting = !ticking; picked = emptyList() }) {
                    Text(stringResource(if (ticking) R.string.store_cancel else R.string.store_batch), maxLines = 1)
                }
            }
            // The first read has its own line under the bar; a later one turns the refresh button.
            if (store.loading && !store.busy && v != null) {
                Box(Modifier.size(48.dp), contentAlignment = Alignment.Center) {
                    CircularProgressIndicator(Modifier.size(20.dp), strokeWidth = 2.dp, color = t.accent)
                }
            } else {
                IconButton(enabled = !store.busy && v != null, onClick = { store.reload() }) {
                    Icon(Icons.Filled.Refresh, contentDescription = stringResource(R.string.catalog_refresh))
                }
            }
        },
    ) { padding ->
        Box(Modifier.fillMaxSize()) {
            HubList(padding, onRefresh = { store.load(refresh = true) }) {
                storeHead(store, v, tab, { tab = it; if (it != StoreTab.Discover) selecting = false }, query) { query = it }
                if (v != null && v.sources.isNotEmpty()) {
                    val shown = StoreRules.tabApps(v.apps, tab, query)
                    if (tab == StoreTab.Updates && v.updates.isNotEmpty()) item(key = "update-all") { UpdateAll(store, v) }
                    if (v.apps.isNotEmpty() && shown.isEmpty()) {
                        item(key = "empty") {
                            Empty(stringResource(if (query.isNotBlank()) R.string.store_no_match else if (tab == StoreTab.Installed) R.string.store_none_installed else R.string.store_no_updates))
                        }
                    }
                    items(shown, key = { "app:${it.name}" }) { a ->
                        StoreCard(
                            a, store, v.git, icons, canOpen(a.name), open,
                            ticking = ticking, picked = a.name in picked,
                            onPick = { picked = if (a.name in picked) picked - a.name else picked + a.name },
                            onOpen = { onDetail(a.name) },
                        )
                    }
                    // Room for the floating Install button.
                    if (ticking && picked.isNotEmpty()) item(key = "room") { Spacer(Modifier.size(72.dp)) }
                }
                if (store.done.isNotEmpty()) item(key = "done") { Note(stringResource(R.string.catalog_done, store.done.joinToString(", "))) }
            }
            if (ticking && picked.isNotEmpty()) {
                Button(
                    enabled = !store.busy,
                    onClick = {
                        store.installPicked(picked, installed = { name -> picked = picked - name })
                        selecting = false
                    },
                    modifier = Modifier.align(Alignment.BottomCenter).navigationBarsPadding().padding(16.dp).fillMaxWidth(),
                ) {
                    Text(if (store.busy) stringResource(R.string.catalog_installing) else stringResource(R.string.catalog_install_picked, picked.size))
                }
            }
        }
    }
}

/** When the catalog was read, the tabs, the search, and what is wrong with the catalogs. */
private fun LazyListScope.storeHead(
    store: CatalogStore,
    v: StoreView?,
    tab: StoreTab,
    onTab: (StoreTab) -> Unit,
    query: String,
    onQuery: (String) -> Unit,
) {
    item(key = "head") {
        val t = AiTheme.tokens
        Column(Modifier.fillMaxWidth()) {
            v?.readAt?.let { Times.parse(it) }?.let {
                Text(
                    stringResource(R.string.store_as_of, Times.ago(it)), style = MaterialTheme.typography.bodySmall, color = t.secondaryText,
                    modifier = Modifier.padding(horizontal = 16.dp),
                )
            }
            if (v != null && v.sources.isNotEmpty()) {
                val updates = v.updates.size
                Segmented(
                    listOf(
                        StoreTab.Discover.name to stringResource(R.string.store_discover),
                        StoreTab.Installed.name to stringResource(R.string.store_installed_tab),
                        StoreTab.Updates.name to if (updates > 0) stringResource(R.string.store_updates_n, updates) else stringResource(R.string.store_updates),
                    ),
                    tab.name,
                ) { onTab(StoreTab.valueOf(it)) }
                OutlinedTextField(
                    value = query, onValueChange = onQuery, singleLine = true,
                    placeholder = { Text(stringResource(R.string.store_search)) },
                    leadingIcon = { Icon(Icons.Filled.Search, contentDescription = null) },
                    shape = RoundedCornerShape(24.dp),
                    modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 4.dp),
                )
            }
        }
    }
    item(key = "notices") {
        Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 4.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            if (v == null && store.err == null) {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp), modifier = Modifier.padding(vertical = 12.dp)) {
                    CircularProgressIndicator(Modifier.size(18.dp), strokeWidth = 2.dp, color = AiTheme.tokens.accent)
                    Text(stringResource(R.string.catalog_loading), color = AiTheme.tokens.secondaryText)
                }
            }
            if (v != null && v.sources.isEmpty()) Empty(stringResource(R.string.catalog_none))
            for (s in v?.broken ?: emptyList()) {
                Banner(stringResource(if (s.stale) R.string.catalog_stale else R.string.catalog_unreachable) + (s.error?.let { " $it" } ?: ""), ThemeTokens.warning)
            }
            if (v != null && v.sources.isNotEmpty() && v.apps.isEmpty() && v.broken.isEmpty()) Empty(stringResource(R.string.catalog_empty))
            store.err?.let { Banner(it, ThemeTokens.danger, retry = if (v == null) ({ store.reload() }) else null) }
        }
    }
}

@Composable
private fun Banner(text: String, color: androidx.compose.ui.graphics.Color, retry: (() -> Unit)? = null) {
    Row(
        Modifier.fillMaxWidth().clip(RoundedCornerShape(12.dp)).background(color.copy(alpha = 0.12f)).padding(horizontal = 12.dp, vertical = 10.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Text(text, style = MaterialTheme.typography.bodySmall, color = AiTheme.tokens.text, modifier = Modifier.weight(1f))
        if (retry != null) TextButton(onClick = retry) { Text(stringResource(R.string.home_retry)) }
    }
}

@Composable
private fun Empty(text: String) {
    Text(
        text, style = MaterialTheme.typography.bodyMedium, color = AiTheme.tokens.secondaryText,
        modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 20.dp),
    )
}

@Composable
private fun Note(text: String) {
    Text(text, style = MaterialTheme.typography.bodySmall, color = AiTheme.tokens.secondaryText, modifier = Modifier.padding(horizontal = 32.dp, vertical = 8.dp))
}

/** "Update all": every app with a newer release, one after the other. */
@Composable
private fun UpdateAll(store: CatalogStore, v: StoreView) {
    val t = AiTheme.tokens
    Row(
        Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 6.dp).card(RoundedCornerShape(16.dp)).padding(horizontal = 16.dp, vertical = 10.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Text(stringResource(R.string.store_updates_waiting, v.updates.size), style = MaterialTheme.typography.bodyMedium, color = t.secondaryText, modifier = Modifier.weight(1f))
        val w = store.working
        Button(enabled = !store.busy, onClick = { store.updateAll(v.updates.map { it.name }) }) {
            Text(
                if (store.busy && w?.how == StoreWorking.UPGRADE) stringResource(R.string.store_updating_one, w.app) else stringResource(R.string.store_update_all),
                maxLines = 1, overflow = TextOverflow.Ellipsis,
            )
        }
    }
}

/** What a need is called, or the need as it is when this client does not know it. */
@Composable
private fun needText(need: String): String = when (need) {
    "model" -> stringResource(R.string.catalog_need_model)
    "agent-logs" -> stringResource(R.string.catalog_need_agent_logs)
    "operator" -> stringResource(R.string.catalog_need_operator)
    "s3" -> stringResource(R.string.catalog_need_s3)
    "git" -> stringResource(R.string.catalog_need_git)
    else -> need
}

@Composable
private fun Chip(text: String, accent: Boolean = false) {
    val t = AiTheme.tokens
    Text(
        text, style = MaterialTheme.typography.labelSmall, fontWeight = FontWeight.Medium,
        color = if (accent) t.accent else t.secondaryText, maxLines = 1,
        modifier = Modifier.clip(RoundedCornerShape(50)).background(if (accent) t.accent.copy(alpha = 0.12f) else t.hairline).padding(horizontal = 8.dp, vertical = 3.dp),
    )
}

/** A download count in words, or null when the store shows none. */
@Composable
private fun downloadsText(n: Long?): String? {
    val number = StoreRules.downloads(n, Lang.current) ?: return null
    return if (n == 1L) stringResource(R.string.store_downloads_one) else stringResource(R.string.store_downloads, number)
}

@Composable
private fun StoreCard(
    a: StoreApp,
    store: CatalogStore,
    git: Boolean,
    icons: IconStore,
    canOpen: Boolean,
    open: (String) -> Unit,
    ticking: Boolean,
    picked: Boolean,
    onPick: () -> Unit,
    onOpen: () -> Unit,
) {
    val t = AiTheme.tokens
    val title = a.displayTitle()
    val details = stringResource(R.string.store_details, title)
    Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 6.dp).card(RoundedCornerShape(16.dp))) {
        Row(
            Modifier.fillMaxWidth().clickable(onClick = onOpen).semantics { contentDescription = details }.padding(start = 14.dp, end = 14.dp, top = 14.dp, bottom = 8.dp),
            horizontalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            EntryIcon(a.icon, Icons.Outlined.Inventory2, icons, size = 52.dp)
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    Text(title, style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.SemiBold, color = t.text)
                    if (a.recommended) Chip(stringResource(R.string.store_recommended), accent = true)
                }
                Text(meta(a), style = MaterialTheme.typography.bodySmall, color = t.secondaryText, maxLines = 2, overflow = TextOverflow.Ellipsis)
                val description = a.description.pick()
                if (description.isNotEmpty()) Text(description, style = MaterialTheme.typography.bodyMedium, color = t.text, maxLines = 3, overflow = TextOverflow.Ellipsis)
                if (a.needs.isNotEmpty()) {
                    FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        for (n in a.needs) Chip(needText(n))
                    }
                }
            }
        }
        Row(
            Modifier.fillMaxWidth().padding(start = 14.dp, end = 14.dp, bottom = 12.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            val i = a.installed
            when {
                i != null -> Text(stringResource(R.string.catalog_installed, i.version), style = MaterialTheme.typography.bodySmall, color = t.secondaryText, modifier = Modifier.weight(1f))
                ticking && a.state == "available" -> Row(
                    Modifier.weight(1f).clip(RoundedCornerShape(8.dp)).clickable(enabled = !store.busy, onClick = onPick),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Checkbox(checked = picked, onCheckedChange = { onPick() }, enabled = !store.busy)
                    Text(stringResource(R.string.store_pick), style = MaterialTheme.typography.bodyMedium, color = t.text)
                }
                else -> Spacer(Modifier.weight(1f))
            }
            StateButton(a, store, git, canOpen, open)
        }
        ProgressLine(a, store)
    }
}

/** "Publisher · v1.2.0 · 12 downloads · not trusted yet". */
@Composable
private fun meta(a: StoreApp): String = listOfNotNull(
    a.publisher.name,
    a.latest?.let { "v${it.version}" } ?: stringResource(R.string.catalog_unreleased),
    downloadsText(a.downloads),
    if (!a.publisher.trusted) stringResource(R.string.catalog_untrusted) else null,
).joinToString(" · ")

/** A card's one button: what the app's state asks for. */
@Composable
private fun StateButton(a: StoreApp, store: CatalogStore, git: Boolean, canOpen: Boolean, open: (String) -> Unit) {
    val t = AiTheme.tokens
    val doing = store.working?.takeIf { it.app == a.name }?.how
    when (StoreRules.button(a, git, canOpen)) {
        StoreButton.Install -> Button(enabled = !store.busy, onClick = { store.install(a.name, StoreRequest(withSource = true)) }) {
            Text(stringResource(if (doing == StoreWorking.INSTALL) R.string.catalog_installing else R.string.catalog_install), maxLines = 1)
        }
        StoreButton.Update -> Button(enabled = !store.busy, onClick = { store.upgrade(a.name) }) {
            Text(if (doing == StoreWorking.UPGRADE) stringResource(R.string.catalog_upgrading) else stringResource(R.string.catalog_upgrade, a.latest?.version ?: ""), maxLines = 1)
        }
        StoreButton.Open -> OutlinedButton(onClick = { open(a.name) }) { Text(stringResource(R.string.store_open), maxLines = 1) }
        StoreButton.FromSource -> OutlinedButton(enabled = !store.busy, onClick = { store.install(a.name, StoreRequest(from = "source")) }) {
            Text(stringResource(if (doing == StoreWorking.SOURCE) R.string.catalog_building else R.string.catalog_source), maxLines = 1)
        }
        StoreButton.Installed -> Text(stringResource(R.string.store_installed_short), style = MaterialTheme.typography.bodySmall, color = t.secondaryText)
        StoreButton.Legacy -> Text(stringResource(R.string.store_legacy_short), style = MaterialTheme.typography.bodySmall, color = t.secondaryText)
        StoreButton.Unreleased -> Text(stringResource(R.string.catalog_unreleased), style = MaterialTheme.typography.bodySmall, color = t.secondaryText)
    }
}

/** The step an install or upgrade is on, with the bytes downloaded so far and a bar. */
@Composable
private fun ProgressLine(a: StoreApp, store: CatalogStore) {
    val t = AiTheme.tokens
    val w = store.working
    if (w?.app != a.name || w.how == StoreWorking.REMOVE) return
    val p: StoreProgress? = store.progress?.takeIf { it.app == a.name }
    Column(Modifier.fillMaxWidth().padding(start = 14.dp, end = 14.dp, bottom = 12.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
        if (p != null) {
            val bytes = if (p.stage == "download" && (p.received ?: 0) > 0) {
                val received = StoreRules.mb(p.received ?: 0)
                " · " + (p.total?.let { stringResource(R.string.store_bytes, received, StoreRules.mb(it)) } ?: received)
            } else ""
            Text(stageText(p.stage) + bytes, style = MaterialTheme.typography.bodySmall, color = t.secondaryText)
        }
        val pct = p?.percent
        if (pct != null) {
            LinearProgressIndicator(progress = { pct / 100f }, modifier = Modifier.fillMaxWidth(), color = t.accent, trackColor = t.hairline)
        } else {
            LinearProgressIndicator(modifier = Modifier.fillMaxWidth(), color = t.accent, trackColor = t.hairline)
        }
    }
}

@Composable
private fun stageText(stage: String): String = when (stage) {
    "download" -> stringResource(R.string.store_stage_download)
    "verify" -> stringResource(R.string.store_stage_verify)
    "install" -> stringResource(R.string.store_stage_install)
    "source" -> stringResource(R.string.store_stage_source)
    "clone" -> stringResource(R.string.store_stage_clone)
    "pull" -> stringResource(R.string.store_stage_pull)
    "build" -> stringResource(R.string.store_stage_build)
    else -> stage
}

/** Everything about one app, and every change it can take. */
@Composable
private fun StoreDetailPage(model: AppModel, store: CatalogStore, icons: IconStore, name: String, canOpen: (String) -> Boolean, open: (String) -> Unit) {
    val t = AiTheme.tokens
    val v = store.view
    val a = v?.app(name)
    var withSource by rememberSaveable(name) { mutableStateOf(true) }
    var confirmRemove by remember { mutableStateOf(false) }
    HubScaffold(a?.displayTitle() ?: stringResource(R.string.store_title)) { padding ->
        HubList(padding, onRefresh = { store.load() }) {
            if (a == null) {
                item(key = "missing") {
                    if (v == null) Empty(stringResource(R.string.catalog_loading)) else Empty(stringResource(R.string.store_no_match))
                }
                return@HubList
            }
            val title = a.displayTitle()
            val choices = StoreRules.choices(a, v.git)
            val doing = store.working?.takeIf { it.app == a.name }?.how
            item(key = "head") {
                Row(
                    Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(14.dp),
                ) {
                    EntryIcon(a.icon, Icons.Outlined.Inventory2, icons, size = 72.dp)
                    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        Text(title, style = MaterialTheme.typography.titleLarge, fontWeight = FontWeight.SemiBold, color = t.text)
                        Text(
                            "${a.publisher.name} · " + stringResource(if (a.publisher.trusted) R.string.store_trusted else R.string.catalog_untrusted),
                            style = MaterialTheme.typography.bodySmall, color = t.secondaryText,
                        )
                    }
                    if (a.installed != null && canOpen(a.name)) OutlinedButton(onClick = { open(a.name) }) { Text(stringResource(R.string.store_open)) }
                }
            }
            item(key = "description") {
                val description = a.description.pick()
                if (description.isNotEmpty()) {
                    Text(description, style = MaterialTheme.typography.bodyLarge, color = t.text, modifier = Modifier.padding(horizontal = 16.dp, vertical = 6.dp))
                }
            }
            item(key = "actions") {
                Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    store.err?.let { Banner(it, ThemeTokens.danger) }
                    if (choices.legacy) Text(stringResource(R.string.catalog_legacy), style = MaterialTheme.typography.bodySmall, color = t.secondaryText)
                    FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        if (choices.install) {
                            Button(enabled = !store.busy, onClick = { store.install(a.name, StoreRequest(withSource = withSource)) }) {
                                Text(stringResource(if (doing == StoreWorking.INSTALL) R.string.catalog_installing else R.string.catalog_install))
                            }
                        }
                        if (choices.update) {
                            Button(enabled = !store.busy, onClick = { store.upgrade(a.name) }) {
                                Text(if (doing == StoreWorking.UPGRADE) stringResource(R.string.catalog_upgrading) else stringResource(R.string.catalog_upgrade, a.latest?.version ?: ""))
                            }
                        }
                        if (choices.replaceUpdate) {
                            OutlinedButton(enabled = !store.busy, onClick = { store.upgrade(a.name, StoreRequest(replaceSource = true)) }) {
                                Text(stringResource(R.string.store_replace_update))
                            }
                        }
                        if (choices.fromSource) {
                            OutlinedButton(enabled = !store.busy, onClick = { store.install(a.name, StoreRequest(from = "source")) }) {
                                Text(stringResource(if (doing == StoreWorking.SOURCE) R.string.catalog_building else R.string.catalog_source))
                            }
                        }
                        if (choices.rebuild) {
                            OutlinedButton(enabled = !store.busy, onClick = { store.rebuild(a.name) }) {
                                Text(stringResource(if (doing == StoreWorking.SOURCE) R.string.catalog_building else R.string.catalog_rebuild))
                            }
                        }
                        if (choices.remove) {
                            OutlinedButton(
                                enabled = !store.busy, onClick = { confirmRemove = true },
                                colors = ButtonDefaults.outlinedButtonColors(contentColor = ThemeTokens.danger),
                            ) { Text(stringResource(if (doing == StoreWorking.REMOVE) R.string.store_removing else R.string.store_remove)) }
                        }
                    }
                    if (choices.withSourceChoice) {
                        // The box's own padding lines it up with the buttons above.
                        Row(
                            Modifier.offset(x = (-12).dp).clip(RoundedCornerShape(8.dp)).clickable(enabled = !store.busy) { withSource = !withSource },
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Checkbox(checked = withSource, onCheckedChange = { withSource = it }, enabled = !store.busy)
                            Text(stringResource(R.string.catalog_with_source), style = MaterialTheme.typography.bodyMedium, color = t.text)
                        }
                    }
                    // What the less obvious changes do, as the panel's buttons say on hover.
                    val hints = listOfNotNull(
                        if (choices.replaceUpdate) stringResource(R.string.store_replace_hint, a.name) else null,
                        if (choices.fromSource) stringResource(R.string.catalog_source_hint) else null,
                        if (choices.rebuild) stringResource(R.string.catalog_rebuild_hint, a.name) else null,
                    )
                    for (h in hints) Text(h, style = MaterialTheme.typography.bodySmall, color = t.secondaryText)
                }
            }
            item(key = "progress") { ProgressLine(a, store) }
            group(key = "facts") { Facts(model, a) }
            if (store.done.isNotEmpty()) item(key = "done") { Note(stringResource(R.string.catalog_done, store.done.joinToString(", "))) }
        }
    }
    if (confirmRemove && a?.installed != null) {
        val title = a.displayTitle()
        AlertDialog(
            onDismissRequest = { if (!store.busy) confirmRemove = false },
            title = { Text(stringResource(R.string.store_remove_title, title)) },
            text = { Text(stringResource(R.string.store_remove_ask, a.name)) },
            confirmButton = {
                TextButton(enabled = !store.busy, onClick = { store.remove(a.name) { confirmRemove = false } }) {
                    Text(stringResource(if (store.working?.how == StoreWorking.REMOVE) R.string.store_removing else R.string.store_remove), color = ThemeTokens.danger)
                }
            },
            dismissButton = { TextButton(enabled = !store.busy, onClick = { confirmRemove = false }) { Text(stringResource(R.string.store_cancel)) } },
        )
    }
}

/** The facts of an app, each a name over its value: they are often longer than a row holds. */
@Composable
private fun Facts(model: AppModel, a: StoreApp) {
    val i = a.installed
    Fact(stringResource(R.string.store_version)) { Value(a.latest?.let { r -> "v${r.version}" + if (r.tag.isNotEmpty() && r.tag != "v${r.version}") " (${r.tag})" else "" } ?: stringResource(R.string.catalog_unreleased)) }
    downloadsText(a.downloads)?.let { d -> Fact(stringResource(R.string.store_downloads_label)) { Value(d) } }
    Fact(stringResource(R.string.store_installed_as)) {
        Value(
            if (i == null) stringResource(R.string.store_not_installed) else {
                val origin = when {
                    i.origin == "source" && i.dev -> stringResource(R.string.catalog_dev, i.ref ?: "")
                    i.origin == "source" -> stringResource(R.string.catalog_from_source)
                    i.origin == "package" -> stringResource(R.string.store_origin_package)
                    else -> stringResource(R.string.store_origin_local)
                }
                stringResource(R.string.catalog_installed, i.version) + " · " + origin
            },
        )
    }
    if (i != null) {
        Fact(stringResource(R.string.store_source_dir)) {
            Value(
                when (i.source) {
                    "modified" -> stringResource(R.string.store_source_modified, a.name)
                    "pristine" -> stringResource(R.string.store_source_pristine, a.name)
                    "own" -> stringResource(R.string.store_source_own, a.name)
                    else -> stringResource(R.string.store_no_source)
                },
            )
        }
    }
    Fact(stringResource(R.string.store_publisher)) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            val url = a.publisher.url
            if (url != null) Link(a.publisher.name) { browse(model, url) } else Value(a.publisher.name)
            Value(" · " + stringResource(if (a.publisher.trusted) R.string.store_trusted else R.string.catalog_untrusted))
        }
        Text(
            StoreRules.shortKey(a.publisher.keyId) + "…", style = MaterialTheme.typography.bodySmall.copy(fontFamily = FontFamily.Monospace),
            color = AiTheme.tokens.secondaryText,
        )
    }
    Fact(stringResource(R.string.store_needs)) {
        if (a.needs.isEmpty()) Value(stringResource(R.string.store_needs_nothing)) else {
            FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) { for (n in a.needs) Chip(needText(n)) }
        }
    }
    Fact(stringResource(R.string.store_online)) {
        if (a.online.isEmpty()) Value(stringResource(R.string.store_online_nothing)) else {
            for (o in a.online) Value("· " + o.pick())
        }
    }
    if (a.license.isNotEmpty()) Fact(stringResource(R.string.store_license)) { Value(a.license) }
    if (a.repo.isNotEmpty()) Fact(stringResource(R.string.store_repo), last = true) { Link(a.repo) { browse(model, a.repo) } }
}

/** A link of the catalog (a publisher's site, a repository) opens in the browser: it is not the Space's. */
private fun browse(model: AppModel, link: String) {
    val url = runCatching { URI(link) }.getOrNull() ?: return
    if (Urls.scheme(url) in setOf("http", "https")) model.openInBrowser(url)
}

@Composable
private fun Fact(label: String, last: Boolean = false, value: @Composable () -> Unit) {
    Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 10.dp), verticalArrangement = Arrangement.spacedBy(3.dp)) {
        Text(label, style = MaterialTheme.typography.labelMedium, color = AiTheme.tokens.secondaryText)
        value()
    }
    if (!last) androidx.compose.material3.HorizontalDivider(Modifier.padding(start = 16.dp), color = AiTheme.tokens.hairline)
}

@Composable
private fun Value(text: String) {
    Text(text, style = MaterialTheme.typography.bodyMedium, color = AiTheme.tokens.text)
}

@Composable
private fun Link(text: String, onClick: () -> Unit) {
    Text(
        text, style = MaterialTheme.typography.bodyMedium.copy(textDecoration = TextDecoration.Underline), color = ThemeTokens.link,
        modifier = Modifier.clickable(onClick = onClick),
    )
}

/** The owner's yes, asked over the page: a publisher this Space does not trust yet, or source they changed. */
@Composable
private fun StoreAsks(store: CatalogStore) {
    store.ask?.let { ask ->
        AlertDialog(
            onDismissRequest = { ask.resolve(false) },
            title = { Text(stringResource(R.string.catalog_trust_title)) },
            text = { Text(stringResource(R.string.catalog_trust_ask, ask.publisher.name, StoreRules.shortKey(ask.publisher.keyId))) },
            confirmButton = { TextButton(onClick = { ask.resolve(true) }) { Text(stringResource(R.string.catalog_trust)) } },
            dismissButton = { TextButton(onClick = { ask.resolve(false) }) { Text(stringResource(R.string.store_cancel)) } },
        )
    }
    store.askSource?.let { ask ->
        AlertDialog(
            onDismissRequest = { ask.resolve(false) },
            title = { Text(stringResource(R.string.catalog_source_title, ask.app)) },
            text = { Text(stringResource(R.string.catalog_source_ask, ask.app)) },
            confirmButton = { TextButton(onClick = { ask.resolve(true) }) { Text(stringResource(R.string.catalog_source_replace), color = ThemeTokens.danger) } },
            dismissButton = { TextButton(onClick = { ask.resolve(false) }) { Text(stringResource(R.string.catalog_source_keep)) } },
        )
    }
}
