package dev.aispace.android.ui.hub

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Memory
import androidx.compose.material.icons.outlined.MonitorHeart
import androidx.compose.material.icons.outlined.Shield
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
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
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.aispace.android.R
import dev.aispace.android.core.ChatJob
import dev.aispace.android.core.ChatTurns
import dev.aispace.android.core.Lang
import dev.aispace.android.core.ModelChoices
import dev.aispace.android.core.Permission
import dev.aispace.android.live.ChatStore
import dev.aispace.android.ui.orders.MenuItem
import dev.aispace.android.ui.orders.PillMenu
import dev.aispace.android.ui.theme.AiTheme
import dev.aispace.android.ui.theme.ThemeTokens
import kotlinx.coroutines.launch
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter

/*
 * The chat head's model and permission menus and its background-jobs badge (src/web/Chat.tsx
 * `.chat-opts`, ChatToolRow.tsx `JobsBadge`), drawn with the Orders composer's pills.
 */

/** A runtime tier in words. */
@Composable
internal fun tierText(tier: String?): String = when (tier) {
    "basic" -> stringResource(R.string.model_tier_basic)
    "junior" -> stringResource(R.string.model_tier_junior)
    "intermediate" -> stringResource(R.string.model_tier_intermediate)
    "advanced" -> stringResource(R.string.model_tier_advanced)
    else -> tier ?: ""
}

@Composable
private fun permText(mode: String): String = stringResource(
    when (mode) {
        "acceptEdits" -> R.string.chat_perm_edit
        "bypassPermissions" -> R.string.chat_perm_all
        else -> R.string.chat_perm_read
    },
)

/**
 * The model menu: an agent with runtime options picks a runtime and tier (greyed when not signed in
 * or offline, a saved pick no longer offered kept and marked; off while a turn runs); any other
 * agent the shared Claude model. Then the permission menu: a team member's is the team's setting.
 */
@Composable
internal fun ChatOptions(store: ChatStore, running: Boolean) {
    val scope = rememberCoroutineScope()
    val t = AiTheme.tokens
    val facts = store.agent
    val options = facts?.modelOptions
    Row(
        Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).padding(start = 16.dp, end = 16.dp, bottom = 8.dp),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        val modelIcon: @Composable () -> Unit = { Icon(Icons.Outlined.Memory, contentDescription = null, tint = t.secondaryText, modifier = Modifier.size(13.dp)) }
        if (options != null) {
            val selected = store.baseModel
            val current = options.firstOrNull { it.value == selected }
            val runtimes = options.mapNotNull { it.runtime }.distinct()
            val defaultLabel = stringResource(R.string.chat_model_default) + (facts.runtime?.let { " · $it" } ?: "")
            val items = buildList {
                add(MenuItem("", defaultLabel, selected = selected.isEmpty()))
                ModelChoices.savedMissing(selected, options.map { it.value })?.let {
                    add(MenuItem("missing", it, stringResource(R.string.models_saved_missing), selected = true, enabled = false))
                }
                for (o in options) {
                    val label = listOfNotNull(tierText(o.tier).ifEmpty { null }, o.model).joinToString(" · ").ifEmpty { o.value }
                    val why = when (ModelChoices.reason(o.unavailable)) {
                        ModelChoices.Reason.Offline -> stringResource(R.string.models_offline)
                        ModelChoices.Reason.SignedOut -> stringResource(R.string.models_signed_out)
                        null -> null
                    }
                    add(MenuItem(o.value, label, why, selected = o.value == selected, enabled = why == null, group = if (runtimes.size > 1 || o.runtime != null) o.runtime else null))
                }
            }
            val shown = when {
                selected.isEmpty() -> defaultLabel
                current != null -> listOfNotNull(current.runtime, tierText(current.tier).ifEmpty { null }).joinToString(" · ")
                else -> selected
            }
            PillMenu(
                shown, items, { k -> if (k != selected && k != "missing") store.pickBaseModel(k) },
                leading = modelIcon, foot = listOf(stringResource(R.string.chat_runtime_model_title)), enabled = !running,
            )
        } else {
            val labels = mapOf(
                "" to stringResource(R.string.chat_model_default),
                "haiku" to stringResource(R.string.chat_model_haiku),
                "sonnet" to stringResource(R.string.chat_model_sonnet),
                "opus" to stringResource(R.string.chat_model_opus),
                "fable" to stringResource(R.string.chat_model_fable),
            )
            val selected = store.appModel
            PillMenu(
                labels[selected] ?: selected,
                ChatTurns.CLAUDE_MODELS.map { MenuItem(it, labels.getValue(it), selected = it == selected) },
                { k -> if (k != selected) store.pickModel(k) },
                leading = modelIcon, foot = listOf(stringResource(R.string.chat_model_title)),
            )
        }
        val member = store.member
        val mode = store.turnPermission
        val all = mode == "bypassPermissions"
        PillMenu(
            permText(mode),
            ChatTurns.PERMISSIONS.map { MenuItem(it, permText(it), selected = it == mode) },
            { k -> if (k != mode) scope.launch { store.pickPermission(k) } },
            leading = { Icon(Icons.Outlined.Shield, contentDescription = stringResource(R.string.chat_perm_title), tint = if (all) ThemeTokens.danger else t.secondaryText, modifier = Modifier.size(13.dp)) },
            foot = listOf(stringResource(if (member != null) R.string.chat_perm_team else R.string.chat_perm_title)),
            accent = if (all) ThemeTokens.danger else null,
        )
    }
    val member = store.member
    if (member?.permission == Permission.Full) {
        val name = (if (Lang.current == "zh") member.zhTitle else null) ?: member.title
        Text(
            stringResource(R.string.orders_team_fullWarning, name), fontSize = 12.sp, color = ThemeTokens.danger,
            modifier = Modifier.padding(horizontal = 16.dp).padding(bottom = 8.dp),
        )
    }
    if (member != null) store.permError?.let {
        Text(it, fontSize = 12.sp, color = ThemeTokens.danger, modifier = Modifier.padding(horizontal = 16.dp).padding(bottom = 8.dp))
    }
}

@Composable
private fun jobKind(kind: String): String = stringResource(
    when (kind) {
        "bash" -> R.string.chat_jobs_kind_bash
        "monitor" -> R.string.chat_jobs_kind_monitor
        "agent" -> R.string.chat_jobs_kind_agent
        else -> R.string.chat_jobs_kind_other
    },
)

@Composable
private fun jobStatus(status: String): String = stringResource(
    when (status) {
        "running" -> R.string.chat_jobs_status_running
        "completed" -> R.string.chat_jobs_status_completed
        "failed" -> R.string.chat_jobs_status_failed
        else -> R.string.chat_jobs_status_stopped
    },
)

/** The conversation's background jobs: a badge with how many run, opening the list newest first. */
@Composable
internal fun JobsBadge(jobs: List<ChatJob>) {
    if (jobs.isEmpty()) return
    val t = AiTheme.tokens
    var open by remember { mutableStateOf(false) }
    val running = jobs.count { it.running }
    val shape = RoundedCornerShape(50)
    val tone = if (running > 0) ThemeTokens.link else t.secondaryText
    val time = remember { DateTimeFormatter.ofPattern("HH:mm").withZone(ZoneId.systemDefault()) }
    Box {
        Row(
            Modifier.clip(shape).border(1.dp, tone.copy(alpha = 0.4f), shape).background(tone.copy(alpha = 0.08f))
                .clickable(role = Role.Button) { open = !open }.padding(horizontal = 8.dp, vertical = 4.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            Icon(Icons.Outlined.MonitorHeart, contentDescription = null, tint = tone, modifier = Modifier.size(13.dp))
            Text(
                if (running > 0) stringResource(R.string.chat_jobs_count, running) else stringResource(R.string.chat_jobs),
                fontSize = 11.sp, color = tone, maxLines = 1,
            )
        }
        DropdownMenu(expanded = open, onDismissRequest = { open = false }) {
            Text(stringResource(R.string.chat_jobs), fontSize = 11.sp, color = t.secondaryText, modifier = Modifier.padding(horizontal = 14.dp, vertical = 4.dp))
            for (j in jobs.reversed()) {
                Column(Modifier.widthIn(max = 300.dp).padding(horizontal = 14.dp, vertical = 6.dp)) {
                    Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
                        Text(jobKind(j.kind), fontSize = 11.sp, fontWeight = FontWeight.SemiBold, color = t.secondaryText)
                        Text(j.description.ifEmpty { j.id }, fontSize = 13.sp, color = t.text, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f, fill = false))
                    }
                    val color = when (j.status) {
                        "running" -> ThemeTokens.link
                        "failed" -> ThemeTokens.danger
                        "completed" -> ThemeTokens.success
                        else -> t.secondaryText
                    }
                    Text("${jobStatus(j.status)} · ${time.format(Instant.ofEpochMilli(j.endedAt ?: j.startedAt))}", fontSize = 11.sp, color = color)
                    j.summary?.takeIf { it.isNotEmpty() }?.let { Text(it, fontSize = 11.sp, color = t.secondaryText, maxLines = 2, overflow = TextOverflow.Ellipsis) }
                }
            }
        }
    }
}
