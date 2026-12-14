package dev.aispace.android.ui.settings

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.PlayArrow
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material.icons.filled.Stop
import androidx.compose.material.icons.outlined.CropSquare
import androidx.compose.material.icons.outlined.Warning
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import dev.aispace.android.R
import dev.aispace.android.core.Nums
import dev.aispace.android.core.CellState
import dev.aispace.android.core.CellWord
import dev.aispace.android.core.HubFormat
import dev.aispace.android.core.Lang
import dev.aispace.android.core.MeshInfo
import dev.aispace.android.core.MeshNode
import dev.aispace.android.core.PeerReach
import dev.aispace.android.core.PeerStatus
import dev.aispace.android.core.RuntimeStatus
import dev.aispace.android.core.ServiceAction
import dev.aispace.android.core.ServiceControl
import dev.aispace.android.core.SpaceService
import dev.aispace.android.core.SpaceSettings
import dev.aispace.android.core.SpeechStatus
import dev.aispace.android.core.StatusReport
import dev.aispace.android.core.StatusTone
import dev.aispace.android.core.StatusWords
import dev.aispace.android.core.Times
import dev.aispace.android.live.IconStore
import dev.aispace.android.live.StatusStore
import dev.aispace.android.ui.common.EntryIcon
import dev.aispace.android.ui.home.HomeType
import dev.aispace.android.ui.theme.AiTheme
import dev.aispace.android.ui.theme.ThemeTokens
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.launch
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.format.FormatStyle
import java.util.Locale

/*
 * Settings › Status in the panel's order (src/web/SettingsStatus.tsx), one phone column: the uptime
 * and the summary under the Space's own rows, then peers, mesh, runtimes, speech, services (with
 * start / stop / restart behind a confirmation) and backups, each a card of its own.
 */

/** The uptime line and the summary with its health, for the Status card under the Space's own row. */
internal fun statusHeadRows(report: StatusReport?, space: SpaceSettings?, peers: List<PeerStatus>): List<SettingsRow> {
    val rows = ArrayList<SettingsRow>()
    report?.uptime?.let { u ->
        rows += SettingsRow("uptime", content = {
            val lang = Lang.current
            val since = remember(u.firstStartedAt) {
                Times.parse(u.firstStartedAt)?.let {
                    DateTimeFormatter.ofLocalizedDate(FormatStyle.MEDIUM).withLocale(Locale.getDefault()).withZone(ZoneId.systemDefault()).format(it)
                } ?: u.firstStartedAt
            }
            Text(
                stringResource(R.string.status_uptime, StatusWords.duration(u.currentMs, lang), StatusWords.duration(u.totalMs, lang), since),
                style = HomeType.footnote, color = AiTheme.tokens.secondaryText, modifier = Modifier.weight(1f),
            )
        })
    }
    if (space != null) {
        rows += SettingsRow("summary", content = {
            val parts = ArrayList<String>()
            parts += pluralStringResource(R.plurals.status_count_services, space.services.size, space.services.size)
            if (space.backups.isNotEmpty()) parts += pluralStringResource(R.plurals.status_count_backups, space.backups.size, space.backups.size)
            if (peers.isNotEmpty()) parts += pluralStringResource(R.plurals.status_count_peers, peers.size, peers.size)
            report?.mesh?.let { parts += pluralStringResource(R.plurals.status_count_mesh, it.all.size, it.all.size) }
            report?.runtimes?.cells?.size?.takeIf { it > 0 }?.let { parts += pluralStringResource(R.plurals.status_count_runtimes, it, it) }
            report?.speech?.providers?.size?.takeIf { it > 0 }?.let { parts += pluralStringResource(R.plurals.status_count_speech, it, it) }
            val problems = StatusReport.problems(space, peers.count { it.isOffline }, report)
            Text(parts.joinToString(" · "), style = HomeType.footnote, color = AiTheme.tokens.text, modifier = Modifier.weight(1f))
            Dot(if (problems > 0) StatusTone.down else StatusTone.ok)
            Text(
                if (problems > 0) pluralStringResource(R.plurals.status_issues, problems, problems) else stringResource(R.string.status_all_ok),
                style = HomeType.subheadline, color = AiTheme.tokens.secondaryText, maxLines = 1,
            )
        })
    }
    return rows
}

@Composable
internal fun toneColor(tone: StatusTone): Color = when (tone) {
    StatusTone.ok -> ThemeTokens.success
    StatusTone.down -> ThemeTokens.danger
    StatusTone.paused -> ThemeTokens.warning
    StatusTone.idle -> AiTheme.tokens.secondaryText
}

@Composable
private fun Dot(tone: StatusTone) {
    Box(Modifier.size(9.dp).background(toneColor(tone), CircleShape))
}

// Peers

/** The peers the Space merges, each with how it is reached when the Space says. */
internal fun LazyListScope.peerRows(peers: List<PeerStatus>, space: SpaceSettings?, report: StatusReport?) {
    card(
        "peers",
        spaced = true,
        subhead = { stringResource(R.string.settings_peers) },
        rows = peers.map { peer ->
            SettingsRow("peer-${peer.name}", content = {
                val parts = ArrayList<String>()
                if (space?.legacyPeers?.contains(peer.name) == true) parts += stringResource(R.string.status_peer_legacy)
                report?.reach(peer.name)?.let { parts += reachText(it) }
                peerDetail(peer).takeIf { it.isNotEmpty() }?.let { parts += it }
                StateRow(
                    dot = if (peer.isOffline) AiTheme.tokens.secondaryText else ThemeTokens.success,
                    title = peer.name,
                    detail = parts.joinToString(" · "),
                    value = stringResource(if (peer.isOffline) R.string.settings_offline else R.string.settings_online),
                )
            })
        },
    )
}

@Composable
private fun reachText(reach: PeerReach): String = when (reach) {
    PeerReach.MeshDirect -> stringResource(R.string.status_via_mesh_direct)
    PeerReach.MeshRelay -> stringResource(R.string.status_via_mesh_relay)
    PeerReach.Mesh -> stringResource(R.string.status_via_mesh)
    is PeerReach.Fallback -> stringResource(R.string.status_via_fallback, reach.host)
}

@Composable
private fun peerDetail(peer: PeerStatus): String {
    val res = LocalContext.current.resources
    val parts = ArrayList<String>()
    peer.apps?.let { parts += res.getQuantityString(R.plurals.settings_count_apps, it, it) }
    peer.agents?.let { parts += res.getQuantityString(R.plurals.settings_count_agents, it, it) }
    peer.widgets?.let { parts += res.getQuantityString(R.plurals.settings_count_widgets, it, it) }
    if (peer.isOffline) peer.asOf?.let { Times.parse(it) }?.let { parts += Times.ago(it) }
    return parts.joinToString(" · ")
}

// Mesh

/** The private network's nodes, this machine first, while this machine's mesh client runs. */
internal fun LazyListScope.meshRows(mesh: MeshInfo) {
    val self = mesh.self
    card(
        "mesh",
        spaced = true,
        subhead = { stringResource(R.string.status_mesh) },
        rows = mesh.all.map { node ->
            val isSelf = node === self
            SettingsRow("mesh-${node.id}", content = {
                val detail = listOfNotNull(
                    if (isSelf) stringResource(R.string.status_mesh_self) else node.address.ifEmpty { null },
                    node.os,
                    node.tags.takeIf { it.isNotEmpty() }?.joinToString(", "),
                ).joinToString(" · ")
                StateRow(dot = toneColor(node.tone(isSelf)), title = node.name, detail = detail, value = meshWord(node.state(isSelf)))
            })
        },
    )
}

@Composable
private fun meshWord(state: MeshNode.State): String = stringResource(
    when (state) {
        MeshNode.State.online -> R.string.status_up
        MeshNode.State.direct -> R.string.status_mesh_direct
        MeshNode.State.relay -> R.string.status_mesh_relay
        MeshNode.State.idle -> R.string.status_mesh_idle
        MeshNode.State.offline -> R.string.status_mesh_offline
    },
)

// Runtimes and speech

@Composable
private fun cellWord(state: CellState): String {
    state.restKind?.let { return failureWord(it) }
    return stringResource(
        when (state.word) {
            CellWord.ready -> R.string.status_ready
            CellWord.unreachable -> R.string.status_unreachable
            CellWord.notInstalled -> R.string.status_not_installed
            CellWord.notSignedIn -> R.string.status_not_signed_in
            CellWord.limited -> R.string.status_limited
            CellWord.probeTimedOut -> R.string.status_probe_timed_out
            CellWord.unchecked -> R.string.status_unchecked
            CellWord.off -> R.string.status_speech_off
            CellWord.notFound -> R.string.status_speech_not_found
        },
    )
}

@Composable
private fun failureWord(kind: String): String = stringResource(
    when (kind) {
        "credit" -> R.string.status_failure_credit
        "quota" -> R.string.status_failure_quota
        "rate" -> R.string.status_failure_rate
        "auth" -> R.string.status_failure_auth
        "transport" -> R.string.status_failure_transport
        else -> R.string.status_failure_other
    },
)

@Composable
private fun lastOk(at: String?): String? = at?.let { Times.parse(it) }?.let { stringResource(R.string.status_last_ok, Times.ago(it)) }

@Composable
private fun Notes(lines: List<String>) {
    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) { lines.forEach { Footer(it) } }
}

/** Every machine's runtimes, then the fallback chains and what is offered to other Spaces. */
internal fun LazyListScope.runtimeRows(r: RuntimeStatus) {
    if (r.cells.isEmpty()) return
    val notes: (@Composable () -> Unit)? = if (r.fallback.isEmpty() && r.servesPeers.isEmpty()) null else ({
        Notes(
            listOfNotNull(
                r.fallback.takeIf { it.isNotEmpty() }?.let { stringResource(R.string.status_fallback, StatusWords.fallbacks(it)) },
                r.servesPeers.takeIf { it.isNotEmpty() }?.let { stringResource(R.string.status_serves, it.joinToString(", ")) },
            ),
        )
    })
    card(
        "runtimes",
        spaced = true,
        subhead = { stringResource(R.string.status_runtimes) },
        footer = notes,
        rows = r.cells.distinctBy { it.id }.map { c ->
            SettingsRow("runtime-${c.id}", content = {
                val state = c.state
                val detail = listOfNotNull(
                    c.machine.ifEmpty { stringResource(R.string.status_this_machine) },
                    lastOk(c.lastOkAt),
                    c.lastErrorKind?.takeIf { state.tone != StatusTone.ok }?.let { stringResource(R.string.status_last_error_kind, failureWord(it)) },
                    if (c.used) null else stringResource(R.string.status_unused),
                ).joinToString(" · ")
                StateRow(dot = toneColor(state.tone), title = c.runtime, detail = detail, value = cellWord(state))
            })
        },
    )
}

/** The speech providers, then the defaults, the fallbacks, the last 24 hours and the warnings. */
internal fun LazyListScope.speechRows(s: SpeechStatus) {
    if (!s.shown) return
    val rows = ArrayList<SettingsRow>()
    s.configError?.let { err ->
        rows += SettingsRow("speech-config", content = {
            Icon(Icons.Outlined.Warning, contentDescription = null, tint = ThemeTokens.danger, modifier = Modifier.size(18.dp))
            Text(stringResource(R.string.status_speech_config_error, err), style = HomeType.footnote, color = AiTheme.tokens.text, modifier = Modifier.weight(1f))
        })
    }
    rows += s.providers.distinctBy { it.id }.map { c ->
        SettingsRow("speech-${c.id}", content = {
            val state = c.state
            val detail = listOfNotNull(
                c.where.ifEmpty { stringResource(R.string.status_this_machine) },
                "${c.kind} · ${stringResource(if (c.selfHosted) R.string.status_speech_self_hosted else R.string.status_speech_api)}",
                if (c.roles.isEmpty()) stringResource(R.string.status_unused) else stringResource(R.string.status_speech_roles, c.roles.joinToString(", ")),
                c.off,
                lastOk(c.lastOkAt),
            ).joinToString(" · ")
            StateRow(dot = toneColor(state.tone), title = c.provider, detail = detail, value = cellWord(state))
        })
    }
    card(
        "speech",
        spaced = true,
        subhead = { stringResource(R.string.status_speech) },
        footer = {
            val u = s.usage
            val cost = when {
                u.unpriced == 0L -> HubFormat.cost(u.costUsd)
                u.costUsd != 0.0 -> "${HubFormat.cost(u.costUsd)} ${stringResource(R.string.status_plus_unpriced, Nums.int(u.unpriced.toDouble(), 0))}"
                else -> stringResource(R.string.status_unpriced)
            }
            Notes(
                listOfNotNull(
                    s.defaults.takeIf { s.providers.isNotEmpty() }?.let { stringResource(R.string.status_speech_defaults, StatusWords.pairs(it)) },
                    s.fallback.takeIf { it.isNotEmpty() }?.let { stringResource(R.string.status_fallback, StatusWords.fallbacks(it)) },
                    if (u.calls > 0) {
                        stringResource(
                            R.string.status_speech_usage,
                            HubFormat.count(u.calls.toDouble()),
                            String.format(Locale.ROOT, "%.1f", u.audioSeconds / 60),
                            HubFormat.count(u.chars.toDouble()),
                            cost,
                        )
                    } else {
                        null
                    },
                ) + s.warnings,
            )
        },
        rows = rows,
    )
}

// Services

/** Every service, with start / stop / restart on a unit the Space itself runs. */
internal fun LazyListScope.serviceRows(services: List<SpaceService>, icons: IconStore, store: StatusStore) {
    val rows = services.distinctBy { it.id }.map { service ->
        SettingsRow("service-${service.id}", content = { ServiceRow(service, icons, store) })
    }
    val error = store.controlError
    card(
        "services",
        spaced = true,
        subhead = { stringResource(R.string.settings_services) },
        rows = if (error == null) {
            rows
        } else {
            rows + SettingsRow("service-error", content = {
                Icon(Icons.Outlined.Warning, contentDescription = null, tint = ThemeTokens.danger, modifier = Modifier.size(18.dp))
                Text(error, style = HomeType.footnote, color = AiTheme.tokens.text, modifier = Modifier.weight(1f))
            })
        },
    )
}

@Composable
private fun RowScope.ServiceRow(service: SpaceService, icons: IconStore, store: StatusStore) {
    val t = AiTheme.tokens
    EntryIcon(service.icon, Icons.Outlined.CropSquare, icons, size = 30.dp)
    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(1.dp)) {
        Text(service.displayTitle(), style = HomeType.body, color = t.text, maxLines = 1, overflow = TextOverflow.Ellipsis)
        val where = listOfNotNull(
            listOfNotNull(service.peer, service.port?.let { ":$it" }).joinToString(" ").ifEmpty { null },
            when (service.supervisor) {
                "space" -> stringResource(R.string.status_service_by_space)
                "operator" -> stringResource(R.string.status_service_by_operator)
                else -> null
            },
            service.supervisionError,
        ).joinToString(" · ")
        if (where.isNotEmpty()) Text(where, style = HomeType.caption, color = t.secondaryText, maxLines = 2, overflow = TextOverflow.Ellipsis)
    }
    val actions = ServiceControl.actions(service)
    if (actions.isNotEmpty()) {
        if (store.busyApp == service.app) {
            CircularProgressIndicator(Modifier.size(18.dp), strokeWidth = 2.dp)
        } else {
            Row {
                actions.forEach { a ->
                    IconButton(onClick = { store.confirming = service to a }, enabled = store.busyApp == null, modifier = Modifier.size(34.dp)) {
                        Icon(actionIcon(a), contentDescription = actionLabel(a), tint = t.accent, modifier = Modifier.size(20.dp))
                    }
                }
            }
        }
    }
    if (service.unitProblem) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            Dot(StatusTone.down)
            Text(stringResource(R.string.status_service_unit_problem), style = HomeType.subheadline, color = t.secondaryText, maxLines = 1)
        }
    } else {
        ServiceState(service.state)
    }
}

private fun actionIcon(a: ServiceAction) = when (a) {
    ServiceAction.start -> Icons.Filled.PlayArrow
    ServiceAction.stop -> Icons.Filled.Stop
    ServiceAction.restart -> Icons.Filled.Refresh
}

@Composable
private fun actionLabel(a: ServiceAction): String = stringResource(
    when (a) {
        ServiceAction.start -> R.string.status_service_start
        ServiceAction.stop -> R.string.status_service_stop
        ServiceAction.restart -> R.string.status_service_restart
    },
)

/**
 * The confirmation a service action waits for: the service, what will happen, and the action's word
 * on the button. The action runs in the page's [scope], which outlives the dialog; [after] reads the services again once the Space has answered, taken or refused.
 */
@Composable
internal fun ServiceConfirmation(store: StatusStore, scope: CoroutineScope, after: suspend () -> Unit) {
    val (service, action) = store.confirming ?: return
    AlertDialog(
        onDismissRequest = { store.confirming = null },
        title = { Text(service.displayTitle()) },
        text = { Text(actionLabel(action)) },
        confirmButton = {
            TextButton(onClick = {
                store.confirming = null
                scope.launch {
                    store.control(service.app, action)
                    after()
                }
            }) {
                Text(
                    stringResource(
                        when (action) {
                            ServiceAction.start -> R.string.status_service_start
                            ServiceAction.stop -> R.string.status_service_stop_short
                            ServiceAction.restart -> R.string.status_service_restart
                        },
                    ),
                    color = if (action == ServiceAction.start) AiTheme.tokens.accent else ThemeTokens.danger,
                )
            }
        },
        dismissButton = {
            TextButton(onClick = { store.confirming = null }) { Text(stringResource(R.string.settings_cancel)) }
        },
    )
}
