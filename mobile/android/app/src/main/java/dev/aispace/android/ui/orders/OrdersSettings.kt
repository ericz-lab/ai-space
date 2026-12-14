package dev.aispace.android.ui.orders

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.aispace.android.R
import dev.aispace.android.core.Lang
import dev.aispace.android.core.Member
import dev.aispace.android.core.OrdersRules
import dev.aispace.android.core.Permission
import dev.aispace.android.core.TeamView
import dev.aispace.android.live.HubStore
import dev.aispace.android.ui.hub.Badge
import dev.aispace.android.ui.hub.FullMark
import dev.aispace.android.ui.hub.choiceLabel
import dev.aispace.android.ui.theme.AiTheme
import dev.aispace.android.ui.theme.ThemeTokens
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch
import org.json.JSONArray
import org.json.JSONObject

/**
 * The desk's two settings and the team (src/web/orders/Orders.tsx `OrdersSettings`, `TeamSection`). Both
 * are the owner's: when the Space refuses them the page shows what it has read-only, and the team
 * not at all when it could not be read.
 */
@Composable
internal fun OrdersSettingsScreen(desk: OrdersDesk) {
    val store = desk.store
    val t = AiTheme.tokens
    val scope = rememberCoroutineScope()
    var err by remember { mutableStateOf<String?>(null) }
    val settings = store.list?.settings
    val readOnly = store.settingsRefused
    fun save(topicDays: Int? = null, notify: String? = null) = scope.launch {
        try {
            store.saveSettings(topicDays, notify)
            err = null
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            err = HubStore.message(e)
        }
    }
    Column(Modifier.fillMaxSize()) {
        OrdersHead(onBack = { desk.back() }) { HeadTitle(stringResource(R.string.orders_settings)) }
        Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(horizontal = 16.dp, vertical = 8.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
            if (readOnly) Text(stringResource(R.string.orders_phone_refused), fontSize = 13.sp, color = ThemeTokens.warning)
            err?.takeIf { !readOnly }?.let { Text(stringResource(R.string.hub_not_saved, it), fontSize = 13.sp, color = ThemeTokens.danger) }
            if (settings != null) {
                Card {
                    Text(stringResource(R.string.orders_topicDays), fontSize = 13.sp, color = t.text)
                    PillMenu(
                        stringResource(R.string.orders_days, settings.topicDays.toString()),
                        listOf(1, 2, 3, 5, 7, 14, 30).map { MenuItem(it.toString(), stringResourceDays(it), selected = it == settings.topicDays) },
                        { save(topicDays = it.toInt()) }, enabled = !readOnly, fixed = readOnly,
                    )
                    Spacer(Modifier.size(4.dp))
                    Text(stringResource(R.string.orders_notify), fontSize = 13.sp, color = t.text)
                    val channels = listOf("default") + (store.list?.channels ?: emptyList()).filter { it != "default" } + "off"
                    val words: @Composable (String) -> String = { c ->
                        when (c) {
                            "default" -> stringResource(R.string.orders_notifyDefault)
                            "off" -> stringResource(R.string.orders_notifyOff)
                            else -> c
                        }
                    }
                    PillMenu(
                        words(settings.notify),
                        channels.map { MenuItem(it, words(it), selected = it == settings.notify) },
                        { save(notify = it) }, enabled = !readOnly, fixed = readOnly,
                    )
                }
            }
            if (store.teamRefused && store.team == null) {
                Text(stringResource(R.string.orders_team), style = MaterialTheme.typography.titleSmall, color = t.text)
                Text(stringResource(R.string.orders_phone_refused), fontSize = 13.sp, color = t.secondaryText)
            }
            store.team?.let { TeamSection(desk, it) }
        }
    }
}

@Composable
private fun stringResourceDays(n: Int) = stringResource(R.string.orders_days, n.toString())

/** The team: every member with its title, what it is given, its model, permission and whether the Director may use it; adding and removing. */
@Composable
private fun TeamSection(desk: OrdersDesk, team: TeamView) {
    val t = AiTheme.tokens
    val scope = rememberCoroutineScope()
    var err by remember { mutableStateOf<String?>(null) }
    val readOnly = desk.store.teamRefused
    fun put(body: JSONObject, then: () -> Unit = {}) = scope.launch {
        try {
            desk.store.saveTeam(body)
            desk.store.refreshLater()
            err = null
            then()
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            err = HubStore.message(e)
        }
    }
    Text(stringResource(R.string.orders_team), style = MaterialTheme.typography.titleSmall, color = t.text, modifier = Modifier.padding(top = 8.dp))
    Text(stringResource(R.string.orders_team_blurb), fontSize = 13.sp, color = t.secondaryText)
    if (readOnly) Text(stringResource(R.string.orders_phone_refused), fontSize = 13.sp, color = ThemeTokens.warning)
    err?.let { Text(it, fontSize = 13.sp, color = ThemeTokens.danger) }
    for (m in team.members) {
        MemberCard(
            m, team, readOnly,
            change = { patch -> put(JSONObject().put("members", JSONArray().put(patch.put("role", m.role)))) },
            remove = { put(JSONObject().put("remove", JSONArray().put(m.role))) },
        )
    }
    if (!readOnly) AddMember(team) { body, then -> put(body, then) }
    Text(stringResource(R.string.orders_team_rulesNote), fontSize = 12.sp, color = t.secondaryText)
    Text(stringResource(R.string.orders_modelNote), fontSize = 12.sp, color = t.secondaryText)
}

@Composable
private fun MemberCard(m: Member, team: TeamView, readOnly: Boolean, change: (JSONObject) -> Unit, remove: () -> Unit) {
    val t = AiTheme.tokens
    val lang = Lang.current
    val director = m.role == "director"
    val shownTitle = OrdersRules.nameIn(lang, m)
    var title by remember(m.updatedAt) { mutableStateOf(shownTitle) }
    var summary by remember(m.updatedAt) { mutableStateOf(m.summary) }
    var asking by remember { mutableStateOf(false) }
    val info = team.agents.firstOrNull { it.id == m.agent }
    val machine = OrdersRules.machineOf(m.agent)
    val options = if (machine.isNotEmpty()) info?.models ?: emptyList() else team.options
    Card {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Avatar(shownTitle, 26.dp)
            if (readOnly) Text(shownTitle, fontSize = 15.sp, fontWeight = FontWeight.SemiBold, color = t.text, modifier = Modifier.weight(1f))
            else FieldBox(title, { title = it }, stringResource(R.string.orders_team_title), Modifier.weight(1f))
            Badge(m.role)
            if (m.builtin) Badge(stringResource(R.string.orders_team_builtin))
            if (m.permission == Permission.Full) FullMark()
        }
        val agentLine = listOfNotNull(
            info?.title?.let { "$it · ${m.agent}" } ?: m.agent,
            if (machine.isNotEmpty()) stringResource(R.string.orders_team_onMachine, machine) else null,
            if (machine.isNotEmpty() && info?.offline == true) stringResource(R.string.orders_team_offline) else null,
            if (machine.isNotEmpty() && info == null) stringResource(R.string.orders_team_gone, machine) else null,
        )
        Text(agentLine.joinToString(" · "), fontSize = 11.sp, color = t.secondaryText)
        if (machine.isNotEmpty()) info?.unavailable?.let { Text(it, fontSize = 12.sp, color = ThemeTokens.warning) }
        if (readOnly) {
            if (m.summary.isNotEmpty()) Text(m.summary, fontSize = 13.sp, color = t.text)
        } else {
            FieldBox(summary, { summary = it }, stringResource(R.string.orders_team_summaryHint), Modifier.fillMaxWidth(), lines = 3)
            val titleChanged = title.trim().isNotEmpty() && title.trim() != shownTitle
            if (titleChanged || summary.trim() != m.summary.trim()) {
                TextAction(stringResource(R.string.orders_sched_save)) {
                    val patch = JSONObject()
                    if (titleChanged) {
                        // The title is edited in the page's language: Chinese goes to `i18n.zh`, else the plain title.
                        if (lang == "zh") patch.put("i18n", JSONObject().put("zh", JSONObject().put("title", title.trim()))) else patch.put("title", title.trim())
                    }
                    if (summary.trim() != m.summary.trim()) patch.put("summary", summary)
                    change(patch)
                }
            }
        }
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Text(stringResource(R.string.orders_team_model), fontSize = 12.sp, color = t.secondaryText)
            val current = m.model?.let { v -> options.firstOrNull { it.value == v } }
            PillMenu(
                current?.let { choiceLabel(it.label, it.unavailable) } ?: m.model ?: stringResource(R.string.orders_modelDefault),
                listOf(MenuItem("", stringResource(R.string.orders_modelDefault), selected = m.model == null)) +
                    options.map { MenuItem(it.value, it.model ?: it.value, choiceLabel(it.label, it.unavailable), selected = it.value == m.model, enabled = it.unavailable == null || it.value == m.model) },
                { v -> change(JSONObject().put("model", v.ifEmpty { JSONObject.NULL })) },
                enabled = !readOnly, fixed = readOnly,
            )
        }
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Text(stringResource(R.string.orders_team_permission), fontSize = 12.sp, color = t.secondaryText)
            PillMenu(
                permissionText(m.permission),
                team.permissions.map { MenuItem(it.wire, permissionText(it), if (it == Permission.Full) stringResource(R.string.orders_perm_fullHint) else null, selected = it == m.permission) },
                { v -> change(JSONObject().put("permission", v)) },
                enabled = !readOnly, fixed = readOnly, accent = if (m.permission == Permission.Full) ThemeTokens.danger else null,
            )
        }
        if (director) Text(stringResource(R.string.orders_team_directorAlways), fontSize = 12.sp, color = t.secondaryText)
        else Row(verticalAlignment = Alignment.CenterVertically) {
            Text(stringResource(R.string.orders_team_enabled), fontSize = 13.sp, color = t.text, modifier = Modifier.weight(1f))
            Switch(checked = m.enabled, enabled = !readOnly, onCheckedChange = { change(JSONObject().put("enabled", it)) })
        }
        if (m.permission == Permission.Full) Text(stringResource(R.string.orders_team_fullWarning, shownTitle), fontSize = 12.sp, color = ThemeTokens.danger)
        if (machine.isNotEmpty() && m.permission != Permission.Ask) Text(stringResource(R.string.orders_team_peerTrust, shownTitle, machine), fontSize = 12.sp, color = ThemeTokens.warning)
        if (!m.builtin && !readOnly) {
            Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                if (asking) {
                    TextAction(stringResource(R.string.orders_team_removeAsk), ThemeTokens.danger) {
                        asking = false
                        remove()
                    }
                    TextAction(stringResource(R.string.hub_cancel), t.secondaryText) { asking = false }
                } else {
                    TextAction(stringResource(R.string.orders_team_remove), ThemeTokens.danger) { asking = true }
                }
            }
        }
    }
}

/** A member added from this Space's agents (or a peer's that answers): its role, title and what it is given. */
@Composable
private fun AddMember(team: TeamView, put: (JSONObject, () -> Unit) -> Unit) {
    val t = AiTheme.tokens
    val taken = team.members.map { it.agent }.toSet()
    val choices = team.agents.filter { it.id !in taken }
    var agent by remember { mutableStateOf("") }
    var role by remember { mutableStateOf("") }
    var title by remember { mutableStateOf("") }
    var summary by remember { mutableStateOf("") }
    fun pick(id: String) {
        val a = choices.firstOrNull { it.id == id }
        agent = id
        role = if (id.isNotEmpty()) OrdersRules.roleOf(id) else ""
        title = a?.title ?: ""
        summary = a?.description ?: ""
    }
    if (choices.isEmpty()) return
    Card {
        Text(stringResource(R.string.orders_team_add), fontSize = 13.sp, fontWeight = FontWeight.SemiBold, color = t.text)
        val items = choices.map { a ->
            val hint = when {
                a.offline -> stringResource(R.string.orders_team_offline)
                a.unavailable != null -> stringResource(R.string.orders_team_unavailable)
                else -> a.id
            }
            MenuItem(a.id, a.title, hint, selected = a.id == agent, enabled = !a.offline && a.unavailable == null, group = a.peer?.let { stringResource(R.string.orders_team_machineGroup, it) })
        }
        PillMenu(choices.firstOrNull { it.id == agent }?.title ?: stringResource(R.string.orders_team_pickAgent), items.sortedBy { it.group ?: "" }, { pick(it) })
        if (agent.isNotEmpty()) {
            FieldBox(role, { role = it.lowercase() }, "designer", Modifier.fillMaxWidth())
            Text(stringResource(R.string.orders_team_roleHint), fontSize = 11.sp, color = t.secondaryText)
            FieldBox(title, { title = it }, stringResource(R.string.orders_team_title), Modifier.fillMaxWidth())
            FieldBox(summary, { summary = it }, stringResource(R.string.orders_team_summaryHint), Modifier.fillMaxWidth(), lines = 3)
            Row(horizontalArrangement = Arrangement.spacedBy(16.dp)) {
                TextAction(stringResource(R.string.orders_team_addButton)) {
                    if (role.isNotBlank() && title.isNotBlank()) {
                        put(JSONObject().put("members", JSONArray().put(JSONObject().put("role", role.trim()).put("agent", agent).put("title", title.trim()).put("summary", summary)))) { pick("") }
                    }
                }
                TextAction(stringResource(R.string.hub_cancel), t.secondaryText) { pick("") }
            }
        }
    }
}
