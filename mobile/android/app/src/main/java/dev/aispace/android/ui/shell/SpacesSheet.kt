package dev.aispace.android.ui.shell

import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.asPaddingValues
import androidx.compose.foundation.layout.navigationBars
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowRight
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.outlined.DesktopWindows
import androidx.compose.material.icons.outlined.Public
import androidx.compose.material.icons.outlined.Terminal
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Text
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import dev.aispace.android.AppModel
import dev.aispace.android.HubPage
import dev.aispace.android.R
import dev.aispace.android.core.Connection
import dev.aispace.android.ui.home.HomeType
import dev.aispace.android.ui.settings.SettingsRow
import dev.aispace.android.ui.settings.aboutRows
import dev.aispace.android.ui.settings.section
import dev.aispace.android.ui.settings.signOutRow
import dev.aispace.android.ui.settings.spaceRows
import dev.aispace.android.ui.settings.phoneRows
import dev.aispace.android.ui.theme.AiTheme

/**
 * What this app keeps beside the shell, from the rail's Spaces row (`aispace://spaces`): the saved Spaces, the
 * app tabs left open, the terminal and the remote desktop it draws itself, and the phone's own few settings.
 * Everything else is the shell's, its Settings included.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun SpacesSheet(model: AppModel, connection: Connection) {
    val connections by model.store.connections.collectAsState()
    val selected = stringResource(R.string.settings_selected)
    val tabs = model.appTabs.filter { it.connection == connection.id }
    ModalBottomSheet(
        onDismissRequest = { model.showingSpaces = false },
        sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
        containerColor = AiTheme.tokens.solid,
    ) {
        LazyColumn(
            contentPadding = PaddingValues(
                start = 16.dp, end = 16.dp, bottom = WindowInsets.navigationBars.asPaddingValues().calculateBottomPadding() + 16.dp,
            ),
        ) {
            section("spaces", header = { stringResource(R.string.shell_spaces) }, rows = spaceRows(model, connection, connections, selected))
            if (tabs.isNotEmpty()) {
                section("tabs", header = { stringResource(R.string.shell_open_tabs) }, rows = tabs.map { tab ->
                    SettingsRow("tab-${tab.id}", onClick = {
                        model.showingSpaces = false
                        model.showTab(tab.id)
                    }, content = {
                        val t = AiTheme.tokens
                        Icon(Icons.Outlined.Public, contentDescription = null, tint = t.secondaryText, modifier = Modifier.size(22.dp))
                        Text(tab.title, style = HomeType.body, color = t.text, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f))
                        IconButton(onClick = { model.closeTab(tab.id) }, modifier = Modifier.size(32.dp)) {
                            Icon(Icons.Filled.Close, contentDescription = stringResource(R.string.shell_close_tab_named, tab.title), tint = t.secondaryText, modifier = Modifier.size(18.dp))
                        }
                    })
                })
            }
            section(
                "phone",
                header = { stringResource(R.string.shell_on_this_phone) },
                rows = listOf(
                    native(model, "terminal", R.string.settings_terminal, Icons.Outlined.Terminal, HubPage.Terminal),
                    native(model, "desktop", R.string.desk_title, Icons.Outlined.DesktopWindows, HubPage.Desktop),
                ) + phoneRows() + aboutRows() + signOutRow(model),
            )
        }
    }
}

private fun native(model: AppModel, key: String, title: Int, icon: ImageVector, page: HubPage) =
    SettingsRow(key, onClick = { model.openNative(page) }, content = {
        val t = AiTheme.tokens
        Icon(icon, contentDescription = null, tint = t.accent, modifier = Modifier.size(22.dp))
        Text(stringResource(title), style = HomeType.body, color = t.text, modifier = Modifier.weight(1f))
        Icon(Icons.AutoMirrored.Filled.KeyboardArrowRight, contentDescription = null, tint = t.secondaryText.copy(alpha = 0.5f), modifier = Modifier.size(18.dp))
    })
