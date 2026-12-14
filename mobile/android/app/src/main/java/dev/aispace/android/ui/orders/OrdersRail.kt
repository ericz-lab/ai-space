package dev.aispace.android.ui.orders

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.MoreVert
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Text
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.aispace.android.R
import dev.aispace.android.core.DelegationView
import dev.aispace.android.core.Lang
import dev.aispace.android.core.OrderView
import dev.aispace.android.core.OrdersRules
import dev.aispace.android.core.Times
import dev.aispace.android.core.TopicView
import dev.aispace.android.live.HubStore
import dev.aispace.android.live.TopicConversation
import dev.aispace.android.ui.hub.Segmented
import dev.aispace.android.ui.hub.choiceLabel
import dev.aispace.android.ui.hub.delegationStateColor
import dev.aispace.android.ui.hub.delegationStateText
import dev.aispace.android.ui.theme.AiTheme
import dev.aispace.android.ui.theme.ThemeTokens
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch
import org.json.JSONObject

/**
 * The topic's rail as a sheet from the conversation's head (src/web/orders/OrdersRail.tsx): its delegations
 * (each opens the delegate's conversation), its orders (move to a new topic, send again, delete), and
 * its details: the title, the lead, mode, effort and model for the next turn, and archiving.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun RailSheet(desk: OrdersDesk, topic: TopicView, conv: TopicConversation, onOpen: (DelegationView) -> Unit, onPatch: (JSONObject) -> Unit, onDismiss: () -> Unit) {
    val t = AiTheme.tokens
    val lang = Lang.current
    val store = desk.store
    val scope = rememberCoroutineScope()
    val members = store.team?.members ?: emptyList()
    var err by remember { mutableStateOf<String?>(null) }
    val state = rememberModalBottomSheetState(skipPartiallyExpanded = false)
    fun act(work: suspend () -> Unit) = scope.launch {
        try {
            work()
            conv.load(topic, force = true)
            err = null
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            err = HubStore.message(e)
        }
    }
    ModalBottomSheet(onDismissRequest = onDismiss, sheetState = state, containerColor = t.solid) {
        Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(bottom = 24.dp)) {
            err?.let { Quiet(stringResource(R.string.hub_not_saved, it), ThemeTokens.danger) }
            val delegations = OrdersRules.orderDelegations((conv.detail?.delegations ?: emptyList()).ifEmpty { topic.delegations })
            if (delegations.isNotEmpty()) {
                RailSection(stringResource(R.string.orders_delegations)) {
                    for (d in delegations) {
                        Row(
                            Modifier.fillMaxWidth().clip(RoundedCornerShape(8.dp)).clickable { onOpen(d) }.padding(vertical = 8.dp),
                            verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            StatusGlyph(OrdersRules.delegationGlyph(d.state))
                            Column(Modifier.weight(1f)) {
                                Text(OrdersRules.delegateLabel(lang, members, d), fontSize = 14.sp, color = t.text)
                                val line = if (d.ended) OrdersRules.resultLine(d) else d.notes.firstOrNull { it.kind == "brief" }?.let { OrdersRules.firstWords(it.text) } ?: ""
                                if (line.isNotEmpty()) Text(line, fontSize = 12.sp, color = t.secondaryText, maxLines = 1, overflow = TextOverflow.Ellipsis)
                            }
                            Text(delegationStateText(d.state), fontSize = 11.sp, color = delegationStateColor(d.state))
                        }
                    }
                }
                HorizontalDivider(color = t.hairline)
            }
            val orders = conv.detail?.orders ?: emptyList()
            if (orders.isNotEmpty()) {
                RailSection(stringResource(R.string.orders_records)) {
                    for (o in orders) OrderRow(o) { action, title -> act { store.orderAction(o.id, action, title) } }
                }
                HorizontalDivider(color = t.hairline)
            }
            RailSection(stringResource(R.string.orders_info)) {
                RenameField(topic.title) { title -> onPatch(JSONObject().put("title", title)) }
                val lead = OrdersRules.leadOf(topic)
                Fact(stringResource(R.string.orders_fact_lead), OrdersRules.nameIn(lang, lead).ifEmpty { lead.agent } + " · " + permissionText(lead.permission))
                if (lead.role.isEmpty() && lead.agent != OrdersRules.DIRECTOR_AGENT) Quiet(stringResource(R.string.orders_lead_removed, lead.title.ifEmpty { lead.agent }))
                val m = members.firstOrNull { it.role == lead.role }
                val runtime = OrdersRules.leadRuntime(topic.runtime, topic.model, m?.model, lead.agent == OrdersRules.DIRECTOR_AGENT, store.list?.directorRuntime, store.runtimes[lead.agent])
                val feats = OrdersRules.featuresOf(store.list?.capabilities, runtime)
                Text(stringResource(R.string.orders_mode), fontSize = 12.sp, color = t.secondaryText)
                Segmented(
                    listOf("" to stringResource(R.string.orders_mode_default), "plan" to stringResource(R.string.orders_mode_plan)),
                    topic.mode ?: "",
                ) { v -> if (v != (topic.mode ?: "") && (v.isEmpty() || feats.plan)) onPatch(JSONObject().put("mode", if (v.isEmpty()) JSONObject.NULL else v)) }
                if (!feats.plan) Quiet(stringResource(R.string.orders_mode_cannot))
                if (feats.effort) {
                    Text(stringResource(R.string.orders_effort), fontSize = 12.sp, color = t.secondaryText)
                    Box {
                        PillMenu(
                            topic.effort?.let { effortText(it) } ?: stringResource(R.string.orders_effort_default),
                            listOf(MenuItem("", stringResource(R.string.orders_effort_default), stringResource(R.string.orders_effort_defaultHint), selected = topic.effort == null)) +
                                OrdersRules.EFFORTS.map { MenuItem(it, effortText(it), selected = it == topic.effort) },
                            { v -> onPatch(JSONObject().put("effort", v.ifEmpty { JSONObject.NULL })) },
                        )
                    }
                }
                store.team?.let { team ->
                    Text(stringResource(R.string.orders_team_model), fontSize = 12.sp, color = t.secondaryText)
                    val options = if (topic.runtime != null) team.options.filter { it.runtime == topic.runtime } else team.options
                    val current = topic.model?.let { v -> options.firstOrNull { it.value == v } }
                    PillMenu(
                        current?.let { choiceLabel(it.label, it.unavailable) } ?: topic.model ?: stringResource(R.string.orders_model_default),
                        listOf(MenuItem("", stringResource(R.string.orders_model_default), topic.runtime?.let { stringResource(R.string.orders_model_asBefore, it) }, selected = topic.model == null)) +
                            options.map { MenuItem(it.value, it.model ?: it.value, choiceLabel(it.label, it.unavailable), selected = it.value == topic.model, enabled = it.unavailable == null) },
                        { v -> onPatch(JSONObject().put("model", v.ifEmpty { JSONObject.NULL })) },
                        foot = listOfNotNull(stringResource(R.string.orders_model_nextTurn), topic.runtime?.let { stringResource(R.string.orders_model_oneRuntime, it) }),
                    )
                }
                Spacer(Modifier.height(4.dp))
                Fact(stringResource(R.string.orders_topic), "#${topic.id} · ${Times.parse(topic.createdAt)?.let { Times.ago(it) } ?: ""}")
                Text(
                    stringResource(if (topic.archived) R.string.orders_unarchive else R.string.orders_archive), fontSize = 14.sp, fontWeight = FontWeight.Medium, color = ThemeTokens.link,
                    modifier = Modifier.clip(RoundedCornerShape(6.dp)).clickable {
                        onPatch(JSONObject().put("archived", !topic.archived))
                        onDismiss()
                    }.padding(vertical = 8.dp),
                )
            }
        }
    }
}

@Composable
private fun Fact(label: String, value: String) {
    val t = AiTheme.tokens
    Row(Modifier.fillMaxWidth().padding(vertical = 2.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        Text(label, fontSize = 13.sp, color = t.secondaryText)
        Spacer(Modifier.weight(1f))
        Text(value, fontSize = 13.sp, color = t.text, maxLines = 1, overflow = TextOverflow.Ellipsis)
    }
}

/** The topic's title, renamed in place (`/rename`). */
@Composable
private fun RenameField(title: String, onSave: (String) -> Unit) {
    val t = AiTheme.tokens
    var text by remember(title) { mutableStateOf(title) }
    val shape = RoundedCornerShape(t.radiusSmall)
    Text(stringResource(R.string.orders_rename), fontSize = 12.sp, color = t.secondaryText)
    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        BasicTextField(
            text, { text = it }, singleLine = true,
            textStyle = MaterialTheme.typography.bodyMedium.copy(color = t.text), cursorBrush = SolidColor(t.accent),
            modifier = Modifier.weight(1f).clip(shape).background(t.sheetGlass).border(1.dp, t.hairline, shape).padding(horizontal = 10.dp, vertical = 9.dp),
        )
        val changed = text.trim().isNotEmpty() && text.trim() != title
        Text(
            stringResource(R.string.orders_sched_save), fontSize = 14.sp, fontWeight = FontWeight.Medium,
            color = if (changed) ThemeTokens.link else t.secondaryText,
            modifier = Modifier.clip(RoundedCornerShape(6.dp)).clickable(enabled = changed) { onSave(text.trim()) }.padding(8.dp),
        )
    }
}

/** One order of the topic with its actions: move to a new topic, send again, delete (asked first). */
@Composable
private fun OrderRow(o: OrderView, act: (String, String?) -> Unit) {
    val t = AiTheme.tokens
    var menu by remember { mutableStateOf(false) }
    var asking by remember { mutableStateOf(false) }
    Row(Modifier.fillMaxWidth().padding(vertical = 4.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        Column(Modifier.weight(1f)) {
            Text(OrdersRules.firstWords(o.text), fontSize = 14.sp, color = t.text, maxLines = 2, overflow = TextOverflow.Ellipsis)
            val bits = listOfNotNull(
                o.label,
                viaText(o.via),
                if (o.queued) stringResource(R.string.orders_queue_flag) else if (o.waiting) stringResource(R.string.orders_waitingShort) else null,
                Times.parse(o.createdAt)?.let { Times.ago(it) },
            )
            Text(bits.joinToString(" · "), fontSize = 11.sp, color = t.secondaryText)
        }
        if (asking) {
            Text(
                stringResource(R.string.orders_deleteAsk), fontSize = 13.sp, fontWeight = FontWeight.Medium, color = ThemeTokens.danger,
                modifier = Modifier.clip(RoundedCornerShape(6.dp)).clickable { asking = false; act("delete", null) }.padding(6.dp),
            )
            Text(stringResource(R.string.hub_cancel), fontSize = 13.sp, color = t.secondaryText, modifier = Modifier.clickable { asking = false }.padding(6.dp))
        } else {
            Box {
                IconButton(onClick = { menu = true }, modifier = Modifier.size(32.dp)) {
                    Icon(Icons.Filled.MoreVert, contentDescription = stringResource(R.string.orders_phone_more), tint = t.secondaryText, modifier = Modifier.size(18.dp))
                }
                DropdownMenu(expanded = menu, onDismissRequest = { menu = false }) {
                    DropdownMenuItem(text = { Text(stringResource(R.string.orders_moveNew)) }, onClick = { menu = false; act("move", OrdersRules.moveTitle(o.text)) })
                    DropdownMenuItem(text = { Text(stringResource(R.string.orders_resend)) }, onClick = { menu = false; act("resend", null) })
                    DropdownMenuItem(text = { Text(stringResource(R.string.orders_delete), color = ThemeTokens.danger) }, onClick = { menu = false; asking = true })
                }
            }
        }
    }
}

@Composable
private fun viaText(via: String?): String? = when (via) {
    "voice" -> stringResource(R.string.orders_viaVoice)
    "type" -> stringResource(R.string.orders_viaType)
    "screenshot" -> stringResource(R.string.orders_viaScreenshot)
    "share" -> stringResource(R.string.orders_viaShare)
    "pick" -> stringResource(R.string.orders_viaPick)
    "paste" -> stringResource(R.string.orders_viaPaste)
    "schedule" -> stringResource(R.string.orders_viaSchedule)
    else -> null
}
