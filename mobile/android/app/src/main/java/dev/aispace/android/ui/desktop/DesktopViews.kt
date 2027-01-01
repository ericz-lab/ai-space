package dev.aispace.android.ui.desktop

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.filled.MoreVert
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material.icons.outlined.Computer
import androidx.compose.material.icons.outlined.ContentCopy
import androidx.compose.material.icons.outlined.DesktopWindows
import androidx.compose.material.icons.outlined.DevicesOther
import androidx.compose.material.icons.outlined.LaptopMac
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import dev.aispace.android.R
import dev.aispace.android.core.DeskMachine
import dev.aispace.android.core.DeskOs
import dev.aispace.android.core.DeskPointer
import dev.aispace.android.core.DeskRules
import dev.aispace.android.core.DeskSourceWhy
import dev.aispace.android.core.DeskState
import dev.aispace.android.core.DeskTone
import dev.aispace.android.core.DeskWhere
import dev.aispace.android.core.DeskWhy
import dev.aispace.android.core.HubFormat
import dev.aispace.android.live.DesktopStore
import dev.aispace.android.ui.hub.Cell
import dev.aispace.android.ui.hub.Dot
import dev.aispace.android.ui.hub.Header
import dev.aispace.android.ui.hub.HubList
import dev.aispace.android.ui.hub.HubNotice
import dev.aispace.android.ui.hub.HubScaffold
import dev.aispace.android.ui.hub.group
import dev.aispace.android.ui.hub.groupItems
import dev.aispace.android.ui.theme.AiTheme
import dev.aispace.android.ui.theme.ThemeTokens
import kotlinx.coroutines.delay

/**
 * Remote Desktop (docs/desktop.md#the-viewer), drawn by the phone over the routes the panel's
 * window uses: a home of machines with their states and the recent sessions, then one session in
 * which the picture owns the page. Leaving the page ends the session (`bye`, then DELETE), and so
 * does the app going to the background (AppModel); the system back asks first while it is live.
 */
@Composable
fun DesktopPage(store: DesktopStore) {
    val session = store.session
    // The page going away ends what it opened.
    DisposableEffect(store) { onDispose { store.leave() } }
    if (session == null) {
        // Read again every 30 s while the machines are on show, as the panel's window does.
        LaunchedEffect(store) {
            while (true) {
                store.refresh()
                delay(30_000)
            }
        }
        DesktopHome(store)
    } else {
        BackHandler {
            if (session.live) store.confirmingLeave = true else store.leave()
        }
        DesktopSessionView(store, session)
        if (store.confirmingLeave) {
            AlertDialog(
                onDismissRequest = { store.confirmingLeave = false },
                title = { Text(stringResource(R.string.desk_end_title)) },
                text = { Text(stringResource(R.string.desk_end_detail, session.machine)) },
                confirmButton = {
                    TextButton(onClick = { store.leave() }) { Text(stringResource(R.string.desk_disconnect), color = ThemeTokens.danger) }
                },
                dismissButton = {
                    TextButton(onClick = { store.confirmingLeave = false }) { Text(stringResource(R.string.desk_cancel)) }
                },
            )
        }
    }
}

// ---------------------------------------------------------------- home

@Composable
private fun DesktopHome(store: DesktopStore) {
    @Suppress("UNUSED_VARIABLE") val tick = store.prefsTick
    val machines = store.machines
    val none = store.loaded && machines.none { DeskRules.connectable(store.state(it)) }
    HubScaffold(stringResource(R.string.desk_title)) { padding ->
        HubList(padding, onRefresh = { store.refresh() }) {
            store.last?.let { last ->
                group(key = "last", footer = { Text(stringResource(R.string.desk_last_note)) }) {
                    Cell(onClick = { store.connect(last) }) {
                        Icon(Icons.Filled.Refresh, contentDescription = null, tint = AiTheme.tokens.accent, modifier = Modifier.size(20.dp))
                        Text(stringResource(R.string.desk_last, last), color = AiTheme.tokens.text, fontWeight = FontWeight.SemiBold)
                    }
                }
            }
            group(key = "notice") { HubNotice(store) }
            if (none && store.error == null) {
                group(key = "empty") {
                    Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                        Text(stringResource(R.string.desk_empty1), fontWeight = FontWeight.SemiBold, color = AiTheme.tokens.text)
                        Text(stringResource(R.string.desk_empty2), style = MaterialTheme.typography.bodySmall, color = AiTheme.tokens.secondaryText)
                    }
                }
            }
            if (machines.isNotEmpty()) {
                groupItems(machines, key = { "m:${it.name}" }, headerContent = { Header(stringResource(R.string.desk_machines)) }) { m ->
                    MachineCard(store, m)
                }
            }
            if (store.loaded) {
                val recent = store.recent
                if (recent.isEmpty()) {
                    group(
                        key = "recent-none",
                        headerContent = { Header(stringResource(R.string.desk_recent)) },
                        footer = { Text(stringResource(R.string.desk_security_note)) },
                    ) {
                        Cell { Text(stringResource(R.string.desk_no_recent), color = AiTheme.tokens.secondaryText) }
                    }
                } else {
                    groupItems(
                        recent,
                        key = { "r:${it.machine}/${it.record.id}" },
                        headerContent = { Header(stringResource(R.string.desk_recent)) },
                        footer = { Text(stringResource(R.string.desk_security_note)) },
                    ) { row ->
                        val m = store.machine(row.machine)
                        val ok = m != null && DeskRules.connectable(store.state(m))
                        val r = row.record
                        Cell(onClick = { store.connect(row.machine) }, enabled = ok) {
                            Icon(osIcon(DeskRules.os(m?.let { store.statusOf(it) }?.platform)), contentDescription = null, tint = AiTheme.tokens.secondaryText, modifier = Modifier.size(20.dp))
                            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                Text(row.machine, color = AiTheme.tokens.text, fontWeight = FontWeight.Medium)
                                val end = r.endedAt
                                Text(
                                    HubFormat.relative(r.started) + " · " + (if (end != null) HubFormat.duration(end - r.startedAt) else stringResource(R.string.desk_ongoing)),
                                    style = MaterialTheme.typography.bodySmall,
                                    color = AiTheme.tokens.secondaryText,
                                )
                            }
                            if (r.endedAt != null) {
                                Text(
                                    whyText(DeskRules.reason(r.reason).why),
                                    style = MaterialTheme.typography.bodySmall,
                                    color = AiTheme.tokens.secondaryText,
                                    maxLines = 2,
                                    overflow = TextOverflow.Ellipsis,
                                    modifier = Modifier.width(120.dp),
                                )
                            }
                        }
                    }
                }
            }
        }
    }
}

/** A machine's card: where it is, whether it can be used and why not, its options, Connect. */
@Composable
private fun MachineCard(store: DesktopStore, m: DeskMachine) {
    val t = AiTheme.tokens
    val st = store.statusOf(m)
    val state = store.state(m)
    val can = DeskRules.connectable(state)
    // This machine, seen from a panel on it: connecting would show the screen inside itself.
    val here = m.peer == null && st?.here == true
    val prefs = store.prefs(m.name)
    val hostViewOnly = st?.viewOnly == true
    var options by remember { mutableStateOf(false) }
    var howTo by remember { mutableStateOf(false) }
    Column(
        Modifier.fillMaxWidth()
            .clickable(enabled = can && !here) { store.connect(m.name) }
            .padding(horizontal = 16.dp, vertical = 12.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
            Box(Modifier.size(40.dp).clip(RoundedCornerShape(10.dp)).background(t.hairline), contentAlignment = Alignment.Center) {
                Icon(osIcon(DeskRules.os(st?.platform)), contentDescription = null, tint = t.text, modifier = Modifier.size(24.dp))
            }
            Column(Modifier.weight(1f)) {
                Text(m.name, color = t.text, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
                DeskRules.where(m)?.let { Text(whereText(it), style = MaterialTheme.typography.bodySmall, color = t.secondaryText) }
            }
            if (can) {
                Box {
                    IconButton(onClick = { options = true }) {
                        Icon(Icons.Filled.MoreVert, contentDescription = stringResource(R.string.desk_options, m.name), tint = t.secondaryText)
                    }
                    DropdownMenu(expanded = options, onDismissRequest = { options = false }) {
                        val qualities = DeskRules.qualities(st)
                        if (qualities.isNotEmpty()) {
                            MenuLabel(stringResource(R.string.desk_quality))
                            for (q in qualities) {
                                CheckItem(qualityName(q), qualityHint(q), prefs.quality == q) { store.setPrefs(m.name, prefs.copy(quality = q)) }
                            }
                            HorizontalDivider()
                        }
                        MenuLabel(stringResource(R.string.desk_pointer))
                        CheckItem(stringResource(R.string.desk_pointer_touch), stringResource(R.string.desk_pointer_touch_hint), prefs.pointer == DeskPointer.touch) {
                            store.setPrefs(m.name, prefs.copy(pointer = DeskPointer.touch))
                        }
                        CheckItem(stringResource(R.string.desk_pointer_trackpad), stringResource(R.string.desk_pointer_trackpad_hint), prefs.pointer == DeskPointer.trackpad) {
                            store.setPrefs(m.name, prefs.copy(pointer = DeskPointer.trackpad))
                        }
                        HorizontalDivider()
                        CheckItem(
                            stringResource(R.string.desk_view_only),
                            stringResource(if (hostViewOnly) R.string.desk_view_only_host else R.string.desk_view_only_hint),
                            prefs.viewOnly || hostViewOnly,
                            enabled = !hostViewOnly,
                        ) { store.setPrefs(m.name, prefs.copy(viewOnly = !prefs.viewOnly)) }
                    }
                }
            }
        }
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            Dot(toneColor(DeskRules.tone(state)), size = 8.dp)
            Text(stateText(state), style = MaterialTheme.typography.bodyMedium, color = t.text)
            if (can && (prefs.viewOnly || hostViewOnly)) {
                Text(
                    stringResource(R.string.desk_view_only),
                    style = MaterialTheme.typography.labelSmall,
                    color = t.secondaryText,
                    modifier = Modifier.clip(RoundedCornerShape(50)).background(t.hairline).padding(horizontal = 6.dp, vertical = 2.dp),
                )
            }
        }
        val note = MaterialTheme.typography.bodySmall
        if (here && can) Text(stringResource(R.string.desk_here) + " " + stringResource(R.string.desk_here_hint), style = note, color = t.secondaryText)
        if (state == DeskState.lockedManual) Text(stringResource(R.string.desk_locked_hint), style = note, color = t.secondaryText)
        if (state == DeskState.unsupported) Text(stringResource(R.string.desk_unsupported_text), style = note, color = t.secondaryText)
        if (state == DeskState.off) {
            Text(
                stringResource(R.string.desk_how_to),
                style = note,
                fontWeight = FontWeight.SemiBold,
                color = t.accent,
                modifier = Modifier.clickable { howTo = !howTo }.padding(vertical = 4.dp),
            )
            if (howTo) {
                Text(stringResource(R.string.desk_how_to_text, m.name), style = note, color = t.secondaryText)
                CopyLine(DeskRules.ENABLE_LINE)
                if (st?.platform == "linux") {
                    Text(stringResource(R.string.desk_how_to_unlock), style = note, color = t.secondaryText)
                    CopyLine(DeskRules.UNLOCK_LINE)
                }
                if (st?.platform == "darwin") {
                    Text(stringResource(R.string.desk_how_to_mac_grant, DeskRules.macProgram(st)), style = note, color = t.secondaryText)
                    Text(stringResource(R.string.desk_how_to_mac_swift), style = note, color = t.secondaryText)
                }
                if (!st?.missing.isNullOrEmpty()) {
                    Text(stringResource(R.string.desk_missing_title), style = note, color = t.secondaryText)
                    for (x in st!!.missing) Text("• $x", style = note, color = t.secondaryText)
                }
            }
        }
        if (can) {
            if (here) {
                OutlinedButton(onClick = { store.connect(m.name) }) { Text(stringResource(R.string.desk_connect_anyway)) }
            } else {
                Button(onClick = { store.connect(m.name) }, colors = ButtonDefaults.buttonColors(containerColor = t.accent)) {
                    Text(stringResource(R.string.desk_connect))
                }
            }
        }
    }
}

/** A line to put in a workspace's .env, with a copy button. */
@Composable
private fun CopyLine(line: String) {
    val t = AiTheme.tokens
    val clipboard = LocalClipboardManager.current
    var copied by remember { mutableStateOf(false) }
    LaunchedEffect(copied) {
        if (copied) {
            delay(1500)
            copied = false
        }
    }
    Row(
        Modifier.fillMaxWidth().clip(RoundedCornerShape(8.dp)).background(t.codeBackground).padding(start = 10.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(line, fontFamily = FontFamily.Monospace, style = MaterialTheme.typography.bodySmall, color = t.text, modifier = Modifier.weight(1f))
        IconButton(onClick = {
            clipboard.setText(AnnotatedString(line))
            copied = true
        }) {
            Icon(
                if (copied) Icons.Filled.Check else Icons.Outlined.ContentCopy,
                contentDescription = stringResource(if (copied) R.string.desk_copied else R.string.desk_copy),
                tint = t.secondaryText,
                modifier = Modifier.size(18.dp),
            )
        }
    }
}

@Composable
internal fun MenuLabel(text: String) {
    Text(
        text,
        style = MaterialTheme.typography.labelMedium,
        color = AiTheme.tokens.secondaryText,
        modifier = Modifier.padding(start = 16.dp, end = 16.dp, top = 8.dp, bottom = 4.dp),
    )
}

/** A menu row with a tick when chosen and a hint under its name. */
@Composable
internal fun CheckItem(label: String, hint: String?, checked: Boolean, enabled: Boolean = true, onClick: () -> Unit) {
    DropdownMenuItem(
        text = {
            Column {
                Text(label)
                if (hint != null) Text(hint, style = MaterialTheme.typography.bodySmall, color = AiTheme.tokens.secondaryText)
            }
        },
        onClick = onClick,
        enabled = enabled,
        leadingIcon = {
            if (checked) Icon(Icons.Filled.Check, contentDescription = null) else Spacer(Modifier.size(24.dp))
        },
    )
}

// ---------------------------------------------------------------- words

internal fun osIcon(os: DeskOs): ImageVector = when (os) {
    DeskOs.mac -> Icons.Outlined.LaptopMac
    DeskOs.linux -> Icons.Outlined.Computer
    DeskOs.windows -> Icons.Outlined.DesktopWindows
    DeskOs.unknown -> Icons.Outlined.DevicesOther
}

internal fun toneColor(tone: DeskTone): Color = when (tone) {
    DeskTone.ok -> ThemeTokens.success
    DeskTone.warn -> ThemeTokens.warning
    DeskTone.bad -> ThemeTokens.danger
    DeskTone.idle -> Color(0xFF9CA3AF)
}

@Composable
internal fun stateText(s: DeskState): String = stringResource(
    when (s) {
        DeskState.ready -> R.string.desk_state_ready
        DeskState.lockedAuto -> R.string.desk_state_locked_auto
        DeskState.lockedManual -> R.string.desk_state_locked_manual
        DeskState.checking -> R.string.desk_state_checking
        DeskState.off -> R.string.desk_state_off
        DeskState.unsupported -> R.string.desk_state_unsupported
        DeskState.down -> R.string.desk_state_down
    },
)

@Composable
internal fun whereText(w: DeskWhere): String = stringResource(
    when (w) {
        DeskWhere.local -> R.string.desk_where_local
        DeskWhere.direct -> R.string.desk_where_direct
        DeskWhere.relay -> R.string.desk_where_relay
        DeskWhere.hub -> R.string.desk_where_hub
    },
)

@Composable
internal fun whyText(w: DeskWhy): String = stringResource(
    when (w) {
        DeskWhy.idle -> R.string.desk_why_idle
        DeskWhy.killed -> R.string.desk_why_killed
        DeskWhy.shutdown -> R.string.desk_why_shutdown
        DeskWhy.closed -> R.string.desk_why_closed
        DeskWhy.lost -> R.string.desk_why_lost
        DeskWhy.dropped -> R.string.desk_why_dropped
        DeskWhy.locked -> R.string.desk_why_locked
        DeskWhy.unlockFailed -> R.string.desk_why_unlock_failed
        DeskWhy.lockedByViewer -> R.string.desk_why_locked_by_viewer
        DeskWhy.passWrong -> R.string.desk_why_pass_wrong
        DeskWhy.tooLarge -> R.string.desk_why_too_large
        DeskWhy.declined -> R.string.desk_why_declined
        DeskWhy.noAnswer -> R.string.desk_why_no_answer
        DeskWhy.portal -> R.string.desk_why_portal
        DeskWhy.helper -> R.string.desk_why_helper
        DeskWhy.off -> R.string.desk_why_off
        DeskWhy.unknown -> R.string.desk_why_unknown
    },
)

@Composable
internal fun sourceWhyText(w: DeskRules.SourceWhy): String = when (w.why) {
    DeskSourceWhy.windowClosed -> stringResource(R.string.desk_src_window_closed)
    DeskSourceWhy.windowGone -> stringResource(R.string.desk_src_window_gone)
    DeskSourceWhy.displayGone -> stringResource(R.string.desk_src_display_gone)
    DeskSourceWhy.fellBack -> stringResource(R.string.desk_src_fell_back, w.detail ?: "")
}

@Composable
internal fun qualityName(q: String): String = stringResource(
    when (q) {
        "full" -> R.string.desk_q_full
        "sharp" -> R.string.desk_q_sharp
        "balanced" -> R.string.desk_q_balanced
        "smooth" -> R.string.desk_q_smooth
        else -> R.string.desk_q_auto
    },
)

@Composable
internal fun qualityHint(q: String): String = stringResource(
    when (q) {
        "full" -> R.string.desk_qh_full
        "sharp" -> R.string.desk_qh_sharp
        "balanced" -> R.string.desk_qh_balanced
        "smooth" -> R.string.desk_qh_smooth
        else -> R.string.desk_qh_auto
    },
)
