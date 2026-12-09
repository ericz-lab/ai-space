package dev.aispace.android.ui.hub

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.KeyboardArrowDown
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowRight
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import dev.aispace.android.R
import dev.aispace.android.core.Catalogue
import dev.aispace.android.core.DeviceAppUsageRow
import dev.aispace.android.core.DeviceUsageRow
import dev.aispace.android.core.HubFormat
import dev.aispace.android.core.ISO8601
import dev.aispace.android.live.AppUsageStore
import dev.aispace.android.ui.theme.AiTheme

/**
 * App usage's device section, as the iPhone shows it (HubUsageViews.swift): each Space client's
 * foreground time, visits and last use in the page's window, opening to the apps used on it.
 */
internal fun LazyListScope.deviceUsage(store: AppUsageStore, catalogue: Catalogue?) {
    group(
        key = "devices",
        headerContent = { Header(stringResource(R.string.usage_devices)) },
        footer = { Text(stringResource(R.string.usage_devices_footer)) },
    ) {
        val error = store.devicesError
        val devices = store.devices
        when {
            error != null -> Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 12.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                Text(stringResource(R.string.usage_devices_unavailable), color = AiTheme.tokens.secondaryText)
                Text(error, style = MaterialTheme.typography.bodySmall, color = AiTheme.tokens.secondaryText)
            }
            !store.devicesLoaded -> Row(Modifier.fillMaxWidth().padding(16.dp)) {
                CircularProgressIndicator(Modifier.size(18.dp), strokeWidth = 2.dp, color = AiTheme.tokens.accent)
            }
            devices.isEmpty() -> NoteCell(stringResource(R.string.usage_devices_empty))
            else -> devices.forEachIndexed { i, device ->
                if (i > 0) HorizontalDivider(Modifier.padding(start = 16.dp), color = AiTheme.tokens.hairline)
                DeviceRow(device, catalogue)
            }
        }
    }
}

@Composable
private fun DeviceRow(device: DeviceUsageRow, catalogue: Catalogue?) {
    val t = AiTheme.tokens
    var open by rememberSaveable(device.id) { mutableStateOf(false) }
    Column(Modifier.fillMaxWidth()) {
        Row(
            Modifier.fillMaxWidth().clickable { open = !open }.padding(horizontal = 16.dp, vertical = 10.dp),
            horizontalArrangement = Arrangement.spacedBy(10.dp),
            verticalAlignment = Alignment.Top,
        ) {
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text("${device.clientName} · ${device.shortId}", color = t.text, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f))
                    Spacer(Modifier.size(8.dp))
                    Text(HubFormat.duration(device.activeMs), color = t.text, style = MaterialTheme.typography.bodyMedium)
                }
                val small = MaterialTheme.typography.bodySmall
                Text(stringResource(R.string.usage_device_visits, device.sessions), style = small, color = t.secondaryText)
                device.lastAt?.let { ISO8601.parse(it) }?.let {
                    Text(stringResource(R.string.usage_device_last_used, dateTime(it)), style = small, color = t.secondaryText)
                }
                SelectionContainer {
                    Text(device.deviceId, style = MaterialTheme.typography.labelSmall, color = t.secondaryText, maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
            }
            Icon(
                if (open) Icons.Filled.KeyboardArrowDown else Icons.AutoMirrored.Filled.KeyboardArrowRight,
                contentDescription = null, tint = t.secondaryText, modifier = Modifier.size(18.dp),
            )
        }
        if (open) DeviceApps(device.apps, catalogue)
    }
}

@Composable
private fun DeviceApps(apps: List<DeviceAppUsageRow>?, catalogue: Catalogue?) {
    val t = AiTheme.tokens
    val small = MaterialTheme.typography.bodySmall
    Column(Modifier.fillMaxWidth().padding(start = 32.dp, end = 16.dp, bottom = 10.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        when {
            apps == null -> Text(stringResource(R.string.usage_device_apps_unavailable), style = small, color = t.secondaryText)
            apps.isEmpty() -> Text(stringResource(R.string.usage_device_apps_empty), style = small, color = t.secondaryText)
            else -> for (app in apps) {
                Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                    Text(catalogue?.apps?.firstOrNull { it.ref == app.key }?.displayTitle() ?: app.key, color = t.text, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    Row {
                        Text(stringResource(R.string.usage_device_opens, app.opens), style = small, color = t.secondaryText, modifier = Modifier.weight(1f))
                        Text(app.activeMs?.let { HubFormat.duration(it) } ?: stringResource(R.string.usage_device_time_not_measured), style = small, color = t.secondaryText)
                    }
                }
            }
        }
    }
}
