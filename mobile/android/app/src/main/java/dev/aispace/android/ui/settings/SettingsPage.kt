@file:OptIn(ExperimentalMaterial3Api::class, ExperimentalFoundationApi::class)

package dev.aispace.android.ui.settings

import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import android.text.format.Formatter
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.WindowInsetsSides
import androidx.compose.foundation.layout.asPaddingValues
import androidx.compose.foundation.layout.displayCutout
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBars
import androidx.compose.foundation.layout.only
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.statusBars
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowRight
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.filled.MoreVert
import androidx.compose.material.icons.outlined.BarChart
import androidx.compose.material.icons.outlined.Bolt
import androidx.compose.material.icons.outlined.Delete
import androidx.compose.material.icons.outlined.Dns
import androidx.compose.material.icons.outlined.Feedback
import androidx.compose.material.icons.outlined.Forum
import androidx.compose.material.icons.outlined.Inbox
import androidx.compose.material.icons.outlined.Inventory2
import androidx.compose.material.icons.outlined.Memory
import androidx.compose.material.icons.outlined.Public
import androidx.compose.material.icons.outlined.Schedule
import androidx.compose.material.icons.outlined.Terminal
import androidx.compose.material.icons.outlined.Timeline
import androidx.compose.material.icons.outlined.Warning
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MenuDefaults
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.material3.pulltorefresh.PullToRefreshDefaults
import androidx.compose.material3.pulltorefresh.rememberPullToRefreshState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import dev.aispace.android.AppModel
import dev.aispace.android.BuildConfig
import dev.aispace.android.HubPage
import dev.aispace.android.R
import dev.aispace.android.core.Nums
import dev.aispace.android.core.Connection
import dev.aispace.android.core.Lang
import dev.aispace.android.core.VoiceLanguage
import dev.aispace.android.core.PetSize
import dev.aispace.android.core.ModelChoices
import dev.aispace.android.core.ModelPreferences
import dev.aispace.android.core.PeerStatus
import dev.aispace.android.core.SpaceBackup
import dev.aispace.android.core.SpaceService
import dev.aispace.android.core.SpaceSettings
import dev.aispace.android.core.Times
import dev.aispace.android.live.CatalogueLoader
import dev.aispace.android.live.HiddenWidgetsStore
import dev.aispace.android.live.IconStore
import dev.aispace.android.live.LoaderStatus
import dev.aispace.android.live.SettingsLoader
import dev.aispace.android.live.StatusStore
import dev.aispace.android.ui.home.HomeType
import dev.aispace.android.ui.hub.choiceLabel
import dev.aispace.android.ui.theme.AiTheme
import dev.aispace.android.ui.theme.Appearance
import dev.aispace.android.ui.theme.ThemeTokens
import dev.aispace.android.ui.theme.cardPiece
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.launch
import java.util.Locale

/**
 * Settings, as one page of the pager, on the translucent sheet the pager draws behind it: first this
 * phone's saved Spaces, then the panel's settings sections in the panel's order (General, Appearance,
 * Models, Automation, Usage, Status, Packages, Account), each a title over bordered cards as the panel
 * shows one section at a time on a phone, here one after another in a single column; last the Space's
 * other pages and the app. No title bar: the Spaces section is the first thing below the status bar.
 */
@Composable
fun SettingsPage(
    model: AppModel,
    connection: Connection,
    loader: CatalogueLoader,
    settings: SettingsLoader,
    icons: IconStore,
    modifier: Modifier = Modifier,
) {
    val status by loader.status.collectAsState()
    val catalogue by loader.catalogue.collectAsState()
    val space by settings.settings.collectAsState()
    val loading by settings.isLoading.collectAsState()
    val saving by settings.isSaving.collectAsState()
    val saveError by settings.saveError.collectAsState()
    val modelsError by settings.modelsError.collectAsState()
    val connections by model.store.connections.collectAsState()
    val scope = rememberCoroutineScope()
    var refreshing by remember { mutableStateOf(false) }
    val pull = rememberPullToRefreshState()
    val top = WindowInsets.statusBars.asPaddingValues().calculateTopPadding() + 12.dp
    val bottom = WindowInsets.navigationBars.asPaddingValues().calculateBottomPadding() + 24.dp

    // Read again whenever the catalogue's state moves: a sign-in, a sign-out, the Space coming back.
    LaunchedEffect(status) { settings.refresh() }
    val statusStore = remember(loader) { StatusStore(loader.api, scope) }
    LaunchedEffect(status, statusStore) { statusStore.refresh() }
    val hidden = remember(loader) { HiddenWidgetsStore(loader.api) }
    val hiddenWidgets by hidden.ids.collectAsState()
    LaunchedEffect(status, hidden) { hidden.refresh() }

    val peers = catalogue?.peers ?: emptyList()
    val strings = SettingsStrings.current()
    val accountSection = rememberAccountSection(loader.api, status)

    PullToRefreshBox(
        isRefreshing = refreshing,
        onRefresh = {
            refreshing = true
            scope.launch {
                try {
                    loader.refresh()
                    coroutineScope {
                        launch { statusStore.refresh() }
                        launch { accountSection.store.refresh() }
                        launch { hidden.refresh() }
                        settings.refresh()
                    }
                } finally {
                    refreshing = false
                }
            }
        },
        state = pull,
        modifier = modifier.fillMaxSize(),
        indicator = {
            PullToRefreshDefaults.Indicator(
                state = pull, isRefreshing = refreshing,
                modifier = Modifier.align(Alignment.TopCenter).padding(top = top - 12.dp),
            )
        },
    ) {
        LazyColumn(
            modifier = Modifier.fillMaxSize().windowInsetsPadding(WindowInsets.displayCutout.only(WindowInsetsSides.Horizontal)),
            contentPadding = PaddingValues(start = 16.dp, end = 16.dp, top = top, bottom = bottom),
        ) {
            spaces(model, connection, connections, strings)
            general(model, hiddenWidgets) {
                scope.launch { if (hidden.showAgain()) loader.refresh() }
            }
            appearance(model)
            models(model, space?.models, modelsError, status, saving, saveError) { value -> scope.launch { settings.setDefaultModel(value) } }
            gateway(model)
            automation(model)
            feedback(model)
            usage(model)
            val report = statusStore.report
            spaceStatus(connection, status, space, loading, peers, statusHeadRows(report, space, peers))
            if (peers.isNotEmpty()) peerRows(peers, space, report)
            report?.mesh?.let { meshRows(it) }
            report?.runtimes?.let { runtimeRows(it) }
            report?.speech?.let { speechRows(it) }
            space?.let { s ->
                if (s.services.isNotEmpty()) serviceRows(s.services, icons, statusStore)
                if (s.backups.isNotEmpty()) backupRows(s)
            }
            packages(model)
            account(model, accountSection)
            pages(model)
            about()
        }
    }

    SignOutDialog(model, connection)
    ServiceConfirmation(statusStore, scope) { settings.refresh() }
}

@Composable
internal fun SignOutDialog(model: AppModel, connection: Connection) {
    if (model.confirmingSignOut) {
        AlertDialog(
            containerColor = AiTheme.tokens.solid,
            onDismissRequest = { model.confirmingSignOut = false },
            title = { Text(stringResource(R.string.settings_sign_out_title, connection.name)) },
            text = { Text(stringResource(if (connection.isPaired) R.string.pair_sign_out_detail else R.string.settings_sign_out_detail)) },
            confirmButton = {
                TextButton(onClick = {
                    model.confirmingSignOut = false
                    model.signOut(connection)
                }) { Text(stringResource(R.string.settings_sign_out), color = ThemeTokens.danger) }
            },
            dismissButton = {
                TextButton(onClick = { model.confirmingSignOut = false }) { Text(stringResource(R.string.settings_cancel)) }
            },
        )
    }
}

/** Texts the list needs outside composition (section headers are made in LazyListScope). */
private class SettingsStrings(val selected: String) {
    companion object {
        @Composable
        fun current() = SettingsStrings(selected = stringResource(R.string.settings_selected))
    }
}

// Sections

/** One row of a card. */
internal class SettingsRow(val key: String, val content: @Composable RowScope.() -> Unit, val onClick: (() -> Unit)? = null)

/**
 * A section as the panel's settings draws one (src/web/styles.css `.setpage-title`, `.setcard`): a
 * title over its cards. [title] is null for a card that continues the section above it.
 */
internal fun LazyListScope.section(
    key: String,
    header: (@Composable () -> String)?,
    footer: (@Composable () -> Unit)? = null,
    rows: List<SettingsRow>,
) {
    if (header != null) sectionTitle(key, header)
    card(key, rows = rows, footer = footer)
}

internal fun LazyListScope.sectionTitle(key: String, title: @Composable () -> String) {
    item(key = "$key-title") {
        Text(
            title(), style = HomeType.footnote, fontWeight = FontWeight.Medium, color = AiTheme.tokens.secondaryText,
            modifier = Modifier.padding(start = 2.dp, end = 2.dp, top = 26.dp, bottom = 12.dp).semantics { heading() },
        )
    }
}

/**
 * The rows of one bordered card, a hairline between them, with a small [subhead] inside its top
 * (`.sethead`) and a footer under it. Each row is an item of the page's LazyColumn, so a long list
 * of services is lazy too.
 */
internal fun LazyListScope.card(
    key: String,
    subhead: (@Composable () -> String)? = null,
    footer: (@Composable () -> Unit)? = null,
    rows: List<SettingsRow>,
    spaced: Boolean = false,
) {
    if (rows.isEmpty()) return
    if (spaced) item(key = "$key-gap") { Spacer(Modifier.height(12.dp)) }
    val all = if (subhead == null) rows else listOf(SettingsRow("subhead", content = {
        Text(subhead(), style = HomeType.footnote, fontWeight = FontWeight.Medium, color = AiTheme.tokens.secondaryText, modifier = Modifier.semantics { heading() })
    })) + rows
    all.forEachIndexed { i, row ->
        item(key = "$key-${row.key}") {
            CardRow(first = i == 0, last = i == all.size - 1, compact = subhead != null && i == 0, onClick = row.onClick, content = row.content)
        }
    }
    if (footer != null) {
        item(key = "$key-footer") {
            Box(Modifier.padding(start = 16.dp, end = 16.dp, top = 6.dp)) { footer() }
        }
    }
}

@Composable
private fun CardRow(first: Boolean, last: Boolean, compact: Boolean, onClick: (() -> Unit)?, content: @Composable RowScope.() -> Unit) {
    val t = AiTheme.tokens
    Row(
        Modifier
            .fillMaxWidth()
            .cardPiece(first, last, 12.dp, t.text.copy(alpha = 0.02f), t.hairline)
            .then(if (onClick != null) Modifier.clickable(onClick = onClick) else Modifier)
            .then(
                if (compact) Modifier.padding(start = 16.dp, end = 16.dp, top = 14.dp, bottom = 6.dp)
                else Modifier.heightIn(min = 48.dp).padding(horizontal = 16.dp, vertical = 10.dp),
            ),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
        content = content,
    )
}

@Composable
internal fun Footer(text: String) {
    Text(text, style = HomeType.footnote, color = AiTheme.tokens.secondaryText)
}

/** A label and its value, as `LabeledContent`. */
@Composable
internal fun RowScope.Labeled(label: String, value: String) {
    val t = AiTheme.tokens
    Text(label, style = HomeType.body, color = t.text, modifier = Modifier.weight(1f))
    Text(value, style = HomeType.body, color = t.secondaryText, maxLines = 1, overflow = TextOverflow.Ellipsis, textAlign = TextAlign.End)
}

// This phone's Spaces

private fun LazyListScope.spaces(model: AppModel, connection: Connection, connections: List<Connection>, strings: SettingsStrings) {
    section(
        "spaces",
        header = { stringResource(R.string.settings_spaces) },
        footer = { Footer(stringResource(R.string.settings_spaces_footer)) },
        rows = spaceRows(model, connection, connections, strings.selected),
    )
}

/** The saved Spaces and Add a Space; the shell's sheet lists them too ([dev.aispace.android.ui.shell.SpacesSheet]). */
internal fun spaceRows(model: AppModel, connection: Connection, connections: List<Connection>, selectedLabel: String) =
    connections.map { c ->
        SettingsRow("space-${c.id}", content = {
            SpaceRow(model, c, selected = c.id == connection.id, selectedLabel = selectedLabel)
        })
    } + SettingsRow("add", onClick = { model.showingAdd = true }, content = {
        val t = AiTheme.tokens
        Icon(Icons.Filled.Add, contentDescription = null, tint = t.accent, modifier = Modifier.size(22.dp))
        Text(stringResource(R.string.settings_add_space), style = HomeType.body, color = t.accent)
    })

/** A saved Space: a tap switches to it; its menu (or a long press) removes it from this phone. */
@Composable
private fun RowScope.SpaceRow(model: AppModel, c: Connection, selected: Boolean, selectedLabel: String) {
    val t = AiTheme.tokens
    var menu by remember { mutableStateOf(false) }
    var asking by remember { mutableStateOf(false) }
    if (asking) AlertDialog(
        containerColor = t.solid,
        onDismissRequest = { asking = false },
        title = { Text(stringResource(R.string.settings_remove_title, c.name)) },
        text = { Text(stringResource(if (c.isPaired) R.string.pair_remove_paired_detail else R.string.settings_remove_detail)) },
        confirmButton = {
            TextButton(onClick = {
                asking = false
                model.remove(c.id)
            }) { Text(stringResource(R.string.settings_remove), color = ThemeTokens.danger) }
        },
        dismissButton = { TextButton(onClick = { asking = false }) { Text(stringResource(R.string.settings_cancel)) } },
    )
    Row(
        Modifier
            .weight(1f)
            .combinedClickable(onLongClick = { menu = true }, onClick = { model.select(c.id) })
            .semantics { if (selected) stateDescription = selectedLabel },
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(c.name, style = HomeType.body, color = t.text, maxLines = 1, overflow = TextOverflow.Ellipsis)
            Text(c.url.toString(), style = HomeType.footnote, color = t.secondaryText, maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
        if (selected) Icon(Icons.Filled.Check, contentDescription = null, tint = t.accent, modifier = Modifier.size(22.dp))
    }
    Box {
        IconButton(onClick = { menu = true }, modifier = Modifier.size(36.dp)) {
            Icon(Icons.Filled.MoreVert, contentDescription = stringResource(R.string.settings_more), tint = t.secondaryText)
        }
        DropdownMenu(expanded = menu, onDismissRequest = { menu = false }) {
            DropdownMenuItem(
                text = { Text(stringResource(R.string.settings_remove)) },
                onClick = {
                    menu = false
                    asking = true
                },
                leadingIcon = { Icon(Icons.Outlined.Delete, contentDescription = null) },
                colors = MenuDefaults.itemColors(textColor = ThemeTokens.danger, leadingIconColor = ThemeTokens.danger),
            )
        }
    }
}

// This phone's display

/** General: what the panel's General section has that a phone has too (widgets, the language, the voice's). */
private fun LazyListScope.general(model: AppModel, hiddenWidgets: List<String>, onShowAgain: () -> Unit) {
    section(
        "general",
        header = { stringResource(R.string.settings_section_general) },
        rows = listOfNotNull(
            SettingsRow("widgets", onClick = { model.updateShowsWidgets(!model.showsWidgets) }, content = {
                val t = AiTheme.tokens
                Text(stringResource(R.string.settings_widgets), style = HomeType.body, color = t.text, modifier = Modifier.weight(1f))
                Switch(checked = model.showsWidgets, onCheckedChange = { model.updateShowsWidgets(it) })
            }),
            // Widgets removed from the panel are left out of every client's widgets, these screens' too.
            if (hiddenWidgets.isEmpty()) null else SettingsRow("hidden-widgets", onClick = onShowAgain, content = { HiddenWidgetsRow(hiddenWidgets.size) }),
            languageRow(),
            SettingsRow("voice-language", content = { VoiceLanguageRow(model) }),
            pendingSharesRow(),
        ),
    )
    card(
        "pet",
        spaced = true,
        footer = { Footer(stringResource(R.string.pet_note)) },
        rows = listOfNotNull(
            SettingsRow("pet", onClick = { model.updateShowsPet(!model.showsPet) }, content = {
                Text(stringResource(R.string.pet_label), style = HomeType.body, color = AiTheme.tokens.text, modifier = Modifier.weight(1f))
                Switch(checked = model.showsPet, onCheckedChange = { model.updateShowsPet(it) })
            }),
            if (!model.showsPet) null else SettingsRow("pet-size", content = {
                Text(stringResource(R.string.pet_size), style = HomeType.body, color = AiTheme.tokens.text, modifier = Modifier.weight(1f))
                Segments(
                    listOf(
                        PetSize.Small to stringResource(R.string.pet_size_small),
                        PetSize.Medium to stringResource(R.string.pet_size_medium),
                        PetSize.Large to stringResource(R.string.pet_size_large),
                    ),
                    model.petSize,
                ) { model.updatePetSize(it) }
            }),
        ),
    )
}

/** The app's own settings that are not the Space's, whichever its main screen is. */
internal fun phoneRows() = listOf(pendingSharesRow(), languageRow())

private fun pendingSharesRow() = SettingsRow("pending-shares", content = { PendingSharesRow() })

private fun languageRow() = SettingsRow("language", content = {
    val context = LocalContext.current
    val name = remember(Lang.current) {
        val locale = Locale.forLanguageTag(Lang.current)
        locale.getDisplayLanguage(locale).replaceFirstChar { it.titlecase(locale) }
    }
    Row(
        Modifier.weight(1f).clickable { openLanguageSettings(context) },
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Labeled(stringResource(R.string.settings_language), name)
    }
})

/** Pictures shared to the app and not yet kept by a Space, to retry or delete (the share screen without a picture). */
@Composable
private fun RowScope.PendingSharesRow() {
    val context = LocalContext.current
    Row(
        Modifier.weight(1f).clickable { context.startActivity(android.content.Intent(context, dev.aispace.android.ui.shell.ShareActivity::class.java)) },
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(stringResource(R.string.share_pending), style = HomeType.body, color = AiTheme.tokens.text, modifier = Modifier.weight(1f))
        Icon(Icons.AutoMirrored.Filled.KeyboardArrowRight, contentDescription = null, tint = AiTheme.tokens.secondaryText)
    }
}

/**
 * What voice input is transcribed in (docs/speech.md#languages), as on the iPhone: Same as AI Space
 * (the default), Detect automatically, or one of the languages every speech provider takes. The
 * languages are named in the app's language.
 */
@Composable
private fun RowScope.VoiceLanguageRow(model: AppModel) {
    val t = AiTheme.tokens
    var open by remember { mutableStateOf(false) }
    val same = stringResource(R.string.settings_voice_same_as_app)
    val detect = stringResource(R.string.settings_voice_detect)
    val choices = remember(Lang.current, same, detect) {
        val shown = Locale.getDefault()
        listOf(VoiceLanguage.SAME_AS_APP to same, VoiceLanguage.DETECT to detect) + VoiceLanguage.codes.map { code ->
            code to Locale.forLanguageTag(code).getDisplayLanguage(shown).replaceFirstChar { it.titlecase(shown) }
        }
    }
    val label = stringResource(R.string.settings_voice_language)
    Box(Modifier.weight(1f)) {
        Row(Modifier.fillMaxWidth().clickable { open = true }, verticalAlignment = Alignment.CenterVertically) {
            Labeled(label, choices.firstOrNull { it.first == model.voiceLanguage }?.second ?: same)
        }
        DropdownMenu(expanded = open, onDismissRequest = { open = false }) {
            for ((value, name) in choices) {
                val on = value == model.voiceLanguage
                DropdownMenuItem(
                    text = { Text(name) },
                    onClick = {
                        open = false
                        model.updateVoiceLanguage(value)
                    },
                    trailingIcon = if (on) {
                        { Icon(Icons.Filled.Check, contentDescription = stringResource(R.string.settings_selected), tint = t.accent) }
                    } else {
                        null
                    },
                )
            }
        }
    }
}

/** Appearance: the mode, the panel's themes and their adjustments (AppearanceSection.kt). */
private fun LazyListScope.appearance(model: AppModel) = appearanceSection(model)

/**
 * The app's language: Android 13 and later keep one per app, chosen in the system's settings for the
 * app (it lists the languages res/xml/locales_config.xml names); before that the app follows the phone.
 */
private fun openLanguageSettings(context: Context) {
    val perApp = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
        Intent(Settings.ACTION_APP_LOCALE_SETTINGS, Uri.fromParts("package", context.packageName, null))
    } else {
        null
    }
    for (intent in listOfNotNull(perApp, Intent(Settings.ACTION_LOCALE_SETTINGS))) {
        try {
            context.startActivity(intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
            return
        } catch (_: ActivityNotFoundException) {
        }
    }
}

/** A small segmented control: the options side by side, the chosen one raised. */
@Composable
internal fun <T> Segments(options: List<Pair<T, String>>, selected: T, onSelect: (T) -> Unit) {
    val t = AiTheme.tokens
    Row(
        Modifier.background(t.hairline, RoundedCornerShape(9.dp)).padding(2.dp),
        horizontalArrangement = Arrangement.spacedBy(2.dp),
    ) {
        options.forEach { (value, label) ->
            val on = value == selected
            Box(
                Modifier
                    .then(if (on) Modifier.shadow(1.dp, RoundedCornerShape(7.dp)) else Modifier)
                    .background(if (on) t.solid else Color.Transparent, RoundedCornerShape(7.dp))
                    .clickable { onSelect(value) }
                    .semantics {
                        role = Role.RadioButton
                        this.selected = on
                    }
                    .padding(horizontal = 10.dp, vertical = 5.dp),
                contentAlignment = Alignment.Center,
            ) {
                Text(label, style = HomeType.footnote, fontWeight = if (on) FontWeight.SemiBold else FontWeight.Normal, color = t.text, maxLines = 1)
            }
        }
    }
}

// The Space

private fun LazyListScope.spaceStatus(
    connection: Connection,
    status: LoaderStatus,
    space: SpaceSettings?,
    loading: Boolean,
    peers: List<PeerStatus>,
    head: List<SettingsRow>,
) {
    val rows = ArrayList<SettingsRow>()
    rows += SettingsRow("status", content = { Labeled(connection.name, statusText(status)) })
    rows += head
    if (space != null) {
        rows += SettingsRow("services", content = {
            Labeled(
                stringResource(R.string.settings_services),
                "${space.services.count { it.state == SpaceService.State.running }} / ${space.services.size}",
            )
        })
        if (peers.isNotEmpty()) {
            rows += SettingsRow("peers", content = {
                Labeled(stringResource(R.string.settings_peers), "${peers.count { !it.isOffline }} / ${peers.size}")
            })
        }
        if (space.backups.isNotEmpty()) {
            rows += SettingsRow("backups", content = {
                Labeled(
                    stringResource(R.string.settings_backups),
                    "${space.backups.count { it.state == SpaceBackup.State.ok }} / ${space.backups.count { it.state != SpaceBackup.State.retired }}",
                )
            })
        }
    } else if (loading) {
        rows += SettingsRow("loading", content = {
            CircularProgressIndicator(Modifier.size(18.dp), strokeWidth = 2.dp)
            Text(stringResource(R.string.settings_loading), style = HomeType.body, color = AiTheme.tokens.secondaryText)
        })
    }
    section(
        "space",
        header = { stringResource(R.string.settings_section_status) },
        footer = { Footer(connection.url.toString()) },
        rows = rows,
    )
}

@Composable
private fun statusText(status: LoaderStatus): String = stringResource(
    when (status) {
        LoaderStatus.Ok -> R.string.settings_connected
        LoaderStatus.Loading -> R.string.settings_connecting
        LoaderStatus.SignInNeeded -> R.string.settings_signed_out
        is LoaderStatus.Unreachable -> R.string.settings_unreachable
        is LoaderStatus.Incompatible -> R.string.settings_incompatible
        else -> R.string.settings_connecting
    },
)

/**
 * Models: the Space's default model, the one setting here that changes the Space itself, on its card
 * once the Space has sent it; the app models on a card of their own.
 */
private fun LazyListScope.models(
    model: AppModel,
    m: ModelPreferences?,
    readError: String?,
    status: LoaderStatus,
    saving: Boolean,
    saveError: String?,
    choose: (String?) -> Unit,
) {
    sectionTitle("models") { stringResource(R.string.settings_models) }
    if (m != null) {
        defaultModel(m, status, saving, saveError, choose)
    } else if (readError != null) {
        // The preferences could not be read: say so rather than leave the row out.
        card(
            "models-unavailable",
            rows = listOf(
                SettingsRow("default", content = {
                    Text(stringResource(R.string.settings_default_model), style = HomeType.body, color = AiTheme.tokens.text, modifier = Modifier.weight(1f))
                    Text(
                        stringResource(R.string.hub_unavailable, readError), style = HomeType.footnote, color = AiTheme.tokens.secondaryText,
                        maxLines = 2, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f, fill = false),
                    )
                }),
            ),
        )
    }
    card(
        "app-models",
        rows = listOf(
            pageRow("app-models", R.string.settings_app_models, Icons.Outlined.Memory, HubPage.AppModels, model),
            pageRow("clis", R.string.clis_title, Icons.Outlined.Dns, HubPage.MachineClis, model),
        ),
        spaced = m != null || readError != null,
    )
}

private fun LazyListScope.defaultModel(
    m: ModelPreferences,
    status: LoaderStatus,
    saving: Boolean,
    saveError: String?,
    choose: (String?) -> Unit,
) {
    val rows = ArrayList<SettingsRow>()
    rows += SettingsRow("default", content = {
        val t = AiTheme.tokens
        var open by remember { mutableStateOf(false) }
        val enabled = !saving && status == LoaderStatus.Ok
        val environment = stringResource(R.string.settings_environment_defaults)
        val current = m.defaultModel
        Text(stringResource(R.string.settings_default_model), style = HomeType.body, color = t.text, modifier = Modifier.weight(1f))
        Box {
            Row(
                Modifier
                    .clickable(enabled = enabled) { open = true }
                    .alpha(if (enabled) 1f else 0.5f)
                    .padding(vertical = 4.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                val missing = ModelChoices.savedMissing(current, m.options.map { it.value })
                val savedMissing = stringResource(R.string.models_saved_missing)
                val shown = when {
                    current == null -> environment
                    missing != null -> "$missing ($savedMissing)"
                    else -> m.options.firstOrNull { it.value == current }?.let { choiceLabel(it.label, it.unavailable) } ?: current
                }
                Text(
                    shown, style = HomeType.body, color = t.secondaryText,
                    maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f, fill = false),
                )
                Icon(Icons.AutoMirrored.Filled.KeyboardArrowRight, contentDescription = null, tint = t.secondaryText, modifier = Modifier.size(18.dp))
            }
            DropdownMenu(expanded = open, onDismissRequest = { open = false }) {
                ModelChoice(environment, current == null) {
                    open = false
                    choose(null)
                }
                ModelChoices.savedMissing(current, m.options.map { it.value })?.let { missing ->
                    ModelChoice("$missing (${stringResource(R.string.models_saved_missing)})", true, enabled = false) { open = false }
                }
                m.options.forEach { option ->
                    ModelChoice(choiceLabel(option.label, option.unavailable), current == option.value, enabled = option.unavailable == null) {
                        open = false
                        choose(option.value)
                    }
                }
            }
        }
    })
    if (saveError != null) {
        rows += SettingsRow("error", content = {
            Icon(Icons.Outlined.Warning, contentDescription = null, tint = ThemeTokens.warning, modifier = Modifier.size(18.dp))
            Text(stringResource(R.string.settings_not_saved, saveError), style = HomeType.footnote, color = AiTheme.tokens.text)
        })
    }
    card(
        "models",
        footer = {
            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Footer(stringResource(R.string.settings_models_footer))
                val apps = m.appDefault
                val base = m.baseDefault
                if (apps != null && base != null) Footer(stringResource(R.string.settings_models_defaults, apps, base))
            }
        },
        rows = rows,
    )
}

@Composable
private fun ModelChoice(label: String, on: Boolean, enabled: Boolean = true, onClick: () -> Unit) {
    DropdownMenuItem(
        text = { Text(label) },
        onClick = onClick,
        enabled = enabled,
        leadingIcon = if (on) {
            { Icon(Icons.Filled.Check, contentDescription = null) }
        } else {
            { Box(Modifier.size(24.dp)) }
        },
    )
}

/** A row that opens one of the Space's pages, drawn by the app from the Space's routes. */
internal fun pageRow(key: String, title: Int, icon: ImageVector, page: HubPage, model: AppModel) = SettingsRow(key, onClick = { model.hubPage = page }, content = {
    val t = AiTheme.tokens
    Icon(icon, contentDescription = null, tint = t.accent, modifier = Modifier.size(22.dp))
    Text(stringResource(title), style = HomeType.body, color = t.text, modifier = Modifier.weight(1f))
    Icon(Icons.AutoMirrored.Filled.KeyboardArrowRight, contentDescription = null, tint = t.secondaryText.copy(alpha = 0.5f), modifier = Modifier.size(18.dp))
})

/** Automation: the scheduled tasks and the events and calls. */
private fun LazyListScope.automation(model: AppModel) {
    section(
        "automation",
        header = { stringResource(R.string.settings_section_automation) },
        rows = listOf(
            pageRow("tasks", R.string.settings_tasks, Icons.Outlined.Schedule, HubPage.Tasks, model),
            pageRow("events", R.string.settings_events, Icons.Outlined.Bolt, HubPage.Events, model),
        ),
    )
}

/** Feedback: the button on app pages and the Fix Engineer. */
private fun LazyListScope.feedback(model: AppModel) {
    section(
        "feedback",
        header = { stringResource(R.string.settings_section_feedback) },
        rows = listOf(pageRow("feedback", R.string.settings_feedback, Icons.Outlined.Feedback, HubPage.Feedback, model)),
    )
}

/** Usage: by model and by app. */
private fun LazyListScope.usage(model: AppModel) {
    section(
        "usage",
        header = { stringResource(R.string.settings_section_usage) },
        rows = listOf(
            pageRow("model-usage", R.string.settings_model_usage, Icons.Outlined.BarChart, HubPage.ModelUsage, model),
            pageRow("app-usage", R.string.settings_app_usage, Icons.Outlined.Timeline, HubPage.AppUsage, model),
        ),
    )
}

/** Packages: the Space's apps and connections. */
private fun LazyListScope.packages(model: AppModel) {
    section(
        "packages",
        header = { stringResource(R.string.settings_section_packages) },
        rows = listOf(pageRow("packages", R.string.settings_packages, Icons.Outlined.Inventory2, HubPage.Packages, model)),
    )
}

/** The Space's pages the panel keeps outside its settings (tiles on its home): inbox, chat, terminal. */
private fun LazyListScope.pages(model: AppModel) {
    section(
        "pages",
        header = { stringResource(R.string.settings_space) },
        footer = { Footer(stringResource(R.string.settings_pages_footer)) },
        rows = listOf(
            pageRow("inbox", R.string.settings_inbox, Icons.Outlined.Inbox, HubPage.Inbox, model),
            pageRow("chat", R.string.settings_chat, Icons.Outlined.Forum, HubPage.Chat(null), model),
            pageRow("terminal", R.string.settings_terminal, Icons.Outlined.Terminal, HubPage.Terminal, model),
        ),
    )
}

private fun LazyListScope.backupRows(s: SpaceSettings) {
    val target = s.backupTarget
    val footer: (@Composable () -> Unit)? = target?.let { t -> @Composable { Footer(t) } }
    card(
        "backups",
        spaced = true,
        subhead = { stringResource(R.string.settings_backups) },
        footer = footer,
        rows = s.backups.distinctBy { it.id }.map { backup ->
            SettingsRow("backup-${backup.id}", content = {
                StateRow(dot = backupColor(backup.state), title = backup.app, detail = backupDetail(backup), value = backupText(backup.state))
            })
        },
    )
}

/** A dot for the state, a title with its detail, and the state in words. */
@Composable
internal fun RowScope.StateRow(dot: Color, title: String, detail: String?, value: String) {
    val t = AiTheme.tokens
    Box(Modifier.size(9.dp).background(dot, CircleShape))
    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(1.dp)) {
        Text(title, style = HomeType.body, color = t.text, maxLines = 1, overflow = TextOverflow.Ellipsis)
        if (!detail.isNullOrEmpty()) Text(detail, style = HomeType.caption, color = t.secondaryText, maxLines = 2, overflow = TextOverflow.Ellipsis)
    }
    Text(value, style = HomeType.subheadline, color = t.secondaryText, maxLines = 1)
}

@Composable
internal fun ServiceState(state: SpaceService.State) {
    val t = AiTheme.tokens
    val (color, text) = when (state) {
        SpaceService.State.running -> ThemeTokens.success to R.string.settings_running
        SpaceService.State.down -> ThemeTokens.danger to R.string.settings_not_answering
        SpaceService.State.paused -> t.secondaryText to R.string.settings_paused
        SpaceService.State.unknown -> t.secondaryText to R.string.settings_unknown
    }
    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
        Box(Modifier.size(9.dp).background(color, CircleShape))
        Text(stringResource(text), style = HomeType.subheadline, color = t.secondaryText, maxLines = 1)
    }
}

@Composable
private fun backupColor(state: SpaceBackup.State): Color = when (state) {
    SpaceBackup.State.ok -> ThemeTokens.success
    SpaceBackup.State.stale -> ThemeTokens.warning
    SpaceBackup.State.failed -> ThemeTokens.danger
    SpaceBackup.State.retired, SpaceBackup.State.none -> AiTheme.tokens.secondaryText
}

@Composable
private fun backupText(state: SpaceBackup.State): String = stringResource(
    when (state) {
        SpaceBackup.State.ok -> R.string.settings_backup_ok
        SpaceBackup.State.stale -> R.string.settings_backup_stale
        SpaceBackup.State.failed -> R.string.settings_backup_failed
        SpaceBackup.State.retired -> R.string.settings_backup_retired
        SpaceBackup.State.none -> R.string.settings_backup_none
    },
)

@Composable
private fun backupDetail(backup: SpaceBackup): String {
    val context = LocalContext.current
    val parts = ArrayList<String>()
    backup.count?.let { parts += context.resources.getQuantityString(R.plurals.settings_count_snapshots, it, it) }
    backup.lastOk?.let { parts += Times.ago(it) }
    Nums.long(backup.lastOkBytes)?.let { parts += Formatter.formatShortFileSize(context, it) }
    if (backup.state == SpaceBackup.State.failed) backup.lastError?.let { parts += it }
    return parts.joinToString(" · ")
}

// The session and the app

/** Account: the sign-in to this Space, and the web panel that manages it. */
private fun LazyListScope.account(model: AppModel, builtin: AccountSection) {
    // The panel's order under the built-in sign-in: change password, the sessions, then sign out.
    sectionTitle("account") { stringResource(R.string.settings_section_account) }
    builtinAccount(builtin)
    card(
        "account",
        spaced = builtin.store.offered,
        footer = {
            Footer(stringResource(if (builtin.store.offered) R.string.account_session_footer_builtin else R.string.settings_session_footer))
        },
        rows = listOf(
            SettingsRow("web-panel", onClick = { model.openWebPanel() }, content = {
                val t = AiTheme.tokens
                Icon(Icons.Outlined.Public, contentDescription = null, tint = t.accent, modifier = Modifier.size(22.dp))
                Text(stringResource(R.string.settings_open_web_panel), style = HomeType.body, color = t.text, modifier = Modifier.weight(1f))
            }),
            signOutRow(model),
        ),
    )
}

/** Asks first ([SignOutDialog]). */
internal fun signOutRow(model: AppModel) = SettingsRow("sign-out", onClick = { model.confirmingSignOut = true }, content = {
    Text(stringResource(R.string.settings_sign_out), style = HomeType.body, color = ThemeTokens.danger)
})

internal fun aboutRows() = listOf(
    SettingsRow("version", content = { Labeled(stringResource(R.string.settings_version), BuildConfig.VERSION_NAME) }),
)

private fun LazyListScope.about() {
    section(
        "about",
        header = { stringResource(R.string.settings_about) },
        rows = aboutRows(),
    )
}
