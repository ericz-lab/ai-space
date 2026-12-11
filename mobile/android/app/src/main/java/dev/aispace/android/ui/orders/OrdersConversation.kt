package dev.aispace.android.ui.orders

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Stop
import androidx.compose.material.icons.outlined.CalendarMonth
import androidx.compose.material.icons.outlined.Code
import androidx.compose.material.icons.outlined.Description
import androidx.compose.material.icons.outlined.Info
import androidx.compose.material.icons.outlined.Language
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.aispace.android.R
import dev.aispace.android.core.ChatStepKind
import dev.aispace.android.core.ChatSteer
import dev.aispace.android.core.ChatStepState
import dev.aispace.android.core.ChatStored
import dev.aispace.android.core.DelegationRules
import dev.aispace.android.core.DelegationView
import dev.aispace.android.core.Glyphish
import dev.aispace.android.core.ImportedTranscript
import dev.aispace.android.core.Lang
import dev.aispace.android.core.Member
import dev.aispace.android.core.OrdersRules
import dev.aispace.android.core.OrdersStatus
import dev.aispace.android.core.Permission
import dev.aispace.android.core.SlashCommand
import dev.aispace.android.core.Times
import dev.aispace.android.core.TopicState
import dev.aispace.android.core.TopicView
import dev.aispace.android.core.delegation
import dev.aispace.android.live.DelegateConversation
import dev.aispace.android.live.HubStore
import dev.aispace.android.live.LiveRun
import dev.aispace.android.live.TopicConversation
import dev.aispace.android.ui.hub.Fold
import dev.aispace.android.ui.hub.FullMark
import dev.aispace.android.ui.hub.RichText
import dev.aispace.android.ui.hub.SendButton
import dev.aispace.android.ui.hub.StepList
import dev.aispace.android.ui.hub.choiceLabel
import dev.aispace.android.ui.hub.delegationStateColor
import dev.aispace.android.ui.hub.delegationStateText
import dev.aispace.android.ui.hub.sayFate
import dev.aispace.android.ui.theme.AiTheme
import dev.aispace.android.ui.theme.ThemeTokens
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import org.json.JSONObject

/** The topic as the list has it, else as its own route last answered. */
private fun topicOf(desk: OrdersDesk, conv: TopicConversation?, id: Long): TopicView? =
    desk.store.list?.topics?.firstOrNull { it.id == id } ?: conv?.detail?.topic

/** A member of the team by role. */
private fun memberOf(desk: OrdersDesk, role: String): Member? = desk.store.team?.members?.firstOrNull { it.role == role }

/** What Default stands for when a member's turn starts: its team model, else its runtime, else the Space's default. */
@Composable
private fun memberDefault(desk: OrdersDesk, m: Member?): String {
    val options = desk.store.team?.options ?: emptyList()
    val list = desk.store.list
    if (m == null || m.agent == OrdersRules.DIRECTOR_AGENT) {
        val o = list?.directorModel?.let { v -> options.firstOrNull { it.value == v } }
        return o?.let { choiceLabel(it.label, it.unavailable) } ?: list?.directorModel ?: list?.directorRuntime ?: stringResource(R.string.orders_modelDefault)
    }
    val o = m.model?.let { v -> options.firstOrNull { it.value == v } }
    return o?.let { choiceLabel(it.label, it.unavailable) } ?: m.model ?: desk.store.runtimes[m.agent] ?: stringResource(R.string.orders_modelDefault)
}

/** The lead's permission pill: the member's setting on the team, changed there (owner-only). */
@Composable
private fun permPick(desk: OrdersDesk, role: String, current: Permission, name: String, onError: (String?) -> Unit): PermPick {
    val scope = rememberCoroutineScope()
    return PermPick(current, name, readOnly = desk.store.teamRefused || desk.store.team == null || role.isEmpty()) { p ->
        scope.launch {
            try {
                desk.store.saveTeam(JSONObject().put("members", org.json.JSONArray().put(JSONObject().put("role", role).put("permission", p.wire))))
                desk.store.refresh()
                onError(null)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                onError(HubStore.message(e))
            }
        }
    }
}

/** A slash command the box hands to the desk. */
private fun command(desk: OrdersDesk, topic: TopicView?, c: SlashCommand, rest: String?, onRail: () -> Unit, patch: (JSONObject) -> Unit) {
    when (c) {
        SlashCommand.New -> desk.push(OrdersScreen.New())
        SlashCommand.Schedule -> desk.schedule(rest)
        SlashCommand.Board -> desk.home(OrdersView.Board)
        SlashCommand.Settings -> desk.push(OrdersScreen.Settings)
        SlashCommand.Rename -> onRail()
        SlashCommand.Archive -> topic?.let { patch(JSONObject().put("archived", !it.archived)) }
        else -> {}
    }
}

/** Follows [run] while the screen is on show and the app in front; pauses otherwise and when the screen goes. */
@Composable
private fun FollowWhileShown(run: LiveRun, inFront: Boolean, follow: () -> Unit, key: Any?) {
    LaunchedEffect(inFront, key) { if (inFront) follow() else run.pause() }
    DisposableEffect(run) { onDispose { run.pause() } }
}

/** A running turn's elapsed time, ticking each second while shown. */
@Composable
private fun elapsedOf(startedAt: Long?, live: Boolean, inFront: Boolean): String? {
    var now by remember { mutableLongStateOf(System.currentTimeMillis()) }
    LaunchedEffect(live, inFront) {
        while (live && inFront) {
            now = System.currentTimeMillis()
            delay(1000)
        }
    }
    return if (live && startedAt != null) OrdersRules.elapsed(startedAt, now) else null
}

/**
 * A topic's conversation (src/web/orders/OrdersConversation.tsx `TopicCentre`): what it asks, the imported
 * room, the lead's transcript, its running turn followed (steps, approvals and questions, delegations,
 * Stop), the orders not handed to the lead yet, and the box. Details and the orders are in the rail sheet.
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun TopicScreen(desk: OrdersDesk, id: Long) {
    val store = desk.store
    val scope = rememberCoroutineScope()
    val conv = remember(id) { TopicConversation(store.api, scope, id) }
    val topic = topicOf(desk, conv, id)
    val t = AiTheme.tokens
    val lang = Lang.current
    val inFront = rememberInFront()
    var rail by remember { mutableStateOf(false) }
    val focus = androidx.compose.ui.platform.LocalFocusManager.current
    val keyboard = androidx.compose.ui.platform.LocalSoftwareKeyboardController.current
    // The sheet is its own window: a composer that kept focus under it makes the keyboard and the
    // sheet fight over the input (a busy main thread, an ANR on the emulator), so the box lets go first.
    val openRail = {
        focus.clearFocus(force = true)
        keyboard?.hide()
        rail = true
    }
    var boxErr by remember { mutableStateOf<String?>(null) }
    var stopping by remember { mutableStateOf(false) }
    val run = conv.run
    LaunchedEffect(topic?.lastActiveAt, topic?.state, topic?.sessionId, topic?.queued) { topic?.let { conv.load(it) } }
    LaunchedEffect(topic?.id, topic?.lastActiveAt) { topic?.let { store.markSeen(it) } }
    FollowWhileShown(run, inFront, { topic?.let { conv.followRun(it) { store.refreshLater() } } }, listOf(topic?.runId, topic?.state))
    LaunchedEffect(topic?.runId, run.live) { stopping = false }
    if (topic == null) {
        Column(Modifier.fillMaxSize()) {
            OrdersHead(onBack = { desk.back() }) { HeadTitle(stringResource(R.string.orders_topic)) }
            ListNote(conv.error?.let { stringResource(R.string.hub_unavailable, it) } ?: stringResource(R.string.hub_loading))
        }
        LaunchedEffect(id) { if (store.list == null) store.refresh() }
        return
    }
    val lead = OrdersRules.leadOf(topic)
    val leadName = OrdersRules.nameIn(lang, lead).ifEmpty { lead.agent }
    val elapsed = elapsedOf(run.startedAt, run.live, inFront)
    val stopFailed = stringResource(R.string.dlg_stopFailed, "%s")
    val stop: () -> Unit = {
        stopping = true
        scope.launch {
            try {
                run.stop()
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                stopping = false
                boxErr = stopFailed.replace("%s", HubStore.message(e))
            }
        }
    }
    val patch: (JSONObject) -> Unit = { body ->
        scope.launch {
            try {
                store.patchTopic(topic.id, body)
                conv.load(topic, force = true)
                boxErr = null
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                boxErr = HubStore.message(e)
            }
        }
    }
    val waits = run.steps.any { it.kind == ChatStepKind.Approval && it.state == ChatStepState.Waiting }
    Column(Modifier.fillMaxSize()) {
        OrdersHead(onBack = { desk.back() }, actions = {
            IconButton(onClick = openRail) { Icon(Icons.Outlined.Info, contentDescription = stringResource(R.string.orders_info), tint = t.accent) }
        }) {
            if (topic.state != TopicState.Working) StatusGlyph(OrdersRules.topicGlyph(topic.state))
            Column(Modifier.weight(1f, fill = false)) {
                HeadTitle(topic.title)
                Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
                    Text(topicStateText(topic.state), fontSize = 11.sp, color = topicStateColor(topic.state))
                    Text("· $leadName", fontSize = 11.sp, color = t.secondaryText, maxLines = 1)
                    if (lead.permission == Permission.Full) FullMark()
                    if (topic.mode == "plan") Text("· " + stringResource(R.string.orders_mode_plan), fontSize = 11.sp, color = ThemeTokens.link)
                    elapsed?.let { Text("· $it", fontSize = 11.sp, color = t.secondaryText) }
                }
            }
        }
        val detail = conv.detail
        val messages = conv.messages
        val orders = detail?.orders ?: emptyList()
        val history = if (run.live) OrdersRules.historyBeforeRun(messages ?: emptyList(), run.message) else messages ?: emptyList()
        val waiting = orders.filter { it.waiting && !it.queued }
        val steered = OrdersRules.steeredOrders(history, orders, if (run.live) topic.runId else null, if (run.live) run.message else null)
        val fallback = messages != null && history.isEmpty() && !run.live && detail?.transcript == null && orders.any { !it.waiting }
        val known = topic.delegations + (detail?.delegations ?: emptyList())
        val openDelegation: (DelegationView) -> Unit = { desk.push(OrdersScreen.Delegation(topic.id, it.id)) }
        val fetch: suspend (Long) -> DelegationView? = { did -> known.firstOrNull { it.id == did } ?: store.api.delegation(did) }
        val listState = rememberLazyListState()
        LaunchedEffect(history.size, run.steps.size, run.text.length, waiting.size) {
            val n = listState.layoutInfo.totalItemsCount
            if (n > 0) listState.scrollToItem(n - 1)
        }
        LazyColumn(Modifier.weight(1f).fillMaxWidth(), state = listState, contentPadding = PaddingValues(horizontal = 16.dp, vertical = 12.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
            (conv.error ?: run.error)?.let { e -> item { Quiet(stringResource(R.string.hub_unavailable, e), ThemeTokens.danger) } }
            // While the running turn shows its own approval or question card, that card is the question.
            if (topic.asking.isNotEmpty() && !(run.live && waits)) item { Asking(topic.asking) }
            if (messages == null && detail == null) item { Quiet(stringResource(R.string.hub_loading)) }
            detail?.transcript?.let { tr -> item { ImportedView(tr) } }
            history.forEachIndexed { i, m ->
                item(key = "h$i") { HistoryMessage(m, known, fetch, openDelegation) }
                steered.after[i]?.forEach { o -> item(key = "s${o.id}") { PersonBubble(o.text, note = stringResource(R.string.orders_steered)) } }
            }
            if (fallback) {
                orders.filter { !it.waiting }.forEach { o -> item(key = "o${o.id}") { PersonBubble(o.text) } }
                if (topic.summary.isNotBlank()) item { RichText(OrdersStatus.strip(topic.summary), t.text, ThemeTokens.link) }
                item { Quiet(stringResource(R.string.orders_noTranscript)) }
            }
            if (run.live) {
                run.message?.let { msg -> item(key = "run-msg") { UserLine(msg) } }
                steered.live.forEach { o -> item(key = "sl${o.id}") { PersonBubble(o.text, note = stringResource(R.string.orders_steered)) } }
                item(key = "run") {
                    Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                        StepList(
                            run.steps, answer = { rid, allow, answers -> run.answer(rid, allow, answers) },
                            text = OrdersStatus::liveWords, fetchDelegation = fetch, openDelegation = openDelegation,
                        )
                        LiveFoot(if (waits) Glyphish.Needs else Glyphish.Working, stringResource(if (waits) R.string.orders_leadWaits else R.string.orders_leadWorking, leadName), if (waits) "" else OrdersRules.stepLine(run.steps), stopping, stop)
                    }
                }
            } else if (topic.state == TopicState.Working) {
                item { LiveFoot(Glyphish.Working, stringResource(R.string.orders_leadWorking, leadName), "", stopping = false, onStop = null) }
            }
            waiting.forEach { o -> item(key = "w${o.id}") { PersonBubble(o.text, note = stringResource(R.string.orders_waitingFor, leadName)) } }
        }
        val m = memberOf(desk, lead.role)
        val runtime = OrdersRules.leadRuntime(topic.runtime, topic.model, m?.model, lead.agent == OrdersRules.DIRECTOR_AGENT, store.list?.directorRuntime, store.runtimes[lead.agent])
        val feats = OrdersRules.featuresOf(store.list?.capabilities, runtime)
        val options = store.team?.options ?: emptyList()
        val defaultName = if (topic.runtime != null) stringResource(R.string.orders_model_asBefore, topic.runtime) else memberDefault(desk, m)
        boxErr?.let { Quiet(it, ThemeTokens.danger) }
        OrdersComposer(
            ComposerSpec(
                store = store, topic = topic.id, draftKey = "topic:${topic.id}",
                placeholder = stringResource(R.string.orders_followUpTo, leadName),
                lead = lead,
                mode = ModePick(topic.mode, feats.plan) { patch(JSONObject().put("mode", it ?: JSONObject.NULL)) },
                model = if (store.team != null) ModelPick(
                    topic.model, if (topic.runtime != null) options.filter { it.runtime == topic.runtime } else options, defaultName,
                    listOfNotNull(stringResource(R.string.orders_model_nextTurn), topic.runtime?.let { stringResource(R.string.orders_model_oneRuntime, it) }),
                ) { patch(JSONObject().put("model", it ?: JSONObject.NULL)) } else null,
                effort = if (feats.effort) EffortPick(topic.effort) { patch(JSONObject().put("effort", it ?: JSONObject.NULL)) } else null,
                permission = permPick(desk, lead.role, lead.permission, leadName) { boxErr = it },
                running = if (run.live) Running(feats.steer, stopping, stop) else null,
                queued = orders,
                onCommand = { c, rest -> command(desk, topic, c, rest, openRail, patch) },
                onSent = { conv.load(topic, force = true) },
                voiceLanguage = { desk.model.voiceLanguageCode },
            ),
        )
    }
    if (rail) RailSheet(desk, topic, conv, onOpen = { rail = false; openDelegationFromRail(desk, topic, it) }, onPatch = patch) { rail = false }
}

private fun openDelegationFromRail(desk: OrdersDesk, topic: TopicView, d: DelegationView) = desk.push(OrdersScreen.Delegation(topic.id, d.id))

/** What the topic asks the person, on an amber card. */
@Composable
private fun Asking(asking: List<String>) {
    val t = AiTheme.tokens
    val shape = RoundedCornerShape(t.radiusSmall)
    Row(
        Modifier.fillMaxWidth().clip(shape).background(ThemeTokens.warning.copy(alpha = 0.10f)).border(1.dp, ThemeTokens.warning.copy(alpha = 0.4f), shape).padding(12.dp),
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        StatusGlyph(Glyphish.Needs, 16.dp)
        Column(verticalArrangement = Arrangement.spacedBy(6.dp)) { for (a in asking) RichText(a, t.text, ThemeTokens.link) }
    }
}

/** A person's message of the transcript: the stop mark, a delegation's result, or the person's words. */
@Composable
private fun UserLine(text: String, from: String? = null) {
    when {
        OrdersRules.isInterruptMark(text) -> Quiet(stringResource(R.string.orders_stoppedHere))
        DelegationRules.parseResultHeader(text) != null -> dev.aispace.android.ui.hub.DelegationResultCard(text)
        else -> PersonBubble(OrdersRules.personWords(text), from = from)
    }
}

/** One message of the lead's transcript (src/web/orders/OrdersConversation.tsx `HistoryMessageView`). */
@Composable
private fun HistoryMessage(m: ChatStored, known: List<DelegationView>, fetch: suspend (Long) -> DelegationView?, open: (DelegationView) -> Unit) {
    val t = AiTheme.tokens
    if (m.role == "user") return UserLine(m.text ?: "")
    if (m.steps.isEmpty()) {
        val words = OrdersStatus.strip(m.text ?: "")
        if (words.isNotBlank()) dev.aispace.android.ui.hub.MarkdownText(words, t.text)
        return
    }
    Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
        StepList(
            m.steps.map { s -> if (s.kind == ChatStepKind.Delegation && s.delegation == null) s.copy(delegation = known.firstOrNull { it.id == s.delegationId }) else s },
            historic = true, text = OrdersStatus::strip, fetchDelegation = fetch, openDelegation = open,
        )
    }
}

/** An imported room's conversation: read-only, folded. */
@Composable
private fun ImportedView(tr: ImportedTranscript) {
    val t = AiTheme.tokens
    var open by remember { mutableStateOf(false) }
    Column(Modifier.fillMaxWidth().clip(RoundedCornerShape(t.radiusSmall)).background(t.sheetGlass).padding(12.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Text(stringResource(R.string.orders_imported, tr.source, tr.lines.size.toString()), fontSize = 13.sp, fontWeight = FontWeight.SemiBold, color = t.text, modifier = Modifier.clickable { open = !open })
        Text(stringResource(if (tr.given) R.string.orders_importedGiven else R.string.orders_importedNote), fontSize = 12.sp, color = t.secondaryText)
        if (open) for (l in tr.lines) {
            val who = if (l.who == "person") stringResource(R.string.orders_importedPerson) else l.who
            Text("$who · ${Times.parse(l.at)?.let { Times.ago(it) } ?: ""}", fontSize = 11.sp, color = t.secondaryText)
            Text(l.text, fontSize = 13.sp, color = t.text)
        }
    }
}

/** Under a running turn: who works or waits, the latest step, and Stop. */
@Composable
private fun LiveFoot(glyph: Glyphish, words: String, step: String, stopping: Boolean, onStop: (() -> Unit)?) {
    val t = AiTheme.tokens
    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        StatusGlyph(glyph)
        Column(Modifier.weight(1f)) {
            Text(words, fontSize = 13.sp, color = t.secondaryText, maxLines = 1, overflow = TextOverflow.Ellipsis)
            if (step.isNotEmpty()) Text(step, fontSize = 12.sp, color = t.secondaryText.copy(alpha = 0.8f), maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
        if (onStop != null) StopPill(stopping, onStop)
    }
}

@Composable
internal fun StopPill(stopping: Boolean, onStop: () -> Unit) {
    val t = AiTheme.tokens
    val shape = RoundedCornerShape(50)
    Row(
        Modifier.clip(shape).border(1.dp, t.hairline, shape).clickable(enabled = !stopping, onClick = onStop).padding(horizontal = 10.dp, vertical = 5.dp),
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        Icon(Icons.Filled.Stop, contentDescription = null, tint = ThemeTokens.danger, modifier = Modifier.size(12.dp))
        Text(stringResource(if (stopping) R.string.chat_stopping else R.string.orders_stop), fontSize = 12.sp, color = t.text)
    }
}

/**
 * One delegation drawn as the delegate's own conversation (src/web/orders/OrdersConversation.tsx
 * `DelegationCentre`): the brief as the delegator's message, the delegate's transcript, its running
 * turn followed (approvals answered on the delegate's run, Stop stopping the delegation), the added
 * messages and how they fared, the stop, the held result; while it runs a line can be added to it.
 */
@Composable
internal fun DelegationScreen(desk: OrdersDesk, topicId: Long, id: Long) {
    val store = desk.store
    val scope = rememberCoroutineScope()
    val topicConv = remember(topicId) { TopicConversation(store.api, scope, topicId) }
    val topic = topicOf(desk, topicConv, topicId)
    LaunchedEffect(topic?.lastActiveAt, topic?.state) { topic?.let { topicConv.load(it) } }
    val d = topic?.delegations?.firstOrNull { it.id == id } ?: topicConv.detail?.delegations?.firstOrNull { it.id == id }
    val conv = remember(id) { DelegateConversation(store.api, scope, id) }
    val inFront = rememberInFront()
    val t = AiTheme.tokens
    val lang = Lang.current
    val members = store.team?.members ?: emptyList()
    var err by remember { mutableStateOf<String?>(null) }
    var stopping by remember { mutableStateOf(false) }
    val run = conv.run
    FollowWhileShown(run, inFront, { d?.let { conv.load(it) { store.refreshLater() } } }, listOf(d?.state, d?.to?.runId, d?.to?.session))
    if (topic == null || d == null) {
        Column(Modifier.fillMaxSize()) {
            OrdersHead(onBack = { desk.back() }) { HeadTitle(stringResource(R.string.dlg_label, id.toString())) }
            ListNote(stringResource(R.string.dlg_loading))
        }
        return
    }
    val name = OrdersRules.delegateLabel(lang, members, d)
    val lead = OrdersRules.leadOf(topic)
    // Who gave the brief and the added messages: the topic's lead when it delegated, else the Director or the agent.
    val delegator = when (d.fromAgent) {
        lead.agent -> OrdersRules.nameIn(lang, lead).ifEmpty { lead.agent }
        OrdersRules.DIRECTOR_AGENT -> stringResource(R.string.dlg_director)
        else -> d.fromAgent
    }
    val stopFailed = stringResource(R.string.dlg_stopFailed, "%s")
    val stopIt: () -> Unit = {
        stopping = true
        err = null
        scope.launch {
            try {
                store.stopDelegation(d.id)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                stopping = false
                err = stopFailed.replace("%s", HubStore.message(e))
            }
        }
    }
    Column(Modifier.fillMaxSize()) {
        OrdersHead(onBack = { desk.back() }, actions = {
            Text(
                stringResource(R.string.orders_backToTopic), fontSize = 13.sp, color = ThemeTokens.link,
                modifier = Modifier.clip(RoundedCornerShape(6.dp)).clickable { desk.replace(OrdersScreen.Topic(topic.id)) }.padding(horizontal = 10.dp, vertical = 6.dp),
            )
        }) {
            Avatar(name, 26.dp)
            Column(Modifier.weight(1f, fill = false)) {
                Text(topic.title, fontSize = 11.sp, color = t.secondaryText, maxLines = 1, overflow = TextOverflow.Ellipsis)
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    HeadTitle(name, Modifier.weight(1f, fill = false))
                    Text(delegationStateText(d.state), fontSize = 11.sp, color = delegationStateColor(d.state))
                    if (d.permission == Permission.Full) FullMark()
                }
            }
        }
        DelegateThread(store.api, d, conv, name, delegator, stopping, stopIt, err) {
            Column(Modifier.fillMaxWidth().padding(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(stringResource(R.string.orders_delegationEnded), fontSize = 13.sp, color = t.secondaryText)
                Text(
                    stringResource(R.string.orders_backToTopic), fontSize = 14.sp, fontWeight = FontWeight.Medium, color = ThemeTokens.link,
                    modifier = Modifier.clickable { desk.replace(OrdersScreen.Topic(topic.id)) },
                )
            }
        }
    }
}

/**
 * A delegation's conversation under its head, shared by Orders and the agent chat: the delegate's
 * transcript with the brief as the delegator's message, its running turn followed (approvals answered
 * on the delegate's run, Stop stopping the delegation), the added messages and how they fared, the
 * stop, the held result; while it runs a line can be added. [ended] is drawn once it has ended.
 */
@Composable
internal fun ColumnScope.DelegateThread(
    api: dev.aispace.android.core.SpaceApi,
    d: DelegationView,
    conv: DelegateConversation,
    name: String,
    delegator: String,
    stopping: Boolean,
    stopIt: () -> Unit,
    err: String?,
    ended: @Composable () -> Unit,
) {
    val t = AiTheme.tokens
    val run = conv.run
    val all = d.notes.filter { it.kind == "say" }
    val brief = d.notes.firstOrNull { it.kind == "brief" }
    val stop = d.notes.firstOrNull { it.kind == "stop" }
    val result = d.notes.lastOrNull { it.kind == "result" }
    val messages = conv.messages
    val history = if (run.live) OrdersRules.historyBeforeRun(messages ?: emptyList(), run.message) else messages ?: emptyList()
    val steers = if (run.live) run.steps.filter { it.kind == ChatStepKind.Steer }.map { it.text } else emptyList()
    val says = OrdersRules.missingSays(all, history.filter { it.role == "user" }.map { it.text ?: "" } + steers + listOfNotNull(if (run.live) run.message else null))
    val fallback = messages != null && history.isEmpty() && !run.live
    val sayAt = if (run.live) -1 else if (history.lastOrNull()?.role == "ai") history.size - 1 else history.size
    val waits = run.steps.any { it.kind == ChatStepKind.Approval && it.state == ChatStepState.Waiting }
    val addedBy = stringResource(R.string.orders_dlg_addedBy, delegator).trimEnd(' ', '·')
    val you = stringResource(R.string.chat_you)
    val briefFrom = stringResource(R.string.orders_dlg_briefFrom, delegator)
        @Composable
        fun Added() {
            for (n in says) PersonBubble(n.text, note = addedBy, fate = sayFate(n))
        }
        val listState = rememberLazyListState()
        LaunchedEffect(history.size, run.steps.size, run.text.length) {
            val n = listState.layoutInfo.totalItemsCount
            if (n > 0) listState.scrollToItem(n - 1)
        }
        LazyColumn(Modifier.weight(1f).fillMaxWidth(), state = listState, contentPadding = PaddingValues(horizontal = 16.dp, vertical = 12.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
            (err ?: run.error)?.let { e -> item { Quiet(stringResource(R.string.hub_unavailable, e), ThemeTokens.danger) } }
            if (d.asking.isNotEmpty() && !(run.live && waits)) item { Asking(d.asking) }
            if (!d.ended && d.unreachableSince != null) item {
                Quiet(stringResource(R.string.dlg_unreachable, d.to.machine, Times.parse(d.unreachableSince)?.let { Times.ago(it) } ?: d.unreachableSince), ThemeTokens.warning)
            }
            if (messages == null) item { Quiet(stringResource(R.string.hub_loading)) }
            history.forEachIndexed { i, m ->
                if (i == sayAt) item(key = "say-$i") { Column(verticalArrangement = Arrangement.spacedBy(10.dp)) { Added() } }
                item(key = "h$i") {
                    if (m.role == "user") {
                        val b = OrdersRules.parseBrief(m.text ?: "")
                        if (b != null) PersonBubble(b.text, from = briefFrom) else UserLine(m.text ?: "")
                    } else HistoryMessage(m, emptyList(), { did -> api.delegation(did) }, {})
                }
            }
            if (messages != null && !fallback && sayAt == history.size) item(key = "say-end") { Column(verticalArrangement = Arrangement.spacedBy(10.dp)) { Added() } }
            if (fallback) {
                brief?.let { b -> item { PersonBubble(b.text, from = briefFrom) } }
                item { Column(verticalArrangement = Arrangement.spacedBy(10.dp)) { Added() } }
                result?.let { r -> item { dev.aispace.android.ui.hub.MarkdownText(r.text, t.text) } }
                if (conv.unread) item { Quiet(stringResource(R.string.orders_dlg_noTranscript)) }
            }
            if (run.live) {
                run.message?.let { msg ->
                    item(key = "run-msg") {
                        val b = OrdersRules.parseBrief(msg)
                        if (b != null) PersonBubble(b.text, from = briefFrom) else UserLine(msg)
                    }
                }
                item(key = "run-say") { Column(verticalArrangement = Arrangement.spacedBy(10.dp)) { Added() } }
                item(key = "run") {
                    Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                        StepList(
                            run.steps, answer = { rid, allow, answers -> run.answer(rid, allow, answers) },
                            steerBy = { text -> if (all.any { it.text.trim() == text.trim() }) delegator else you },
                        )
                        LiveFoot(if (waits) Glyphish.Needs else Glyphish.Working, stringResource(if (waits) R.string.orders_leadWaits else R.string.orders_leadWorking, name), if (waits) "" else OrdersRules.stepLine(run.steps), stopping, stopIt)
                    }
                }
            } else if (!d.ended) {
                item { LiveFoot(if (d.state == "waiting") Glyphish.Needs else Glyphish.Working, stringResource(if (d.state == "waiting") R.string.orders_leadWaits else R.string.orders_leadWorking, name), "", stopping, stopIt) }
            }
            stop?.let { s ->
                item {
                    val words = stringResource(if (s.reason == "person") R.string.dlg_stoppedByYou else if (s.reason == "delegator") R.string.dlg_stoppedByDelegator else R.string.dlg_stopNote)
                    Quiet(words + if (s.text.isNotEmpty()) " · ${s.text}" else "")
                }
            }
            if (d.delivered == "held") item { Quiet(stringResource(R.string.dlg_held)) }
        }
        if (d.ended) {
            ended()
        } else if (d.to.runId != null) {
            SayBox(run, d.id)
        }
}


/** One line for the delegate, added to its running turn through the run's own steer route. */
@Composable
private fun SayBox(run: LiveRun, key: Long) {
    val t = AiTheme.tokens
    val scope = rememberCoroutineScope()
    var text by remember(key) { mutableStateOf("") }
    var err by remember(key) { mutableStateOf<String?>(null) }
    var busy by remember { mutableStateOf(false) }
    val failed = stringResource(R.string.orders_sayFailed, "%s")
    val unsure = stringResource(R.string.chat_steer_unsure, "%s")
    Column(Modifier.fillMaxWidth()) {
        androidx.compose.material3.HorizontalDivider(color = t.hairline)
        err?.let { Quiet(it, ThemeTokens.danger) }
        Row(Modifier.fillMaxWidth().padding(12.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            val shape = RoundedCornerShape(t.radiusSmall)
            androidx.compose.foundation.text.BasicTextField(
                text, { text = it }, maxLines = 4,
                textStyle = MaterialTheme.typography.bodyLarge.copy(color = t.text), cursorBrush = androidx.compose.ui.graphics.SolidColor(t.accent),
                modifier = Modifier.weight(1f),
                decorationBox = { f ->
                    Box(Modifier.clip(shape).background(t.sheetGlass).border(1.dp, t.hairline, shape).padding(horizontal = 12.dp, vertical = 10.dp)) {
                        if (text.isEmpty()) Text(stringResource(R.string.orders_say), style = MaterialTheme.typography.bodyLarge, color = t.secondaryText)
                        f()
                    }
                },
            )
            SendButton(enabled = text.isNotBlank() && !busy && run.live) {
                val message = text.trim()
                busy = true
                scope.launch {
                    try {
                        run.steer(message)
                        text = ""
                        err = null
                    } catch (e: CancellationException) {
                        throw e
                    } catch (e: Exception) {
                        // Without an answer the line may have reached the delegate: said so, not as a refusal.
                        err = (if (ChatSteer.refused(e)) failed else unsure).replace("%s", HubStore.message(e))
                    } finally {
                        busy = false
                    }
                }
            }
        }
    }
}

/**
 * New order (src/web/orders/OrdersConversation.tsx `NewCentre`): the headline, one sentence, the team as
 * quick To chips, example orders (the last one opens the schedule form), and the box with its pills.
 * The first send opens the order's topic in its place.
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun NewOrderScreen(desk: OrdersDesk, screen: OrdersScreen.New) {
    val store = desk.store
    val t = AiTheme.tokens
    val lang = Lang.current
    var to by remember { mutableStateOf(screen.to ?: "director") }
    var model by remember { mutableStateOf<String?>(null) }
    var mode by remember { mutableStateOf<String?>(null) }
    var effort by remember { mutableStateOf<String?>(null) }
    var prefill by remember { mutableStateOf(screen.text) }
    var draftKey by remember { mutableStateOf("new") }
    var err by remember { mutableStateOf<String?>(null) }
    val members = store.team?.members ?: emptyList()
    val m = members.firstOrNull { it.role == to } ?: members.firstOrNull { it.agent == OrdersRules.DIRECTOR_AGENT }
    val director = m == null || m.agent == OrdersRules.DIRECTOR_AGENT
    val name = m?.let { OrdersRules.nameIn(lang, it) } ?: stringResource(R.string.orders_director)
    val options = store.team?.options ?: emptyList()
    val chosen = options.firstOrNull { it.value == model && it.unavailable == null }?.value
    val runtime = OrdersRules.leadRuntime(chosenModel = chosen, memberModel = m?.model, director = director, directorRuntime = store.list?.directorRuntime, agentRuntime = m?.let { store.runtimes[it.agent] })
    val feats = OrdersRules.featuresOf(store.list?.capabilities, runtime)
    val examples = listOf(R.string.orders_hero_ex1, R.string.orders_hero_ex2, R.string.orders_hero_ex3, R.string.orders_hero_ex4)
    val exampleIcons = listOf(Icons.Outlined.Language, Icons.Outlined.Description, Icons.Outlined.Code, Icons.Outlined.CalendarMonth)
    val exampleWords = examples.map { stringResource(it) }
    Column(Modifier.fillMaxSize()) {
        OrdersHead(onBack = { desk.back() }) { HeadTitle(stringResource(R.string.orders_newOrder)) }
        LazyColumn(Modifier.weight(1f).fillMaxWidth(), contentPadding = PaddingValues(horizontal = 20.dp, vertical = 16.dp), verticalArrangement = Arrangement.spacedBy(14.dp)) {
            item {
                Text(stringResource(R.string.orders_hero_title), style = MaterialTheme.typography.headlineSmall, fontWeight = FontWeight.SemiBold, color = t.text)
                Spacer(Modifier.size(6.dp))
                Text(stringResource(if (store.archived && store.list?.topics?.isEmpty() == true) R.string.orders_emptyArchived else R.string.orders_hero_blurb), fontSize = 14.sp, color = t.secondaryText)
            }
            val quick = members.filter { it.enabled && OrdersRules.machineOf(it.agent).isEmpty() }
            if (quick.size > 1) item {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text(stringResource(R.string.orders_hero_giveTo), fontSize = 12.sp, color = t.secondaryText)
                    FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        for (q in quick) {
                            val on = q.role == (m?.role ?: "director")
                            val qn = OrdersRules.nameIn(lang, q)
                            val shape = RoundedCornerShape(50)
                            Row(
                                Modifier.clip(shape).border(1.dp, if (on) ThemeTokens.link else t.hairline, shape)
                                    .background(if (on) ThemeTokens.link.copy(alpha = 0.10f) else Color.Transparent)
                                    .clickable { to = q.role }.padding(horizontal = 10.dp, vertical = 6.dp),
                                verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp),
                            ) {
                                Avatar(qn, 18.dp)
                                Text(qn, fontSize = 13.sp, color = if (on) ThemeTokens.link else t.text)
                            }
                        }
                    }
                }
            }
            item {
                Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Text(stringResource(R.string.orders_hero_examples), fontSize = 12.sp, color = t.secondaryText)
                    exampleWords.forEachIndexed { i, words ->
                        val shape = RoundedCornerShape(t.radiusSmall)
                        Row(
                            Modifier.fillMaxWidth().clip(shape).background(t.sheetGlass).border(1.dp, t.hairline, shape)
                                .clickable {
                                    if (i == exampleWords.size - 1) desk.schedule(words)
                                    else {
                                        prefill = words
                                        draftKey = "new:${System.nanoTime()}"
                                    }
                                }.padding(horizontal = 12.dp, vertical = 10.dp),
                            verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp),
                        ) {
                            Icon(exampleIcons[i], contentDescription = null, tint = t.secondaryText, modifier = Modifier.size(16.dp))
                            Text(words, fontSize = 13.sp, color = t.text)
                        }
                    }
                }
            }
        }
        err?.let { Quiet(it, ThemeTokens.danger) }
        val permRole = m?.role ?: "director"
        OrdersComposer(
            ComposerSpec(
                store = store, topic = null, draftKey = draftKey,
                placeholder = if (director) stringResource(R.string.orders_placeholder) else stringResource(R.string.orders_placeholderTo, name),
                to = if (members.isNotEmpty()) ToPick(m?.role ?: "director", members) { to = it } else null,
                mode = ModePick(mode, feats.plan) { mode = it },
                model = if (store.team != null) ModelPick(model, options, memberDefault(desk, m), listOf(stringResource(R.string.orders_model_newNote))) { model = it } else null,
                effort = if (feats.effort) EffortPick(effort) { effort = it } else null,
                permission = m?.let { permPick(desk, permRole, it.permission, name) { e -> err = e } },
                onCommand = { c, rest -> command(desk, null, c, rest, {}, {}) },
                onSent = { o -> o.topic?.let { desk.replace(OrdersScreen.Topic(it)) } },
                voiceLanguage = { desk.model.voiceLanguageCode },
                prefill = prefill,
            ),
        )
    }
}

/** A labelled block of the rail. */
@Composable
internal fun RailSection(title: String, content: @Composable ColumnScope.() -> Unit) {
    val t = AiTheme.tokens
    Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Text(title, style = MaterialTheme.typography.labelLarge, color = t.secondaryText)
        content()
    }
}
