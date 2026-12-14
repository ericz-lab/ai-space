package dev.aispace.android.ui.orders

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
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
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.aispace.android.R
import dev.aispace.android.core.BoardCard
import dev.aispace.android.core.BoardColumn
import dev.aispace.android.core.Glyphish
import dev.aispace.android.core.Lang
import dev.aispace.android.core.OrdersRules
import dev.aispace.android.live.LiveRun
import dev.aispace.android.live.agentPath
import dev.aispace.android.ui.hub.delegationStateText
import dev.aispace.android.ui.theme.AiTheme
import dev.aispace.android.ui.theme.ThemeTokens
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/**
 * The board (src/web/orders/OrdersBoard.tsx) fitted to a phone: the counts, the team as a strip that scrolls
 * sideways (a tap gives a member a new order), then Needs you, Working and Done (24 h) one under the
 * other. The first eight working cards follow their runs for their latest step while the board is on show.
 */
@Composable
internal fun BoardView(desk: OrdersDesk) {
    val store = desk.store
    val t = AiTheme.tokens
    val lang = Lang.current
    val list = store.list
    var now by remember { mutableLongStateOf(System.currentTimeMillis()) }
    val inFront = rememberInFront()
    LaunchedEffect(inFront) {
        while (inFront) {
            now = System.currentTimeMillis()
            delay(1000)
        }
    }
    val cards = OrdersRules.boardCards(list?.topics ?: emptyList(), java.time.Instant.ofEpochMilli(now))
    val live = OrdersRules.liveKeys(cards)
    val members = store.team?.members?.filter { it.enabled } ?: emptyList()
    val needs = cards[BoardColumn.Needs]?.size ?: 0
    val working = cards[BoardColumn.Working]?.size ?: 0
    val done = cards[BoardColumn.Done]?.size ?: 0
    LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(bottom = 24.dp)) {
        item { ListNote(stringResource(R.string.orders_board_counts, needs.toString(), working.toString(), done.toString())) }
        if (members.isNotEmpty()) item {
            LazyRow(contentPadding = PaddingValues(horizontal = 14.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                items(members, key = { it.role }) { m ->
                    val machine = OrdersRules.machineOf(m.agent)
                    val (state, n) = OrdersRules.memberState(m.agent, cards)
                    val name = OrdersRules.nameIn(lang, m)
                    val label = when (state) {
                        Glyphish.Needs -> stringResource(R.string.orders_board_memberNeeds)
                        Glyphish.Working -> stringResource(R.string.orders_board_memberWorking, n.toString())
                        else -> stringResource(R.string.orders_idle)
                    }
                    val shape = RoundedCornerShape(t.radiusSmall)
                    Row(
                        Modifier.clip(shape).background(t.sheetGlass).border(1.dp, if (state == Glyphish.Needs) ThemeTokens.warning.copy(alpha = 0.5f) else t.hairline, shape)
                            .clickable(enabled = machine.isEmpty()) { desk.push(OrdersScreen.New(to = m.role)) }
                            .alpha(if (machine.isEmpty()) 1f else 0.6f).padding(horizontal = 10.dp, vertical = 8.dp),
                        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Avatar(name, 26.dp)
                        Column {
                            Text(name, fontSize = 13.sp, fontWeight = FontWeight.SemiBold, color = t.text, maxLines = 1)
                            Text((if (machine.isNotEmpty()) "$machine · " else "") + label, fontSize = 11.sp, color = t.secondaryText, maxLines = 1)
                        }
                        StatusGlyph(state, 12.dp)
                    }
                }
            }
        }
        if (list == null) item { ListNote(stringResource(R.string.hub_loading)) }
        else if (needs + working + done == 0) {
            item { ListNote(stringResource(R.string.orders_board_empty)) }
            item {
                Text(
                    stringResource(R.string.orders_newOrder), fontSize = 14.sp, fontWeight = FontWeight.Medium, color = ThemeTokens.link,
                    modifier = Modifier.padding(horizontal = 20.dp).clickable { desk.push(OrdersScreen.New()) },
                )
            }
        } else {
            for (c in BoardColumn.entries) {
                val rows = cards[c] ?: emptyList()
                item(key = "col-$c") {
                    Row(Modifier.padding(start = 20.dp, end = 20.dp, top = 16.dp, bottom = 6.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        StatusGlyph(when (c) { BoardColumn.Needs -> Glyphish.Needs; BoardColumn.Working -> Glyphish.Working; BoardColumn.Done -> Glyphish.Done })
                        Text(stringResource(columnTitle(c)), style = MaterialTheme.typography.labelLarge, color = t.secondaryText)
                        Text(rows.size.toString(), fontSize = 12.sp, color = t.secondaryText)
                    }
                }
                if (rows.isEmpty()) item(key = "none-$c") { ListNote(stringResource(columnNone(c))) }
                items(rows, key = { it.key }) { card -> WorkCardView(desk, card, card.key in live && inFront, now) }
            }
        }
    }
}

private fun columnTitle(c: BoardColumn) = when (c) {
    BoardColumn.Needs -> R.string.orders_board_needs
    BoardColumn.Working -> R.string.orders_board_working
    BoardColumn.Done -> R.string.orders_board_done
}

private fun columnNone(c: BoardColumn) = when (c) {
    BoardColumn.Needs -> R.string.orders_board_noneNeeds
    BoardColumn.Working -> R.string.orders_board_noneWorking
    BoardColumn.Done -> R.string.orders_board_noneDone
}

/** One unit of work: who, the topic, its state and time, one line of what it does, asks or gave; Stop (asked first) while it runs. */
@Composable
private fun WorkCardView(desk: OrdersDesk, card: BoardCard, live: Boolean, now: Long) {
    val store = desk.store
    val t = AiTheme.tokens
    val lang = Lang.current
    val scope = rememberCoroutineScope()
    val members = store.team?.members ?: emptyList()
    val d = card.delegation
    val tp = card.topic
    val lead = OrdersRules.leadOf(tp)
    val base = if (d != null) agentPath(d.to.agent, d.to.machine) else agentPath(lead.agent)
    val runId = if (d != null) d.to.runId else tp.runId
    val running = card.column == BoardColumn.Working
    val run = remember(card.key) { LiveRun(store.api, scope) }
    // Following only the live cards; the others still know their run, for Stop.
    LaunchedEffect(live, runId, running) { run.follow(base, runId, live && running) { store.refreshLater() } }
    DisposableEffect(run) { onDispose { run.pause() } }
    val who = if (d != null) OrdersRules.delegateLabel(lang, members, d) else OrdersRules.nameIn(lang, lead).ifEmpty { lead.agent }
    val glyph = if (d != null) OrdersRules.delegationGlyph(d.state) else OrdersRules.topicGlyph(tp.state)
    val stateWords = if (d != null) delegationStateText(d.state) else topicStateText(tp.state)
    val line = when (card.column) {
        BoardColumn.Needs -> OrdersRules.plainWords(if (d != null) d.asking.firstOrNull() ?: "" else tp.asking.firstOrNull() ?: OrdersRules.firstWords(tp.summary))
        BoardColumn.Working -> if (live) OrdersRules.stepLine(run.steps) else ""
        BoardColumn.Done -> if (d != null) OrdersRules.resultLine(d) else OrdersRules.firstWords(dev.aispace.android.core.OrdersStatus.strip(tp.summary))
    }
    var asking by remember { mutableStateOf(false) }
    val shape = RoundedCornerShape(t.radiusSmall)
    Column(
        Modifier.fillMaxWidth().padding(horizontal = 14.dp, vertical = 4.dp).clip(shape).background(t.sheetGlass)
            .border(1.dp, if (card.column == BoardColumn.Needs) ThemeTokens.warning.copy(alpha = 0.45f) else t.hairline, shape)
            .clickable {
                if (d == null) desk.push(OrdersScreen.Topic(tp.id)) else {
                    desk.push(OrdersScreen.Topic(tp.id))
                    desk.push(OrdersScreen.Delegation(tp.id, d.id))
                }
            }.padding(12.dp),
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Avatar(who, 20.dp)
            Row(Modifier.weight(1f), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(who, fontSize = 13.sp, fontWeight = FontWeight.SemiBold, color = t.text, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f, fill = false))
                if (d != null && d.to.machine.isNotEmpty()) Text(d.to.machine, fontSize = 11.sp, color = t.secondaryText)
            }
            Text(
                if (running && run.live && run.startedAt != null) OrdersRules.elapsed(run.startedAt!!, now) else OrdersRules.shortAgo(card.at, lang, java.time.Instant.ofEpochMilli(now)),
                fontSize = 11.sp, color = t.secondaryText,
            )
        }
        Text(tp.title, fontSize = 14.sp, color = t.text, maxLines = 2, overflow = TextOverflow.Ellipsis)
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            StatusGlyph(glyph, 12.dp)
            Text(stateWords, fontSize = 12.sp, color = t.secondaryText)
            Spacer(Modifier.weight(1f))
            if (running && (d != null || runId != null)) {
                if (asking) {
                    Text(
                        stringResource(R.string.orders_board_stopAsk), fontSize = 12.sp, fontWeight = FontWeight.Medium, color = ThemeTokens.danger,
                        modifier = Modifier.clip(RoundedCornerShape(6.dp)).clickable {
                            asking = false
                            scope.launch {
                                try {
                                    if (d != null) store.stopDelegation(d.id) else run.stop().also { store.refreshLater() }
                                } catch (e: CancellationException) {
                                    throw e
                                } catch (_: Exception) {
                                    store.refreshLater()
                                }
                            }
                        }.padding(horizontal = 6.dp, vertical = 2.dp),
                    )
                    Spacer(Modifier.width(4.dp))
                    Text(stringResource(R.string.hub_cancel), fontSize = 12.sp, color = t.secondaryText, modifier = Modifier.clickable { asking = false }.padding(horizontal = 4.dp, vertical = 2.dp))
                } else {
                    StopPill(false) { asking = true }
                }
            }
        }
        if (line.isNotEmpty()) {
            Text(
                line, fontSize = 12.sp, maxLines = 2, overflow = TextOverflow.Ellipsis,
                color = if (card.column == BoardColumn.Needs) ThemeTokens.warning else t.secondaryText,
            )
        }
    }
    Spacer(Modifier.size(2.dp))
}
