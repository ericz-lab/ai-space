package dev.aispace.android.ui.orders

import android.content.Context
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.WindowInsetsSides
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.ime
import androidx.compose.foundation.layout.navigationBars
import androidx.compose.foundation.layout.only
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.union
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.outlined.Edit
import androidx.compose.material.icons.outlined.Search
import androidx.compose.material.icons.outlined.Settings
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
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
import dev.aispace.android.AppModel
import dev.aispace.android.R
import dev.aispace.android.core.Connection
import dev.aispace.android.core.DelegationView
import dev.aispace.android.core.Lang
import dev.aispace.android.core.OrdersRules
import dev.aispace.android.core.SpaceApi
import dev.aispace.android.core.TopicGroup
import dev.aispace.android.core.TopicView
import dev.aispace.android.live.OrdersStore
import dev.aispace.android.live.SchedulesStore
import dev.aispace.android.live.SeenStorage
import dev.aispace.android.ui.hub.LocalHubNav
import dev.aispace.android.ui.hub.Segmented
import dev.aispace.android.ui.hub.Warning
import dev.aispace.android.ui.theme.AiTheme
import dev.aispace.android.ui.theme.ThemeTokens
import kotlinx.coroutines.launch

/** A screen of the desk's stack on a phone: the three columns of the web desk, one at a time. */
internal sealed class OrdersScreen {
    /** The list, on one of its views. */
    data object Home : OrdersScreen()
    data class New(val to: String? = null, val text: String? = null) : OrdersScreen()
    data class Topic(val id: Long) : OrdersScreen()
    data class Delegation(val topic: Long, val id: Long) : OrdersScreen()
    /** A scheduled order's form: an existing one by [id], or a new one from [draft] (a proposal taken to the form). */
    data class ScheduleForm(val id: Long? = null, val draft: SchedulesStore.Draft? = null) : OrdersScreen()
    data object Settings : OrdersScreen()
}

internal enum class OrdersView { Topics, Board, Scheduled }

/** The desk's state shared by its screens: the stores, the stack, the list's view. */
internal class OrdersDesk(val store: OrdersStore, val schedules: SchedulesStore, val model: AppModel) {
    var stack by mutableStateOf(listOf<OrdersScreen>(OrdersScreen.Home))
    var view by mutableStateOf(OrdersView.Topics)
    /** Words for the Scheduled view's "say it" field (`/schedule <words>`, the hero's last example). */
    var schedulePrefill by mutableStateOf<String?>(null)

    fun schedule(words: String?) {
        schedulePrefill = words
        home(OrdersView.Scheduled)
    }

    val top: OrdersScreen get() = stack.last()

    /**
     * The store's read mark when the screen on top came up: only a list read after it can say the
     * topic on show has gone (a read that left before a new topic existed does not have it).
     */
    var shownSince = 0L
        private set

    private fun show(next: List<OrdersScreen>) {
        shownSince = store.readMark()
        stack = next
    }

    fun push(s: OrdersScreen) = show(stack + s)

    /** Replaces the screen on top (a delegation's Back to topic, New order's first send). */
    fun replace(s: OrdersScreen) = show(if (stack.size <= 1) stack + s else stack.dropLast(1) + s)

    fun back(): Boolean {
        if (stack.size <= 1) return false
        show(stack.dropLast(1))
        return true
    }

    fun home(view: OrdersView? = null) {
        show(listOf(OrdersScreen.Home))
        view?.let { this.view = it }
    }
}

/** The seen record of one Space, in the app's preferences. */
private class PrefsSeen(context: Context, private val key: String) : SeenStorage {
    private val prefs = context.getSharedPreferences("orders-seen", Context.MODE_PRIVATE)
    override fun read(): String? = prefs.getString(key, null)
    override fun write(value: String) {
        prefs.edit().putString(key, value).apply()
    }
}

/**
 * Orders, the agent command desk (docs/orders.md#the-command-desk-page-as-built), as a phone's
 * navigation stack: the list (Topics, Board, Scheduled), a topic's conversation, a delegate's
 * conversation, New order, a schedule's form and the settings. While it is on show and the app is
 * in front the list is read every five seconds and running turns are followed; otherwise nothing runs.
 * [open] starts on a screen (a debug launch, a link to an order's topic).
 */
@Composable
internal fun OrdersPage(model: AppModel, connection: Connection, api: SpaceApi, open: String? = null) {
    val scope = rememberCoroutineScope()
    val context = LocalContext.current
    val store = remember(api) { OrdersStore(api, scope, PrefsSeen(context, connection.id.toString())) }
    val schedules = remember(api) { SchedulesStore(api, scope) }
    val desk = remember(store) { OrdersDesk(store, schedules, model) }
    val inFront = rememberInFront()
    val hubNav = LocalHubNav.current
    LaunchedEffect(inFront, store) { if (inFront) store.poll() }
    LaunchedEffect(store) { store.loadTeam() }
    LaunchedEffect(open) {
        when {
            open == null -> {}
            open == "board" -> desk.view = OrdersView.Board
            open == "scheduled" -> desk.view = OrdersView.Scheduled
            open == "new" -> desk.push(OrdersScreen.New())
            open == "settings" -> desk.push(OrdersScreen.Settings)
            open.startsWith("order:") -> open.removePrefix("order:").toLongOrNull()?.let { id ->
                // A link to an order opens its topic, on its waiting delegation when one waits.
                runCatching { store.topicOfOrder(id) }.getOrNull()?.let { t ->
                    if (t.archived) store.showArchived(true)
                    desk.push(OrdersScreen.Topic(t.id))
                    t.delegations.firstOrNull { it.state == "waiting" }?.let { desk.push(OrdersScreen.Delegation(t.id, it.id)) }
                }
            }
            else -> {
                val parts = open.split("/")
                parts[0].toLongOrNull()?.let { desk.push(OrdersScreen.Topic(it)) }
                if (parts.size == 2) parts[1].toLongOrNull()?.let { d -> desk.push(OrdersScreen.Delegation(parts[0].toLong(), d)) }
            }
        }
    }
    BackHandler(enabled = desk.stack.size > 1) { desk.back() }
    // What is open stays open while the list still has it (resolveSelection); a topic that left closes.
    val list = store.list
    LaunchedEffect(list) {
        val topics = list?.topics ?: return@LaunchedEffect
        val top = desk.top
        // A delegation the list no longer nests is still drawn from the topic's own record.
        if (top is OrdersScreen.Topic && OrdersRules.topicGone(topics, top.id, store.listRead, desk.shownSince)) desk.back()
    }

    Box(
        Modifier.fillMaxSize()
            .windowInsetsPadding(WindowInsets.safeDrawing.only(WindowInsetsSides.Top + WindowInsetsSides.Horizontal))
            .windowInsetsPadding(WindowInsets.ime.union(WindowInsets.navigationBars).only(WindowInsetsSides.Bottom)),
    ) {
        when (val top = desk.top) {
            OrdersScreen.Home -> OrdersHome(desk, onClose = { hubNav.close() })
            is OrdersScreen.New -> NewOrderScreen(desk, top)
            is OrdersScreen.Topic -> TopicScreen(desk, top.id)
            is OrdersScreen.Delegation -> DelegationScreen(desk, top.topic, top.id)
            is OrdersScreen.ScheduleForm -> ScheduleFormScreen(desk, top)
            OrdersScreen.Settings -> OrdersSettingsScreen(desk)
        }
    }
}

/** A screen's head (`OrdersHead`): back or close, its title, and its own buttons at the end. */
@Composable
internal fun OrdersHead(onBack: () -> Unit, close: Boolean = false, actions: @Composable () -> Unit = {}, title: @Composable () -> Unit) {
    val t = AiTheme.tokens
    Row(Modifier.fillMaxWidth().heightIn(min = 52.dp).padding(horizontal = 4.dp), verticalAlignment = Alignment.CenterVertically) {
        IconButton(onClick = onBack) {
            Icon(
                if (close) Icons.Filled.Close else Icons.AutoMirrored.Filled.ArrowBack,
                contentDescription = stringResource(if (close) R.string.hub_close else R.string.hub_back), tint = t.accent,
            )
        }
        Row(Modifier.weight(1f), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) { title() }
        actions()
    }
}

@Composable
internal fun HeadTitle(text: String, modifier: Modifier = Modifier) {
    Text(text, style = MaterialTheme.typography.titleMedium, color = AiTheme.tokens.text, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = modifier)
}

/** The list with its views (Topics, Board, Scheduled), New order and Settings. */
@Composable
private fun OrdersHome(desk: OrdersDesk, onClose: () -> Unit) {
    val store = desk.store
    val t = AiTheme.tokens
    Column(Modifier.fillMaxSize()) {
        OrdersHead(onBack = onClose, close = true, actions = {
            IconButton(onClick = { desk.push(OrdersScreen.Settings) }) {
                Icon(Icons.Outlined.Settings, contentDescription = stringResource(R.string.orders_settings), tint = t.accent)
            }
            IconButton(onClick = { desk.push(OrdersScreen.New()) }) {
                Icon(Icons.Outlined.Edit, contentDescription = stringResource(R.string.orders_newOrder), tint = t.accent)
            }
        }) { HeadTitle(stringResource(R.string.orders_title)) }
        Segmented(
            listOf(
                OrdersView.Topics.name to stringResource(R.string.orders_view_topics),
                OrdersView.Board.name to stringResource(R.string.orders_view_board),
                OrdersView.Scheduled.name to stringResource(R.string.orders_view_scheduled),
            ),
            desk.view.name,
        ) { desk.view = OrdersView.valueOf(it) }
        when (desk.view) {
            OrdersView.Topics -> TopicList(desk)
            OrdersView.Board -> BoardView(desk)
            OrdersView.Scheduled -> SchedulesView(desk)
        }
    }
}

/** The topics: search, the open list or the archive, grouped needs you / working / ended. */
@Composable
private fun TopicList(desk: OrdersDesk) {
    val store = desk.store
    val t = AiTheme.tokens
    val lang = Lang.current
    var query by rememberSaveable { mutableStateOf("") }
    var showEarlier by rememberSaveable { mutableStateOf(false) }
    val list = store.list
    val members = store.team?.members ?: emptyList()
    val topics = OrdersRules.searchTopics(list?.topics ?: emptyList(), query)
    val groups = OrdersRules.topicGroups(topics)
    val scope = rememberCoroutineScope()
    LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(bottom = 24.dp)) {
        item(key = "search") {
            val shape = RoundedCornerShape(t.radiusSmall)
            Row(
                Modifier.fillMaxWidth().padding(horizontal = 14.dp, vertical = 4.dp).clip(shape).background(t.sheetGlass).border(1.dp, t.hairline, shape).padding(horizontal = 10.dp, vertical = 9.dp),
                verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Icon(Icons.Outlined.Search, contentDescription = null, tint = t.secondaryText, modifier = Modifier.size(18.dp))
                BasicTextField(
                    query, { query = it }, singleLine = true,
                    textStyle = MaterialTheme.typography.bodyMedium.copy(color = t.text), cursorBrush = SolidColor(t.accent), modifier = Modifier.weight(1f),
                    decorationBox = { f ->
                        Box {
                            if (query.isEmpty()) Text(stringResource(R.string.orders_search), style = MaterialTheme.typography.bodyMedium, color = t.secondaryText)
                            f()
                        }
                    },
                )
                if (query.isNotEmpty()) Icon(Icons.Filled.Close, contentDescription = null, tint = t.secondaryText, modifier = Modifier.size(16.dp).clickable { query = "" })
            }
        }
        item(key = "archive") {
            Segmented(
                listOf("open" to stringResource(R.string.orders_open), "archived" to stringResource(R.string.orders_archived)),
                if (store.archived) "archived" else "open",
            ) { store.showArchived(it == "archived") }
        }
        val sorting = list?.sorting ?: 0
        if (sorting > 0) item(key = "sorting") { ListNote(stringResource(R.string.orders_sorting, sorting.toString()), ThemeTokens.link) }
        store.error?.let { e -> item(key = "error") { Warning(stringResource(R.string.hub_unavailable, e)) } }
        if (list == null && store.error == null) item(key = "loading") { ListNote(stringResource(R.string.hub_loading)) }
        if (list != null && topics.isEmpty()) {
            item(key = "empty") {
                ListNote(
                    when {
                        query.isNotEmpty() -> stringResource(R.string.orders_searchNone)
                        store.archived -> stringResource(R.string.orders_emptyArchived)
                        else -> stringResource(R.string.orders_empty)
                    },
                )
            }
        }
        for ((group, rows) in groups) {
            when (group) {
                TopicGroup.Needs -> topicSection("needs", stringResource0(R.string.orders_group_needsYou), rows, desk, members, lang)
                TopicGroup.Working -> topicSection("working", stringResource0(R.string.orders_working), rows, desk, members, lang)
                TopicGroup.Ended -> {
                    val (today, earlier) = OrdersRules.endedSplit(rows)
                    if (today.isNotEmpty()) topicSection("today", stringResource0(R.string.orders_group_today), today, desk, members, lang)
                    if (earlier.isNotEmpty()) {
                        val fold = earlier.size > OrdersRules.EARLIER_FOLD && !showEarlier && query.isEmpty()
                        topicSection("earlier", stringResource0(R.string.orders_group_earlier), if (fold) earlier.take(OrdersRules.EARLIER_FOLD) else earlier, desk, members, lang)
                        if (earlier.size > OrdersRules.EARLIER_FOLD && query.isEmpty()) {
                            item(key = "fold") {
                                Text(
                                    if (fold) stringResource(R.string.orders_group_showEarlier, (earlier.size - OrdersRules.EARLIER_FOLD).toString()) else stringResource(R.string.orders_group_hideEarlier),
                                    fontSize = 13.sp, color = ThemeTokens.link,
                                    modifier = Modifier.padding(horizontal = 20.dp, vertical = 8.dp).clickable { showEarlier = !showEarlier },
                                )
                            }
                        }
                    }
                }
            }
        }
    }
}

/** A resource read in the list's builder, where a composable cannot be called: the string is resolved by the row. */
private class Words(val id: Int)

private fun stringResource0(id: Int) = Words(id)

private fun LazyListScope.topicSection(key: String, header: Words, rows: List<TopicView>, desk: OrdersDesk, members: List<dev.aispace.android.core.Member>, lang: String) {
    item(key = "h-$key") {
        Text(
            stringResource(header.id), style = MaterialTheme.typography.labelLarge, color = AiTheme.tokens.secondaryText,
            modifier = Modifier.padding(start = 20.dp, end = 20.dp, top = 14.dp, bottom = 4.dp),
        )
    }
    items(rows, key = { "t${it.id}" }) { topic -> TopicRow(desk, topic, members, lang) }
}

/** One topic: its glyph, title, unread mark and time, its line, and its running delegations nested under it. */
@Composable
private fun TopicRow(desk: OrdersDesk, topic: TopicView, members: List<dev.aispace.android.core.Member>, lang: String) {
    val t = AiTheme.tokens
    val unread = desk.store.isUnread(topic)
    val (kind, line) = OrdersRules.topicLine(topic, lang, members)
    Column(Modifier.fillMaxWidth().clickable { desk.push(OrdersScreen.Topic(topic.id)) }.padding(horizontal = 16.dp, vertical = 9.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            StatusGlyph(OrdersRules.topicGlyph(topic.state))
            Text(
                topic.title, fontSize = 15.sp, fontWeight = if (unread) FontWeight.SemiBold else FontWeight.Normal, color = t.text,
                maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f),
            )
            if (unread) Box(Modifier.size(8.dp).clip(CircleShape).background(ThemeTokens.link))
            Text(OrdersRules.shortAgo(topic.lastActiveAt, lang), fontSize = 12.sp, color = t.secondaryText)
        }
        if (line.isNotEmpty()) {
            Text(
                line, fontSize = 13.sp, maxLines = 2, overflow = TextOverflow.Ellipsis,
                color = when (kind) {
                    OrdersRules.LineKind.Asking -> ThemeTokens.warning
                    OrdersRules.LineKind.Working -> ThemeTokens.link
                    OrdersRules.LineKind.Ended -> t.secondaryText
                },
                modifier = Modifier.padding(start = 24.dp, top = 2.dp),
            )
        }
        for (d in OrdersRules.runningDelegations(topic)) {
            DelegationRow(d, members, lang) { desk.push(OrdersScreen.Topic(topic.id)); desk.push(OrdersScreen.Delegation(topic.id, d.id)) }
        }
    }
    HorizontalDivider(Modifier.padding(start = 40.dp), color = t.hairline)
}

@Composable
private fun DelegationRow(d: DelegationView, members: List<dev.aispace.android.core.Member>, lang: String, onClick: () -> Unit) {
    val t = AiTheme.tokens
    Row(
        Modifier.fillMaxWidth().padding(start = 22.dp, top = 4.dp).clip(RoundedCornerShape(6.dp)).clickable(onClick = onClick).padding(vertical = 4.dp, horizontal = 2.dp),
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Text("↳", fontSize = 13.sp, color = t.secondaryText)
        StatusGlyph(OrdersRules.delegationGlyph(d.state), 12.dp)
        Text(OrdersRules.delegateLabel(lang, members, d), fontSize = 13.sp, color = t.text, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f, fill = false))
        if (d.to.machine.isNotEmpty()) Text(stringResource(R.string.dlg_onMachine, d.to.machine), fontSize = 11.sp, color = t.secondaryText)
        Text(dev.aispace.android.ui.hub.delegationStateText(d.state), fontSize = 11.sp, color = dev.aispace.android.ui.hub.delegationStateColor(d.state))
    }
}

@Composable
internal fun ListNote(text: String, color: androidx.compose.ui.graphics.Color = AiTheme.tokens.secondaryText) {
    Text(text, fontSize = 13.sp, color = color, modifier = Modifier.fillMaxWidth().padding(horizontal = 20.dp, vertical = 12.dp))
}

/** A small space between rows. */
@Composable
internal fun Gap(h: Int = 8) = Spacer(Modifier.height(h.dp).width(1.dp))
