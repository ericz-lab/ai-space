package dev.aispace.android.ui.orders

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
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
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.aispace.android.R
import dev.aispace.android.core.Lang
import dev.aispace.android.core.OrdersRules
import dev.aispace.android.core.OrdersSchedule
import dev.aispace.android.core.Preset
import dev.aispace.android.core.Schedule
import dev.aispace.android.core.ScheduleError
import dev.aispace.android.core.ScheduleProposal
import dev.aispace.android.core.ScheduleView
import dev.aispace.android.core.SpaceApiError
import dev.aispace.android.core.Times
import dev.aispace.android.live.HubStore
import dev.aispace.android.live.SchedulesStore
import dev.aispace.android.ui.hub.SendButton
import dev.aispace.android.ui.hub.Segmented
import dev.aispace.android.ui.theme.AiTheme
import dev.aispace.android.ui.theme.ThemeTokens
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch
import org.json.JSONObject

/**
 * Scheduled orders (src/web/orders/OrdersSchedules.tsx, docs/orders.md#scheduled-orders): say one in your
 * words and the Space reads the time out of them (in the phone's zone, docs/time.md) into a proposal
 * to create or take to the form; or set one up by hand. Each schedule shows its cadence in words,
 * its next and last run, on or off, run now, edit and delete.
 */
@Composable
internal fun SchedulesView(desk: OrdersDesk) {
    val store = desk.schedules
    val t = AiTheme.tokens
    val lang = Lang.current
    val zone = OrdersSchedule.deviceZone()
    val scope = rememberCoroutineScope()
    var words by remember { mutableStateOf(desk.schedulePrefill ?: "") }
    var busy by remember { mutableStateOf(false) }
    var proposal by remember { mutableStateOf<ScheduleProposal?>(null) }
    var proposeErr by remember { mutableStateOf<String?>(null) }
    var into by remember { mutableStateOf("new") }
    var err by remember { mutableStateOf<String?>(null) }
    LaunchedEffect(store) { store.refresh() }
    LaunchedEffect(desk.schedulePrefill) {
        desk.schedulePrefill?.let { words = it }
        desk.schedulePrefill = null
    }
    val noTime = stringResource(R.string.orders_sched_noTime, "%s")
    fun propose() {
        val text = words.trim()
        if (text.isEmpty() || busy) return
        busy = true
        proposeErr = null
        scope.launch {
            try {
                proposal = store.propose(text, zone)
                into = "new"
            } catch (e: CancellationException) {
                throw e
            } catch (e: SpaceApiError.Http) {
                proposal = null
                proposeErr = if (e.code == 422) noTime.replace("%s", e.msg) else HubStore.message(e)
            } catch (e: Exception) {
                proposal = null
                proposeErr = HubStore.message(e)
            } finally {
                busy = false
            }
        }
    }
    fun act(work: suspend () -> Unit) = scope.launch {
        try {
            work()
            err = null
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            err = HubStore.message(e)
        }
    }
    LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(horizontal = 16.dp, vertical = 8.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
        item {
            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Text(stringResource(R.string.orders_sched_sayLabel), fontSize = 12.sp, color = t.secondaryText)
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    FieldBox(words, { words = it }, stringResource(R.string.orders_sched_say), Modifier.weight(1f), lines = 3)
                    SendButton(enabled = words.isNotBlank() && !busy) { propose() }
                }
                Text(if (busy) stringResource(R.string.orders_sched_reading) else stringResource(R.string.orders_sched_sayHint, zone), fontSize = 12.sp, color = t.secondaryText)
                proposeErr?.let { Text(it, fontSize = 12.sp, color = ThemeTokens.warning) }
                Text(
                    stringResource(R.string.orders_sched_manual), fontSize = 13.sp, fontWeight = FontWeight.Medium, color = ThemeTokens.link,
                    modifier = Modifier.clip(RoundedCornerShape(6.dp)).clickable { desk.push(OrdersScreen.ScheduleForm(draft = SchedulesStore.Draft("", words.trim(), presetSchedule(OrdersSchedule.DEFAULT_PRESET, zone)))) }.padding(vertical = 4.dp),
                )
            }
        }
        proposal?.let { p ->
            item {
                Card {
                    Text(stringResource(R.string.orders_sched_proposal), fontSize = 12.sp, color = t.secondaryText)
                    Text(p.title, fontSize = 15.sp, fontWeight = FontWeight.SemiBold, color = t.text)
                    Text(p.text, fontSize = 13.sp, color = t.text)
                    Fact2(stringResource(R.string.orders_sched_when), OrdersSchedule.words(p.schedule, lang, zone))
                    Fact2(stringResource(R.string.orders_sched_next), OrdersSchedule.zonedDateTime(p.nextAt, lang, zone))
                    Text(stringResource(R.string.orders_sched_into), fontSize = 12.sp, color = t.secondaryText)
                    Segmented(listOf("new" to stringResource(R.string.orders_sched_intoNew), "same" to stringResource(R.string.orders_sched_intoSame)), into) { into = it }
                    Row(horizontalArrangement = Arrangement.spacedBy(16.dp)) {
                        TextAction(stringResource(R.string.orders_sched_create)) {
                            act {
                                store.create(SchedulesStore.Draft(p.title, p.text, p.schedule, into))
                                proposal = null
                                words = ""
                            }
                        }
                        TextAction(stringResource(R.string.orders_sched_edit)) {
                            desk.push(OrdersScreen.ScheduleForm(draft = SchedulesStore.Draft(p.title, p.text, p.schedule, into)))
                            proposal = null
                        }
                    }
                }
            }
        }
        err?.let { e -> item { Text(stringResource(R.string.hub_not_saved, e), fontSize = 12.sp, color = ThemeTokens.danger) } }
        store.error?.let { e -> item { Text(stringResource(R.string.hub_unavailable, e), fontSize = 12.sp, color = ThemeTokens.danger) } }
        item { Text(stringResource(R.string.orders_sched_list), style = MaterialTheme.typography.labelLarge, color = t.secondaryText, modifier = Modifier.padding(top = 8.dp)) }
        if (store.loaded && store.schedules.isEmpty()) item { Text(stringResource(R.string.orders_sched_none), fontSize = 13.sp, color = t.secondaryText) }
        items(store.schedules, key = { it.id }) { s -> ScheduleRow(desk, s, zone) { work -> act(work) } }
        item { Text(stringResource(R.string.orders_sched_machineOn), fontSize = 12.sp, color = t.secondaryText, modifier = Modifier.padding(top = 6.dp)) }
    }
}

private fun presetSchedule(p: Preset, zone: String): Schedule = OrdersSchedule.presetToSchedule(p, zone)

/** One scheduled order: its title and cadence, its next and last run, on or off, and its actions. */
@Composable
private fun ScheduleRow(desk: OrdersDesk, s: ScheduleView, zone: String, act: (suspend () -> Unit) -> Unit) {
    val t = AiTheme.tokens
    val lang = Lang.current
    val store = desk.schedules
    var asking by remember { mutableStateOf(false) }
    Card {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Column(Modifier.weight(1f)) {
                Text(s.title, fontSize = 15.sp, fontWeight = FontWeight.SemiBold, color = t.text, maxLines = 1, overflow = TextOverflow.Ellipsis)
                Text(
                    OrdersSchedule.words(s.schedule, lang, zone) + if (s.into == "same") " · " + stringResource(R.string.orders_sched_intoSameShort) else "",
                    fontSize = 12.sp, color = t.secondaryText,
                )
            }
            Switch(checked = s.enabled, onCheckedChange = { on -> act { store.update(s.id, JSONObject().put("enabled", on)) } })
        }
        Text(s.text, fontSize = 13.sp, color = t.text, maxLines = 3, overflow = TextOverflow.Ellipsis)
        val bits = listOfNotNull(
            if (s.enabled) s.nextAt?.let { stringResource(R.string.orders_sched_nextIn, OrdersSchedule.zonedDateTime(it, lang, zone)) } ?: stringResource(R.string.orders_sched_noNext) else stringResource(R.string.orders_sched_off),
            s.lastAt?.let { a -> Times.parse(a)?.let { stringResource(R.string.orders_sched_lastRun, Times.ago(it)) } },
        )
        Text(bits.joinToString(" · "), fontSize = 12.sp, color = t.secondaryText)
        Row(horizontalArrangement = Arrangement.spacedBy(16.dp), verticalAlignment = Alignment.CenterVertically) {
            TextAction(stringResource(R.string.orders_sched_runNow)) {
                act {
                    val order = store.runNow(s.id)
                    // Its new topic: a list read already out does not have it.
                    desk.store.noteChange()
                    order?.let { id -> desk.store.topicOfOrder(id)?.let { tp -> desk.push(OrdersScreen.Topic(tp.id)) } }
                }
            }
            s.lastOrderId?.let { id ->
                TextAction(stringResource(R.string.orders_sched_openRun)) {
                    act { desk.store.topicOfOrder(id)?.let { tp -> desk.push(OrdersScreen.Topic(tp.id)) } }
                }
            }
            TextAction(stringResource(R.string.orders_sched_edit)) { desk.push(OrdersScreen.ScheduleForm(id = s.id)) }
            Spacer(Modifier.weight(1f))
            if (asking) {
                TextAction(stringResource(R.string.orders_sched_deleteAsk), ThemeTokens.danger) {
                    asking = false
                    act { store.delete(s.id) }
                }
                TextAction(stringResource(R.string.hub_cancel), t.secondaryText) { asking = false }
            } else {
                TextAction(stringResource(R.string.orders_delete), ThemeTokens.danger) { asking = true }
            }
        }
    }
}

/**
 * A scheduled order's form: title, instruction, the cadence (every day, weekdays, weekly, every few
 * hours, once) with its times local to the phone's zone, where each run goes, and to whom. A cron the
 * presets cannot say is kept as it is unless the cadence is changed.
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun ScheduleFormScreen(desk: OrdersDesk, screen: OrdersScreen.ScheduleForm) {
    val store = desk.schedules
    val t = AiTheme.tokens
    val lang = Lang.current
    val zone = OrdersSchedule.deviceZone()
    val scope = rememberCoroutineScope()
    val existing = screen.id?.let { id -> store.schedules.firstOrNull { it.id == id } }
    val start = existing?.let { SchedulesStore.Draft(it.title, it.text, it.schedule, it.into, it.to, it.model) } ?: screen.draft
        ?: SchedulesStore.Draft("", "", presetSchedule(OrdersSchedule.DEFAULT_PRESET, zone))
    var title by remember { mutableStateOf(start.title) }
    var text by remember { mutableStateOf(start.text) }
    var into by remember { mutableStateOf(start.into) }
    var to by remember { mutableStateOf(start.to ?: "director") }
    val startPreset = OrdersSchedule.scheduleToPreset(start.schedule, (start.schedule as? Schedule.Cron)?.tz ?: zone)
    var custom by remember { mutableStateOf(if (startPreset == null) start.schedule else null) }
    var preset by remember { mutableStateOf(startPreset ?: OrdersSchedule.DEFAULT_PRESET) }
    var err by remember { mutableStateOf<String?>(null) }
    var busy by remember { mutableStateOf(false) }
    val needWords = stringResource(R.string.orders_sched_needWords)
    val badTime = stringResource(R.string.orders_phone_bad_time)
    val badDate = stringResource(R.string.orders_phone_bad_date)
    fun save() {
        if (title.isBlank() || text.isBlank()) {
            err = needWords
            return
        }
        val schedule = custom ?: try {
            OrdersSchedule.presetToSchedule(preset, zone)
        } catch (e: ScheduleError) {
            err = if (preset is Preset.Once) badDate else badTime
            return
        }
        busy = true
        scope.launch {
            try {
                val draft = SchedulesStore.Draft(title.trim(), text.trim(), schedule, into, to.takeIf { it != "director" }, start.model)
                if (screen.id != null) store.update(screen.id, draft.json()) else store.create(draft)
                desk.back()
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                err = HubStore.message(e)
            } finally {
                busy = false
            }
        }
    }
    Column(Modifier.fillMaxSize()) {
        OrdersHead(onBack = { desk.back() }, actions = {
            Text(
                stringResource(if (screen.id != null) R.string.orders_sched_save else R.string.orders_sched_create), fontSize = 15.sp, fontWeight = FontWeight.SemiBold,
                color = if (busy) t.secondaryText else ThemeTokens.link,
                modifier = Modifier.clip(RoundedCornerShape(6.dp)).clickable(enabled = !busy) { save() }.padding(horizontal = 12.dp, vertical = 8.dp),
            )
        }) { HeadTitle(stringResource(if (screen.id != null) R.string.orders_sched_editTitle else R.string.orders_sched_newTitle)) }
        Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(horizontal = 16.dp, vertical = 8.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
            err?.let { Text(it, fontSize = 13.sp, color = ThemeTokens.danger) }
            Label(stringResource(R.string.orders_sched_title))
            FieldBox(title, { title = it }, stringResource(R.string.orders_sched_titleHint), Modifier.fillMaxWidth())
            Label(stringResource(R.string.orders_sched_text))
            FieldBox(text, { text = it }, stringResource(R.string.orders_sched_textHint), Modifier.fillMaxWidth(), lines = 5)
            Label(stringResource(R.string.orders_sched_cadence))
            val kinds = OrdersSchedule.PRESET_KINDS
            val kindWords = listOf(R.string.orders_sched_kind_daily, R.string.orders_sched_kind_weekdays, R.string.orders_sched_kind_weekly, R.string.orders_sched_kind_hours, R.string.orders_sched_kind_once).map { stringResource(it) }
            FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                kinds.forEachIndexed { i, k ->
                    Chip(kindWords[i], on = custom == null && preset.kind == k) {
                        custom = null
                        if (preset.kind != k) preset = OrdersSchedule.presetOfKind(k, preset, zone)
                    }
                }
            }
            custom?.let { c -> Text(OrdersSchedule.words(c, lang, zone), fontSize = 13.sp, color = t.secondaryText) }
            if (custom == null) when (val p = preset) {
                is Preset.Daily -> TimeField(p.time) { preset = Preset.Daily(it) }
                is Preset.Weekdays -> TimeField(p.time) { preset = Preset.Weekdays(it) }
                is Preset.Weekly -> {
                    Label(stringResource(R.string.orders_sched_day))
                    FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                        // Monday first, Sunday last.
                        for (day in listOf(1, 2, 3, 4, 5, 6, 0)) Chip(OrdersSchedule.dayName(day, lang), on = p.day == day) { preset = p.copy(day = day) }
                    }
                    TimeField(p.time) { preset = p.copy(time = it) }
                }
                is Preset.Hours -> {
                    Label(stringResource(R.string.orders_sched_hours))
                    FieldBox(p.n.toString(), { v -> v.filter { it.isDigit() }.take(3).toIntOrNull()?.let { preset = Preset.Hours(it) } }, "2", Modifier.width(96.dp), number = true)
                }
                is Preset.Once -> {
                    val date = p.local.substringBefore('T')
                    val time = p.local.substringAfter('T', "09:00")
                    Label(stringResource(R.string.orders_phone_date))
                    FieldBox(date, { preset = Preset.Once("${it.take(10)}T$time") }, "2026-12-09", Modifier.width(160.dp))
                    TimeField(time) { preset = Preset.Once("${date}T$it") }
                }
            }
            Text(stringResource(R.string.orders_sched_sayHint, zone), fontSize = 12.sp, color = t.secondaryText)
            Label(stringResource(R.string.orders_sched_into))
            Segmented(listOf("new" to stringResource(R.string.orders_sched_intoNew), "same" to stringResource(R.string.orders_sched_intoSame)), into) { into = it }
            val members = desk.store.team?.members?.filter { it.enabled && OrdersRules.machineOf(it.agent).isEmpty() } ?: emptyList()
            if (members.size > 1) {
                Label(stringResource(R.string.orders_to))
                FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    for (m in members) Chip(OrdersRules.nameIn(lang, m), on = m.role == to) { to = m.role }
                }
            }
            Text(stringResource(R.string.orders_sched_machineOn), fontSize = 12.sp, color = t.secondaryText)
            Spacer(Modifier.size(24.dp))
        }
    }
}

@Composable
private fun TimeField(time: String, onChange: (String) -> Unit) {
    Label(stringResource(R.string.orders_sched_at))
    FieldBox(time, { v -> onChange(v.filter { it.isDigit() || it == ':' }.take(5)) }, "09:00", Modifier.width(110.dp))
}

@Composable
private fun Label(text: String) = Text(text, fontSize = 12.sp, color = AiTheme.tokens.secondaryText)

@Composable
internal fun FieldBox(value: String, onChange: (String) -> Unit, hint: String, modifier: Modifier, lines: Int = 1, number: Boolean = false) {
    val t = AiTheme.tokens
    val shape = RoundedCornerShape(t.radiusSmall)
    BasicTextField(
        value, onChange, singleLine = lines == 1, maxLines = lines,
        keyboardOptions = if (number) KeyboardOptions(keyboardType = KeyboardType.Number) else KeyboardOptions.Default,
        textStyle = MaterialTheme.typography.bodyMedium.copy(color = t.text), cursorBrush = SolidColor(t.accent),
        modifier = modifier,
        decorationBox = { f ->
            Box(Modifier.clip(shape).background(t.sheetGlass).border(1.dp, t.hairline, shape).padding(horizontal = 12.dp, vertical = 10.dp)) {
                if (value.isEmpty()) Text(hint, style = MaterialTheme.typography.bodyMedium, color = t.secondaryText)
                f()
            }
        },
    )
}

@Composable
private fun Chip(text: String, on: Boolean, onClick: () -> Unit) {
    val t = AiTheme.tokens
    val shape = RoundedCornerShape(50)
    Text(
        text, fontSize = 13.sp, color = if (on) ThemeTokens.link else t.text,
        modifier = Modifier.clip(shape).border(1.dp, if (on) ThemeTokens.link else t.hairline, shape)
            .background(if (on) ThemeTokens.link.copy(alpha = 0.10f) else androidx.compose.ui.graphics.Color.Transparent)
            .clickable(onClick = onClick).padding(horizontal = 12.dp, vertical = 6.dp),
    )
}

@Composable
internal fun Card(content: @Composable androidx.compose.foundation.layout.ColumnScope.() -> Unit) {
    val t = AiTheme.tokens
    val shape = RoundedCornerShape(t.radiusSmall)
    Column(Modifier.fillMaxWidth().clip(shape).background(t.sheetGlass).border(1.dp, t.hairline, shape).padding(12.dp), verticalArrangement = Arrangement.spacedBy(6.dp), content = content)
}

@Composable
private fun Fact2(label: String, value: String) {
    val t = AiTheme.tokens
    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        Text(label, fontSize = 12.sp, color = t.secondaryText, modifier = Modifier.width(80.dp))
        Text(value, fontSize = 13.sp, color = t.text)
    }
}

@Composable
internal fun TextAction(text: String, color: androidx.compose.ui.graphics.Color = ThemeTokens.link, onClick: () -> Unit) {
    Text(
        text, fontSize = 13.sp, fontWeight = FontWeight.Medium, color = color,
        modifier = Modifier.clip(RoundedCornerShape(6.dp)).clickable(onClick = onClick).padding(vertical = 6.dp, horizontal = 2.dp),
    )
}
