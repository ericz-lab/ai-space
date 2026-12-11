package dev.aispace.android.ui.orders

import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Cancel
import androidx.compose.material.icons.filled.Stop
import androidx.compose.material.icons.outlined.AttachFile
import androidx.compose.material.icons.outlined.Bolt
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material.icons.outlined.Map
import androidx.compose.material.icons.outlined.Memory
import androidx.compose.material.icons.outlined.Schedule
import androidx.compose.material.icons.outlined.Shield
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.aispace.android.R
import dev.aispace.android.core.ChatImage
import dev.aispace.android.core.ChatSteer
import dev.aispace.android.core.Lang
import dev.aispace.android.core.LeadView
import dev.aispace.android.core.Member
import dev.aispace.android.core.ModelChoice
import dev.aispace.android.core.OrderView
import dev.aispace.android.core.OrdersRules
import dev.aispace.android.core.Permission
import dev.aispace.android.core.SlashCommand
import dev.aispace.android.live.ChatImages
import dev.aispace.android.live.HubStore
import dev.aispace.android.live.OrdersStore
import dev.aispace.android.ui.common.VoiceButton
import dev.aispace.android.ui.common.rememberVoice
import dev.aispace.android.ui.hub.ImageThumb
import dev.aispace.android.ui.hub.SendButton
import dev.aispace.android.ui.hub.choiceLabel
import dev.aispace.android.ui.theme.AiTheme
import dev.aispace.android.ui.theme.ThemeTokens
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch

/** Who a new order may go to: the Director or a member; a member on another machine is shown greyed. */
internal data class ToPick(val value: String, val options: List<Member>, val onChange: (String) -> Unit)
internal data class ModePick(val value: String?, val can: Boolean, val onChange: (String?) -> Unit)
internal data class EffortPick(val value: String?, val onChange: (String?) -> Unit)
internal data class PermPick(val value: Permission, val name: String, val readOnly: Boolean, val onChange: (Permission) -> Unit)
internal data class ModelPick(val value: String?, val options: List<ModelChoice>, val defaultName: String, val notes: List<String>, val onChange: (String?) -> Unit)
internal data class Running(val canSteer: Boolean, val stopping: Boolean, val onStop: () -> Unit)

/** What the box is for and what its pills show. */
internal class ComposerSpec(
    val store: OrdersStore,
    /** The topic a follow-up goes to; null for a new order. */
    val topic: Long?,
    val draftKey: String,
    val placeholder: String,
    /** In a topic: its lead, a fixed To. */
    val lead: LeadView? = null,
    val to: ToPick? = null,
    val mode: ModePick? = null,
    val model: ModelPick? = null,
    val effort: EffortPick? = null,
    val permission: PermPick? = null,
    val running: Running? = null,
    val queued: List<OrderView> = emptyList(),
    val onCommand: (SlashCommand, String?) -> Unit = { _, _ -> },
    val onSent: (OrderView) -> Unit = {},
    val voiceLanguage: () -> String = { "" },
    val prefill: String? = null,
)

/** The largest picture an order takes (`orders.badImage`). */
private const val ORDER_IMAGE_BYTES = 4 * 1024 * 1024

/**
 * The Orders message box (src/web/orders/OrdersComposer.tsx) laid out for a phone: queued orders as chips
 * above it, the picture, the words, a row of quiet pills (To, Mode, Model, Effort, Permission) that
 * scrolls sideways, and attach, the microphone and Send. `/` at the start of the box lists commands
 * and `@` the members to give a new order to. While the lead's turn runs, Send adds the words to it
 * (steer) unless Queue is on (or the runtime cannot take a message), and an empty box's Send is Stop.
 */
@Composable
internal fun OrdersComposer(spec: ComposerSpec) {
    val t = AiTheme.tokens
    val lang = Lang.current
    val scope = rememberCoroutineScope()
    val context = LocalContext.current
    var text by rememberSaveable(spec.draftKey) { mutableStateOf(spec.prefill ?: "") }
    var image by remember(spec.draftKey) { mutableStateOf<ChatImage?>(null) }
    var busy by remember { mutableStateOf(false) }
    var err by remember(spec.draftKey) { mutableStateOf<String?>(null) }
    var queueNext by remember(spec.draftKey) { mutableStateOf(false) }
    // An order whose answer never came (a timeout, a dropped link) keeps its id: sent again, the
    // Space takes it once (by its id) whether or not the first one arrived.
    var unsure by remember(spec.draftKey) { mutableStateOf<Pair<String, String>?>(null) }
    val unsureWords = stringResource(R.string.orders_sendUnsure, "%s")
    var dismissed by remember { mutableStateOf<String?>(null) }
    var openModel by remember { mutableLongStateOf(0L) }
    var openEffort by remember { mutableLongStateOf(0L) }
    var openTo by remember { mutableLongStateOf(0L) }
    val voice = rememberVoice(spec.store.api)
    val badImage = stringResource(R.string.orders_badImage)
    val picker = rememberLauncherForActivityResult(ActivityResultContracts.PickVisualMedia()) { uri ->
        if (uri == null) return@rememberLauncherForActivityResult
        scope.launch {
            val read = ChatImages.read(context, uri)
            if (read == null || read.bytes.size > ORDER_IMAGE_BYTES) err = badImage else {
                image = read
                err = null
            }
        }
    }
    val inTopic = spec.topic != null
    val running = spec.running != null
    val slash = if (dismissed == text) null else OrdersRules.slashQuery(text)
    val at = if (dismissed == text || inTopic || spec.to == null) null else OrdersRules.atQuery(text)
    val commands = slash?.let { OrdersRules.slashMatches(it, inTopic, running, spec.effort != null) } ?: emptyList()
    val people = at?.let { OrdersRules.atMatches(spec.to!!.options, it) } ?: emptyList()

    fun sendNow(words: String, queue: Boolean) {
        val message = words.trim()
        if (message.isEmpty() || busy) return
        val whole = OrdersRules.slashWithText(message)
        // `/schedule <words>` opens the schedule form with them; `/queue <words>` queues them.
        if (whole != null && words == text) {
            if (whole.first == SlashCommand.Schedule) {
                text = ""
                spec.onCommand(SlashCommand.Schedule, whole.second)
                return
            }
            if (whole.first == SlashCommand.Queue) {
                text = whole.second
                sendNow(whole.second, queue = true)
                return
            }
        }
        busy = true
        val order = OrdersStore.NewOrder(
            text = message, image = image, topic = spec.topic,
            to = spec.to?.value, model = spec.model?.value, mode = spec.mode?.value, effort = spec.effort?.value,
            queue = queue,
        )
        val sameAs = order.copy(id = "").toString()
        val id = unsure?.takeIf { it.first == sameAs }?.second ?: order.id
        scope.launch {
            try {
                val sent = spec.store.send(order.copy(id = id))
                text = ""
                image = null
                err = null
                unsure = null
                queueNext = false
                spec.onSent(sent)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                if (ChatSteer.refused(e)) {
                    unsure = null
                    err = HubStore.message(e)
                } else {
                    unsure = sameAs to id
                    err = unsureWords.replace("%s", HubStore.message(e))
                }
            } finally {
                busy = false
            }
        }
    }

    fun runCommand(c: SlashCommand, rest: String? = null) {
        text = ""
        dismissed = null
        when (c) {
            SlashCommand.Plan -> spec.mode?.let { if (it.can) it.onChange(if (it.value == "plan") null else "plan") }
            SlashCommand.Model -> openModel = System.currentTimeMillis()
            SlashCommand.Effort -> openEffort = System.currentTimeMillis()
            SlashCommand.To -> openTo = System.currentTimeMillis()
            SlashCommand.Stop -> spec.running?.onStop?.invoke()
            SlashCommand.Queue -> if (rest == null) queueNext = true else sendNow(rest, queue = true)
            else -> spec.onCommand(c, rest)
        }
    }


    Column(Modifier.fillMaxWidth()) {
        if (spec.queued.any { it.queued }) QueuedChips(spec.store, spec.queued.filter { it.queued }) { err = it }
        // The commands or members the box offers, over it.
        if (commands.isNotEmpty() || people.isNotEmpty()) {
            Column(Modifier.fillMaxWidth().padding(horizontal = 12.dp).clip(RoundedCornerShape(t.radiusSmall)).background(t.solid).border(1.dp, t.hairline, RoundedCornerShape(t.radiusSmall))) {
                if (commands.isNotEmpty()) {
                    Text(stringResource(R.string.orders_cmd_title), fontSize = 11.sp, color = t.secondaryText, modifier = Modifier.padding(start = 12.dp, top = 8.dp, bottom = 2.dp))
                    for (c in commands) {
                        Row(Modifier.fillMaxWidth().clickable { runCommand(c) }.padding(horizontal = 12.dp, vertical = 8.dp), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                            Text("/${c.wire}", fontSize = 14.sp, fontWeight = FontWeight.Medium, color = t.text, modifier = Modifier.width(84.dp))
                            Text(commandText(c), fontSize = 13.sp, color = t.secondaryText, maxLines = 1, overflow = TextOverflow.Ellipsis)
                        }
                    }
                }
                for (m in people) {
                    val name = OrdersRules.nameIn(lang, m)
                    Row(
                        Modifier.fillMaxWidth().clickable {
                            spec.to?.onChange(m.role)
                            text = ""
                        }.padding(horizontal = 12.dp, vertical = 8.dp),
                        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        Avatar(name, 22.dp)
                        Text(name, fontSize = 14.sp, color = t.text)
                        Text("@${m.role}", fontSize = 12.sp, color = t.secondaryText)
                    }
                }
                Text(
                    stringResource(R.string.hub_cancel), fontSize = 12.sp, color = ThemeTokens.link,
                    modifier = Modifier.clickable { dismissed = text }.padding(horizontal = 12.dp, vertical = 8.dp),
                )
            }
            Spacer(Modifier.size(6.dp))
        }
        HorizontalDivider(color = t.hairline)
        (err ?: voice.error)?.let { Text(it, fontSize = 12.sp, color = ThemeTokens.danger, modifier = Modifier.padding(horizontal = 16.dp, vertical = 4.dp)) }
        image?.let { img ->
            Box(Modifier.padding(start = 16.dp, top = 8.dp)) {
                ImageThumb(img, 64.dp)
                Icon(
                    Icons.Filled.Cancel, contentDescription = stringResource(R.string.orders_removeImage), tint = t.text,
                    modifier = Modifier.align(Alignment.TopEnd).padding(2.dp).size(20.dp).clip(CircleShape).background(t.solid).clickable { image = null },
                )
            }
        }
        val shape = RoundedCornerShape(t.radiusSmall)
        BasicTextField(
            value = text,
            onValueChange = {
                text = it
                if (dismissed != null && dismissed != it) dismissed = null
            },
            readOnly = voice.busy,
            maxLines = 8,
            textStyle = MaterialTheme.typography.bodyLarge.copy(color = t.text),
            cursorBrush = SolidColor(t.accent),
            modifier = Modifier.fillMaxWidth().padding(start = 12.dp, end = 12.dp, top = 8.dp).heightIn(min = 44.dp),
            decorationBox = { field ->
                Box(Modifier.clip(shape).background(t.sheetGlass).border(1.dp, t.hairline, shape).padding(horizontal = 12.dp, vertical = 10.dp), contentAlignment = Alignment.CenterStart) {
                    if (text.isEmpty()) {
                        val hint = when {
                            spec.running != null && (queueNext || !spec.running.canSteer) -> stringResource(R.string.orders_box_runningQueue)
                            spec.running != null -> stringResource(R.string.orders_box_running)
                            else -> spec.placeholder
                        }
                        Text(hint, style = MaterialTheme.typography.bodyLarge, color = t.secondaryText, maxLines = 2, overflow = TextOverflow.Ellipsis)
                    }
                    field()
                }
            },
        )
        // The pills, left to right, then attach, the microphone and Send.
        Row(
            Modifier.fillMaxWidth().padding(start = 4.dp, end = 12.dp, top = 6.dp, bottom = 10.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            IconButton(onClick = { picker.launch(PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly)) }, modifier = Modifier.size(36.dp)) {
                Icon(Icons.Outlined.AttachFile, contentDescription = stringResource(R.string.orders_attach), tint = t.secondaryText, modifier = Modifier.size(20.dp))
            }
            Row(
                Modifier.weight(1f).horizontalScroll(rememberScrollState()),
                horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically,
            ) {
                Pills(spec, openTo, openModel, openEffort)
                // While the turn runs: Send adds to it, or with Queue on waits for the next turn.
                if (spec.running != null && spec.running.canSteer) QueueChip(queueNext) { queueNext = !queueNext }
            }
            if (voice.available || voice.busy) {
                Box(Modifier.size(40.dp), contentAlignment = Alignment.Center) {
                    VoiceButton(voice, spec.store.api, prefix = { text }, language = spec.voiceLanguage, deliver = { text = it }, tint = t.secondaryText, size = 22.dp)
                }
            }
            val r = spec.running
            if (r != null && text.isBlank()) {
                StopButton(r.stopping) { r.onStop() }
            } else {
                SendButton(enabled = text.isNotBlank() && !busy && !voice.busy) {
                    sendNow(text, queue = queueNext || (r != null && OrdersRules.sendWhen(true, r.canSteer, false) == "queue"))
                }
            }
        }
    }
}

/** The switch between adding to the running turn and queueing for the next (Alt+Enter on the web). */
@Composable
private fun QueueChip(on: Boolean, onToggle: () -> Unit) {
    val t = AiTheme.tokens
    val shape = RoundedCornerShape(50)
    val tint = if (on) ThemeTokens.link else t.secondaryText
    Row(
        Modifier.clip(shape).border(1.dp, if (on) ThemeTokens.link.copy(alpha = 0.5f) else t.hairline, shape)
            .background(if (on) ThemeTokens.link.copy(alpha = 0.10f) else androidx.compose.ui.graphics.Color.Transparent)
            .clickable(onClick = onToggle).padding(horizontal = 10.dp, vertical = 5.dp),
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(5.dp),
    ) {
        Icon(Icons.Outlined.Schedule, contentDescription = null, tint = tint, modifier = Modifier.size(13.dp))
        Text(stringResource(if (on) R.string.orders_queue_next else R.string.orders_queue_button), fontSize = 12.sp, color = if (on) ThemeTokens.link else t.text)
    }
}

/** The round Stop of the box while the turn runs and the box is empty. */
@Composable
internal fun StopButton(stopping: Boolean, onClick: () -> Unit) {
    val t = AiTheme.tokens
    Box(
        Modifier.size(40.dp).clip(CircleShape).background(ThemeTokens.danger.copy(alpha = if (stopping) 0.3f else 0.9f)).clickable(enabled = !stopping, onClick = onClick),
        contentAlignment = Alignment.Center,
    ) {
        Icon(Icons.Filled.Stop, contentDescription = stringResource(R.string.orders_stop), tint = t.solid, modifier = Modifier.size(18.dp))
    }
}

/** To, Mode, Model, Effort, Permission. */
@Composable
private fun Pills(spec: ComposerSpec, openTo: Long, openModel: Long, openEffort: Long) {
    val t = AiTheme.tokens
    val lang = Lang.current
    val director = stringResource(R.string.orders_director)
    if (spec.lead != null) {
        val name = OrdersRules.nameIn(lang, spec.lead).ifEmpty { spec.lead.agent }
        PillMenu(name, emptyList(), {}, fixed = true, leading = { Avatar(name, 16.dp) })
    } else spec.to?.let { to ->
        val current = to.options.firstOrNull { it.role == to.value }
        val name = current?.let { OrdersRules.nameIn(lang, it) } ?: director
        val items = to.options.map { m ->
            val machine = OrdersRules.machineOf(m.agent)
            val hint = when {
                !m.enabled -> stringResource(R.string.orders_to_disabled)
                machine.isNotEmpty() -> stringResource(R.string.orders_to_remote, machine)
                m.agent == OrdersRules.DIRECTOR_AGENT -> stringResource(R.string.orders_to_directorHint)
                else -> stringResource(R.string.orders_to_memberHint)
            }
            MenuItem(m.role, OrdersRules.nameIn(lang, m), hint, selected = m.role == to.value, enabled = m.enabled && machine.isEmpty())
        }
        PillMenu(name, items, to.onChange, leading = { Avatar(name, 16.dp) }, foot = listOf(stringResource(R.string.orders_to_foot)), openRequest = openTo)
    }
    spec.mode?.let { mode ->
        val plan = mode.value == "plan"
        PillMenu(
            stringResource(if (plan) R.string.orders_mode_pillPlan else R.string.orders_mode_pill),
            listOf(
                MenuItem("", stringResource(R.string.orders_mode_default), stringResource(R.string.orders_mode_defaultHint), selected = !plan),
                MenuItem("plan", stringResource(R.string.orders_mode_plan), stringResource(R.string.orders_mode_planHint), selected = plan, enabled = mode.can),
            ),
            { mode.onChange(it.ifEmpty { null }) },
            leading = { Icon(Icons.Outlined.Map, contentDescription = null, tint = if (plan) ThemeTokens.link else t.secondaryText, modifier = Modifier.size(13.dp)) },
            foot = listOfNotNull(if (!mode.can) stringResource(R.string.orders_mode_cannot) else null, if (spec.topic == null) stringResource(R.string.orders_mode_newNote) else null),
            accent = if (plan) ThemeTokens.link else null,
        )
    }
    spec.model?.let { m ->
        val current = m.value?.let { v -> m.options.firstOrNull { it.value == v } }
        val runtimes = m.options.map { it.runtime }.distinct()
        val items = listOf(MenuItem("", stringResource(R.string.orders_model_default), m.defaultName, selected = m.value == null)) +
            m.options.map { o -> MenuItem(o.value, o.model ?: o.value, choiceLabel(o.label, o.unavailable), selected = o.value == m.value, enabled = o.unavailable == null, group = if (runtimes.size > 1) o.runtime else null) } +
            (if (m.value != null && current == null) listOf(MenuItem("missing", m.value, stringResource(R.string.models_saved_missing), selected = true, enabled = false)) else emptyList())
        PillMenu(
            if (m.value == null) stringResource(R.string.orders_model_pill) else current?.model ?: current?.value ?: m.value, items,
            { k -> if (k != (m.value ?: "")) m.onChange(k.ifEmpty { null }) },
            leading = { Icon(Icons.Outlined.Memory, contentDescription = null, tint = t.secondaryText, modifier = Modifier.size(13.dp)) },
            foot = m.notes, openRequest = openModel,
        )
    }
    spec.effort?.let { e ->
        val items = listOf(MenuItem("", stringResource(R.string.orders_effort_default), stringResource(R.string.orders_effort_defaultHint), selected = e.value == null)) +
            OrdersRules.EFFORTS.map { MenuItem(it, effortText(it), selected = it == e.value) }
        PillMenu(
            if (e.value == null) stringResource(R.string.orders_effort_pill) else stringResource(R.string.orders_effort_pillOf, effortText(e.value)), items,
            { e.onChange(it.ifEmpty { null }) },
            leading = { Icon(Icons.Outlined.Bolt, contentDescription = null, tint = t.secondaryText, modifier = Modifier.size(13.dp)) },
            openRequest = openEffort,
        )
    }
    spec.permission?.let { p ->
        val full = p.value == Permission.Full
        PillMenu(
            permissionText(p.value),
            Permission.entries.map { MenuItem(it.wire, permissionText(it), if (it == Permission.Full) stringResource(R.string.orders_perm_fullHint) else null, selected = it == p.value) },
            { k -> Permission.entries.firstOrNull { it.wire == k }?.takeIf { it != p.value }?.let(p.onChange) },
            leading = { Icon(Icons.Outlined.Shield, contentDescription = null, tint = if (full) ThemeTokens.danger else t.secondaryText, modifier = Modifier.size(13.dp)) },
            foot = listOfNotNull(stringResource(R.string.orders_perm_foot, p.name), if (p.readOnly) stringResource(R.string.orders_phone_refused) else null),
            enabled = !p.readOnly, fixed = p.readOnly, accent = if (full) ThemeTokens.danger else null,
        )
    }
}

@Composable
private fun commandText(c: SlashCommand): String = stringResource(
    when (c) {
        SlashCommand.New -> R.string.orders_cmd_new
        SlashCommand.Plan -> R.string.orders_cmd_plan
        SlashCommand.Model -> R.string.orders_cmd_model
        SlashCommand.Effort -> R.string.orders_cmd_effort
        SlashCommand.To -> R.string.orders_cmd_to
        SlashCommand.Stop -> R.string.orders_cmd_stop
        SlashCommand.Queue -> R.string.orders_cmd_queue
        SlashCommand.Schedule -> R.string.orders_cmd_schedule
        SlashCommand.Rename -> R.string.orders_cmd_rename
        SlashCommand.Archive -> R.string.orders_cmd_archive
        SlashCommand.Board -> R.string.orders_cmd_board
        SlashCommand.Settings -> R.string.orders_cmd_settings
        SlashCommand.Help -> R.string.orders_cmd_help
    },
)

/** Orders queued for the next turn, as chips above the box: Send now, and remove. */
@Composable
private fun QueuedChips(store: OrdersStore, queued: List<OrderView>, onError: (String?) -> Unit) {
    val t = AiTheme.tokens
    val scope = rememberCoroutineScope()
    fun act(id: Long, action: String) = scope.launch {
        try {
            store.orderAction(id, action)
            onError(null)
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            onError(HubStore.message(e))
        }
    }
    Column(Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 6.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Text(stringResource(R.string.orders_queue_title), fontSize = 11.sp, color = t.secondaryText)
        for (o in queued) {
            val shape = RoundedCornerShape(t.radiusSmall)
            Row(
                Modifier.fillMaxWidth().clip(shape).background(t.sheetGlass).border(1.dp, t.hairline, shape).padding(start = 10.dp, end = 4.dp, top = 4.dp, bottom = 4.dp),
                verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Text(OrdersRules.firstWords(o.text), fontSize = 13.sp, color = t.text, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f))
                Text(
                    stringResource(R.string.orders_queue_now), fontSize = 12.sp, fontWeight = FontWeight.Medium, color = ThemeTokens.link,
                    modifier = Modifier.clip(RoundedCornerShape(6.dp)).clickable { act(o.id, "now") }.padding(horizontal = 6.dp, vertical = 6.dp),
                )
                IconButton(onClick = { act(o.id, "delete") }, modifier = Modifier.size(32.dp)) {
                    Icon(Icons.Outlined.Close, contentDescription = stringResource(R.string.orders_queue_remove), tint = t.secondaryText, modifier = Modifier.size(16.dp))
                }
            }
        }
    }
}
