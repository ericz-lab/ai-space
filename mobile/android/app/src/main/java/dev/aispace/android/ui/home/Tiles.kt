@file:OptIn(androidx.compose.foundation.layout.ExperimentalLayoutApi::class, androidx.compose.foundation.ExperimentalFoundationApi::class)

package dev.aispace.android.ui.home

import androidx.compose.foundation.ExperimentalFoundationApi
import kotlin.math.min
import dev.aispace.android.core.AgentRing
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.lerp
import androidx.compose.ui.graphics.drawscope.rotate
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.PathEffect
import androidx.compose.ui.graphics.Brush
import androidx.compose.foundation.Canvas
import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.foundation.clickable
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.geometry.Rect
import androidx.compose.foundation.layout.ime
import androidx.compose.ui.unit.IntSize
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.foundation.layout.isImeVisible
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.relocation.bringIntoViewRequester
import androidx.compose.foundation.relocation.BringIntoViewRequester
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.filled.ArrowUpward
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.ImeAction
import dev.aispace.android.core.BlockChange
import dev.aispace.android.core.WidgetAction
import dev.aispace.android.core.WidgetAnswer
import dev.aispace.android.core.WidgetBlock
import dev.aispace.android.core.WidgetInteract
import dev.aispace.android.core.WidgetViewChoice
import dev.aispace.android.core.WidgetViewDef
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.defaultMinSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowRight
import androidx.compose.material.icons.filled.Pause
import androidx.compose.material.icons.filled.Person
import androidx.compose.material.icons.filled.WifiOff
import androidx.compose.material.icons.outlined.Bolt
import androidx.compose.material.icons.outlined.CropSquare
import androidx.compose.material.icons.outlined.Storefront
import androidx.compose.material.icons.outlined.ErrorOutline
import androidx.compose.material.icons.outlined.DesktopWindows
import androidx.compose.material.icons.outlined.GridView
import androidx.compose.material.icons.outlined.Inbox
import androidx.compose.material.icons.outlined.Terminal
import androidx.compose.material.icons.outlined.Widgets
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Shadow
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import dev.aispace.android.R
import dev.aispace.android.core.CatalogWidget
import dev.aispace.android.core.CatalogueEntry
import dev.aispace.android.core.EntryKind
import dev.aispace.android.core.Lang
import dev.aispace.android.core.PeerStatus
import dev.aispace.android.core.Reach
import dev.aispace.android.core.Times
import dev.aispace.android.core.WidgetLayout
import dev.aispace.android.live.IconImages
import dev.aispace.android.ui.common.EntryIcon
import dev.aispace.android.ui.theme.AiTheme
import dev.aispace.android.ui.theme.ThemeTokens
import dev.aispace.android.ui.theme.borderlessGlass

/** The symbol an entry shows while its icon loads: a person for an agent, the page's own for a built-in, a tile for anything else. */
internal fun fallbackIcon(entry: CatalogueEntry): ImageVector = if (entry.kind == EntryKind.builtin) {
    when (entry.ref) {
        "inbox" -> Icons.Outlined.Inbox
        "terminal" -> Icons.Outlined.Terminal
        "desktop" -> Icons.Outlined.DesktopWindows
        "store" -> Icons.Outlined.Storefront
        "shortcuts" -> Icons.Outlined.Bolt
        else -> Icons.Outlined.GridView
    }
} else {
    fallbackIcon(entry.kind)
}

internal fun fallbackIcon(kind: EntryKind): ImageVector = when (kind) {
    EntryKind.agent -> Icons.Filled.Person
    EntryKind.widget -> Icons.Outlined.Widgets
    EntryKind.app -> Icons.Outlined.CropSquare
    EntryKind.builtin -> Icons.Outlined.GridView
}

/**
 * An agent's state around its avatar (src/web/styles.css `.tile.agent.working`): a luminous arc of the
 * accent orbiting it while a turn runs, a still dashed amber ring while a turn waits on the person.
 * Both are pulled toward the text so they stand off the page in every preset and mode; under the
 * system's "remove animations" the arc stands still. Drawn behind the icon, 7 dp outside it, taking
 * no layout.
 */
@Composable
private fun AgentRingView(ring: AgentRing, modifier: Modifier) {
    val t = AiTheme.tokens
    val ringColor = lerp(t.accent, t.text, if (t.dark) 0.45f else 0.25f)
    val waitColor = lerp(ThemeTokens.warning, t.text, if (t.dark) 0.3f else 0.5f)
    val still = LocalContext.current.let { ctx ->
        remember { android.provider.Settings.Global.getFloat(ctx.contentResolver, android.provider.Settings.Global.ANIMATOR_DURATION_SCALE, 1f) == 0f }
    }
    val angle = if (ring == AgentRing.working && !still) {
        val spin = rememberInfiniteTransition(label = "orbit")
        spin.animateFloat(0f, 360f, infiniteRepeatable(tween(1800, easing = LinearEasing)), label = "angle").value
    } else {
        0f
    }
    Canvas(modifier.clearAndSetSemantics {}) {
        val outset = 7.dp.toPx()
        val stroke = if (ring == AgentRing.working) 2.5.dp.toPx() else 2.dp.toPx()
        val d = min(size.width, size.height) + 2 * outset - stroke
        val topLeft = Offset((size.width - d) / 2, (size.height - d) / 2)
        if (ring == AgentRing.waiting) {
            drawArc(
                waitColor, 0f, 360f, useCenter = false, topLeft = topLeft, size = Size(d, d),
                style = Stroke(stroke, pathEffect = PathEffect.dashPathEffect(floatArrayOf(5.dp.toPx(), 4.dp.toPx()))),
            )
        } else {
            // A tail that fades in over 42% of the turn up to a bright head, as the panel's conic gradient.
            rotate(angle) {
                drawArc(
                    Brush.sweepGradient(0f to Color.Transparent, 0.55f to Color.Transparent, 0.97f to ringColor, 1f to Color.Transparent, center = center),
                    0f, 360f, useCenter = false, topLeft = topLeft, size = Size(d, d), style = Stroke(stroke, cap = StrokeCap.Round),
                )
            }
        }
    }
}

/**
 * An app or agent on Home or a screen: its icon (an app's a rounded square, an agent's a circle), its
 * name, and under it the peer it lives on or why it will not answer. Only what is wrong is marked.
 */
@OptIn(ExperimentalFoundationApi::class)
@Composable
internal fun EntryTile(
    entry: CatalogueEntry,
    icons: IconImages,
    @Suppress("UNUSED_PARAMETER") peer: PeerStatus?,
    onClick: () -> Unit,
    onLongClick: () -> Unit,
    modifier: Modifier = Modifier,
    /** A count over the icon (the App Store's updates), with what it counts for TalkBack. */
    badge: Pair<Int, String>? = null,
    /** An agent's state as a ring around its avatar (docs/panel.md#agent-state), also in its name. */
    ring: AgentRing? = null,
) {
    val t = AiTheme.tokens
    val name = entry.displayTitle()
    val title = when (ring) {
        AgentRing.working -> stringResource(R.string.tile_agent_working, name)
        AgentRing.waiting -> stringResource(R.string.tile_agent_waiting, name)
        null -> name
    }
    val note = tileNote(entry)
    val state = listOfNotNull(tileState(entry, note).takeIf { it.isNotEmpty() }, badge?.second).joinToString(", ")
    val dimmed = entry.reach == Reach.peerOffline || entry.reach == Reach.paused
    // Over the dark versions of drawn artwork a name gets an edge in the ground colour to stay
    // readable; the light versions are pale enough for the text colour alone (design-guidelines.md
    // section 3).
    val edge = if (t.preset.backdrop != null && t.dark) {
        Shadow(color = t.ground.copy(alpha = 0.9f), offset = Offset.Zero, blurRadius = with(LocalDensity.current) { 2.dp.toPx() })
    } else {
        null
    }
    Column(
        modifier
            .fillMaxWidth()
            .combinedClickable(onLongClick = onLongClick, onClick = onClick)
            .clearAndSetSemantics {
                contentDescription = title
                if (state.isNotEmpty()) stateDescription = state
                role = Role.Button
            },
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Box {
            if (ring != null) AgentRingView(ring, Modifier.matchParentSize())
            EntryIcon(
                entry.icon, fallbackIcon(entry), icons,
                modifier = Modifier.alpha(if (dimmed) 0.5f else 1f),
                isRound = entry.kind == EntryKind.agent,
            )
            TileBadge(entry.reach, Modifier.align(Alignment.TopEnd).offset(x = 4.dp, y = (-4).dp))
            if (badge != null && badge.first > 0) CountBadge(badge.first, Modifier.align(Alignment.TopEnd).offset(x = 6.dp, y = (-6).dp))
        }
        Text(
            name,
            style = HomeType.caption.copy(shadow = edge),
            fontWeight = FontWeight.Medium,
            color = t.text,
            textAlign = TextAlign.Center,
            maxLines = 2,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.fillMaxWidth(),
        )
        if (note != null) {
            Text(note, style = HomeType.caption2, color = t.secondaryText, maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
    }
}

/** The line under the title: the peer the entry lives on, or why it will not answer. */
@Composable
private fun tileNote(entry: CatalogueEntry): String? = when (entry.reach) {
    Reach.down -> stringResource(R.string.home_not_answering)
    Reach.paused -> stringResource(R.string.home_paused)
    Reach.peerOffline -> entry.peer?.let { stringResource(R.string.home_peer_offline, it) } ?: stringResource(R.string.home_offline)
    else -> entry.peer
}

@Composable
private fun tileState(entry: CatalogueEntry, note: String?): String = when (entry.reach) {
    Reach.up -> stringResource(R.string.home_running)
    Reach.unknown, Reach.link -> entry.peer ?: ""
    else -> note ?: ""
}

/** Only what is wrong is marked: a tile without a badge is one that answers. */
@Composable
private fun TileBadge(reach: Reach, modifier: Modifier) {
    val t = AiTheme.tokens
    when (reach) {
        Reach.down -> Box(
            modifier.size(12.dp).background(ThemeTokens.danger, CircleShape).border(2.dp, t.solid, CircleShape),
        )
        Reach.peerOffline -> BadgeSymbol(Icons.Filled.WifiOff, modifier)
        Reach.paused -> BadgeSymbol(Icons.Filled.Pause, modifier)
        else -> {}
    }
}

/** A number on a tile's corner, as the panel's tile badge. */
@Composable
private fun CountBadge(n: Int, modifier: Modifier) {
    val t = AiTheme.tokens
    Box(
        modifier.defaultMinSize(minWidth = 20.dp, minHeight = 20.dp).background(ThemeTokens.danger, CircleShape).border(2.dp, t.solid, CircleShape)
            .padding(horizontal = 5.dp),
        contentAlignment = Alignment.Center,
    ) {
        Text(if (n > 99) "99+" else n.toString(), color = Color.White, style = HomeType.caption2, fontWeight = FontWeight.Bold, maxLines = 1)
    }
}

@Composable
private fun BadgeSymbol(symbol: ImageVector, modifier: Modifier) {
    val t = AiTheme.tokens
    Box(
        modifier.size(18.dp).background(Color.Gray, CircleShape).border(2.dp, t.solid, CircleShape),
        contentAlignment = Alignment.Center,
    ) {
        Icon(symbol, contentDescription = null, tint = Color.White, modifier = Modifier.size(10.dp))
    }
}

/** What a widget card writes back with (docs/app-spec.md#views-copy-and-actions); absent, its controls are inert. */
internal class WidgetWrites(
    val views: WidgetViewChoice,
    /** `POST …/action` (action id, value) or `…/refresh`; the caller puts the fresh card in place. */
    val post: suspend (widget: CatalogWidget, what: String, action: String?, value: String?) -> WidgetAnswer,
)

/** A card's question before an action with `confirm`, answered in the card. */
private class Asking(val text: String, val label: String, val answer: CompletableDeferred<Boolean>)

/**
 * A widget of the Space as a card: its state card when the app sends blocks, its latest rows
 * otherwise, as the Space last read them from the app. A widget drawn by the app itself (an embedded
 * page) opens in the app's page instead. A long press anywhere on the card brings up [menu], which is
 * anchored under the card's header.
 *
 * As the panel's card (src/web/Tiles.tsx `Widget`): a switch between the payload's views (the choice
 * kept per widget), its time in the head reading the source again, write-back controls on blocks and
 * in a footer (one action at a time, a `confirm` asked in the card, a check ticked while on its way
 * and rolled back when it fails, the app's message or the error in a line at the bottom), and the
 * values that changed since the last payload marked for a moment. A peer's card has no write-back.
 */
@OptIn(ExperimentalFoundationApi::class)
@Composable
internal fun WidgetCard(
    widget: CatalogWidget,
    icons: IconImages,
    /** Opens a row's link, or the widget's own page for null. */
    open: (String?) -> Unit,
    onLongPress: () -> Unit,
    modifier: Modifier = Modifier,
    writes: WidgetWrites? = null,
    menu: @Composable () -> Unit = {},
) {
    val t = AiTheme.tokens
    val lang = Lang.current
    val scope = rememberCoroutineScope()
    val longPress by rememberUpdatedState(onLongPress)
    val acts = widget.peer == null
    val actLive = acts && writes != null && widget.ok != false

    val views = widget.cardViews
    var viewId by remember(widget.id) { mutableStateOf(views?.let { v -> writes?.views?.load(widget.id, v.map { it.id }) ?: v.first().id }) }
    val view = views?.let { v -> v.firstOrNull { it.id == viewId } ?: v.first() }
    val blocks = view?.blocks ?: widget.blocks
    val viewKey = view?.id ?: ""

    // A value that changed between two payloads of the same view is marked once; not on first show.
    var prev by remember(widget.id) { mutableStateOf<Pair<String, List<WidgetBlock>?>?>(null) }
    var marks by remember(widget.id) { mutableStateOf<Pair<String, List<BlockChange?>>?>(null) }
    LaunchedEffect(blocks, viewKey) {
        val p = prev
        prev = viewKey to blocks
        if (p == null || p.first != viewKey || blocks == null || p.second == null || p.second == blocks) return@LaunchedEffect
        val m = WidgetInteract.blockChanges(p.second, blocks)
        if (m.any { it != null }) {
            marks = viewKey to m
            delay(1300)
            marks = null
        }
    }

    var busy by remember(widget.id) { mutableStateOf<String?>(null) }
    var ticked by remember(widget.id) { mutableStateOf(emptySet<String>()) }
    var msg by remember(widget.id) { mutableStateOf<Pair<Boolean, String>?>(null) }
    var asking by remember(widget.id) { mutableStateOf<Asking?>(null) }
    var refreshing by remember(widget.id) { mutableStateOf(false) }
    var draft by remember(widget.id) { mutableStateOf("") }
    LaunchedEffect(msg) {
        val m = msg ?: return@LaunchedEffect
        delay(if (m.first) 6000 else 4000)
        msg = null
    }
    val failedText = stringResource(R.string.widget_action_failed, "%s")
    val goneText = stringResource(R.string.widget_action_gone)
    // The card as it is now: it may be read again while a confirm is asked.
    val current by rememberUpdatedState(widget)
    fun fail(error: String) { msg = true to failedText.replace("%s", error) }
    suspend fun run(a: WidgetAction, value: String? = null): Boolean {
        if (!actLive || busy != null) return false
        msg = null
        a.confirm?.let { c ->
            val q = Asking(c.text(lang), a.label.text(lang), CompletableDeferred())
            asking = q
            val ok = q.answer.await()
            asking = null
            if (!ok) return false
        }
        // Only an action the card as it is now declares is sent.
        if (!WidgetInteract.stillOffered(current, a)) {
            msg = true to goneText
            return false
        }
        if (a.kind == WidgetAction.Kind.check) ticked = ticked + a.id
        busy = a.id
        val r = try {
            writes!!.post(current, "action", a.id, value)
        } finally {
            busy = null
            if (a.kind == WidgetAction.Kind.check) ticked = ticked - a.id
        }
        return when (r) {
            is WidgetAnswer.Failed -> {
                fail(r.error)
                false
            }
            is WidgetAnswer.Ok -> {
                r.message?.text(lang)?.take(200)?.takeIf { it.isNotEmpty() }?.let { msg = false to it }
                true
            }
        }
    }
    val ctx = BlockCtx(acts, actLive, busy, ticked) { a -> scope.launch { run(a) } }
    val cardActs = widget.cardActions
    val input = cardActs.firstOrNull { it.kind == WidgetAction.Kind.input }
    val buttons = cardActs.filter { it.kind == WidgetAction.Kind.button }

    Column(
        modifier
            .fillMaxWidth()
            .alpha(if (widget.stale == true) 0.6f else 1f)
            .borderlessGlass(neutral = true)
            // The parts of the card that are not buttons take the long press too.
            .pointerInput(Unit) { detectTapGestures(onLongPress = { longPress() }) },
    ) {
        Box {
            Row(
                Modifier
                    .fillMaxWidth()
                    .combinedClickable(onLongClick = onLongPress, onClick = { open(null) })
                    .padding(start = 16.dp, end = 16.dp, top = 14.dp, bottom = 4.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                EntryIcon(widget.icon, Icons.Outlined.Widgets, icons, size = 28.dp)
                Row(
                    Modifier.weight(1f),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    Text(
                        Lang.pick(widget.title, widget.i18n, Lang.title), style = HomeType.subheadline, fontWeight = FontWeight.Medium,
                        color = t.secondaryText, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f, fill = false),
                    )
                    widget.peer?.let { Text(it, style = HomeType.caption, color = t.secondaryText, maxLines = 1) }
                }
                if (widget.ok != false) widget.asOf?.let { asOf -> AsOf(asOf, widget.staleAfterMs, refreshing, live = actLive) {
                    if (!refreshing) scope.launch {
                        refreshing = true
                        val r = try { writes!!.post(widget, "refresh", null, null) } finally { refreshing = false }
                        if (r is WidgetAnswer.Failed) fail(r.error)
                    }
                } }
                Icon(
                    Icons.AutoMirrored.Filled.KeyboardArrowRight, contentDescription = null,
                    tint = t.secondaryText.copy(alpha = 0.5f), modifier = Modifier.size(18.dp),
                )
            }
            menu()
        }
        if (views != null && view != null && widget.kind != "embed") {
            ViewSwitch(views, view.id) { id ->
                viewId = id
                writes?.views?.save(widget.id, id)
            }
        }
        // The head and the body are set apart by space alone, without a rule between them.
        Box(Modifier.padding(start = 16.dp, end = 16.dp, top = 8.dp, bottom = 16.dp)) {
            key(viewKey) {
                WidgetRows(widget, blocks, open, onLongPress, ctx, marks?.takeIf { it.first == viewKey }?.second)
            }
        }
        if (widget.ok != false && (cardActs.isNotEmpty() || asking != null || msg != null)) {
            Column(
                Modifier.fillMaxWidth().padding(start = 16.dp, end = 16.dp, bottom = 14.dp),
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                val q = asking
                if (q != null) {
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        Text(q.text, style = HomeType.footnote, color = t.text, modifier = Modifier.weight(1f))
                        FootPill(stringResource(R.string.widget_cancel), enabled = true) { q.answer.complete(false) }
                        FootPill(q.label, enabled = true, danger = true) { q.answer.complete(true) }
                    }
                } else if (cardActs.isNotEmpty()) {
                    if (input != null) {
                        val focus = LocalFocusManager.current
                        val submit = {
                            val v = draft.trim()
                            if (v.isNotEmpty()) scope.launch {
                                if (run(input, v.take(WidgetAction.MAX_VALUE))) {
                                    draft = ""
                                    focus.clearFocus()
                                }
                            }
                        }
                        // The card sits low on the page, and the page runs under the keyboard: once the keyboard
                        // is up, the field and the keyboard's height below it are scrolled into view.
                        val inView = remember { BringIntoViewRequester() }
                        var focused by remember { mutableStateOf(false) }
                        var rowSize by remember { mutableStateOf(IntSize.Zero) }
                        val imeUp = WindowInsets.isImeVisible
                        val density = LocalDensity.current
                        val imeBottom = WindowInsets.ime.getBottom(density)
                        val gap = with(density) { 12.dp.roundToPx() }
                        LaunchedEffect(focused, imeUp, imeBottom) {
                            if (focused && imeUp && imeBottom > 0) {
                                delay(120)
                                inView.bringIntoView(Rect(0f, 0f, rowSize.width.toFloat(), (rowSize.height + imeBottom + gap).toFloat()))
                            }
                        }
                        Row(
                            Modifier.bringIntoViewRequester(inView).onSizeChanged { rowSize = it },
                            verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            val label = input.label.text(lang)
                            BasicTextField(
                                draft, { draft = it.take(WidgetAction.MAX_VALUE) },
                                enabled = actLive && busy == null, singleLine = true,
                                textStyle = HomeType.subheadline.copy(color = t.text),
                                cursorBrush = SolidColor(t.accent),
                                keyboardOptions = KeyboardOptions(imeAction = ImeAction.Send),
                                keyboardActions = KeyboardActions(onSend = { submit() }),
                                modifier = Modifier.weight(1f).onFocusChanged { focused = it.isFocused }.semantics { contentDescription = label },
                                decorationBox = { inner ->
                                    Box(
                                        Modifier.fillMaxWidth().clip(RoundedCornerShape(10.dp)).border(1.dp, t.hairline, RoundedCornerShape(10.dp))
                                            .padding(horizontal = 10.dp, vertical = 8.dp),
                                    ) {
                                        if (draft.isEmpty()) Text((input.placeholder ?: input.label).text(lang), style = HomeType.subheadline, color = t.faint, maxLines = 1)
                                        inner()
                                    }
                                },
                            )
                            val canSend = actLive && busy == null && draft.isNotBlank()
                            Box(
                                Modifier.size(34.dp).clip(CircleShape).background(if (canSend) t.accent else t.hairline)
                                    .clickable(enabled = canSend, role = Role.Button) { submit() }
                                    .semantics { contentDescription = label },
                                contentAlignment = Alignment.Center,
                            ) {
                                Icon(Icons.Filled.ArrowUpward, contentDescription = null, tint = if (canSend) Color.White else t.secondaryText, modifier = Modifier.size(18.dp))
                            }
                        }
                    }
                    if (buttons.isNotEmpty()) {
                        Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                            for (a in buttons) FootPill(a.label.text(lang), enabled = actLive && busy == null, busy = busy == a.id) { scope.launch { run(a) } }
                        }
                    }
                }
                msg?.let { (error, text) ->
                    Text(
                        text, style = HomeType.caption, color = if (error) ThemeTokens.danger else t.secondaryText,
                        modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite },
                    )
                }
            }
        }
    }
}

/** The payload's time in the head; for a card of this Space a button that reads the source again. */
@Composable
private fun AsOf(asOf: String, staleAfterMs: Double?, refreshing: Boolean, live: Boolean, refresh: () -> Unit) {
    val t = AiTheme.tokens
    val date = Times.parse(asOf) ?: return
    val ago = Times.ago(date)
    val outdated = WidgetLayout.isOutdated(asOf, staleAfterMs)
    val text = if (outdated) stringResource(R.string.widget_outdated, ago) else ago
    val action = stringResource(if (refreshing) R.string.widget_refreshing else R.string.widget_refresh)
    Row(
        Modifier.clip(CircleShape)
            .then(if (live) Modifier.clickable(role = Role.Button, onClick = refresh) else Modifier)
            .semantics(mergeDescendants = true) { contentDescription = if (live) "$text · $action" else text }
            .padding(horizontal = 6.dp, vertical = 3.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(3.dp),
    ) {
        if (live) {
            val spin = rememberInfiniteTransition(label = "refresh")
            val angle by spin.animateFloat(0f, 360f, infiniteRepeatable(tween(900, easing = LinearEasing)), label = "angle")
            Icon(
                Icons.Filled.Refresh, contentDescription = null, tint = t.secondaryText,
                modifier = Modifier.size(13.dp).rotate(if (refreshing) angle else 0f),
            )
        }
        Text(text, style = HomeType.caption.tabular(), color = if (outdated) ThemeTokens.warning else t.secondaryText, maxLines = 1)
    }
}

/** The small segmented switch under the card's head (`.widget-views`). */
@Composable
private fun ViewSwitch(views: List<WidgetViewDef>, current: String, choose: (String) -> Unit) {
    val t = AiTheme.tokens
    val label = stringResource(R.string.widget_views)
    Row(
        Modifier.padding(start = 16.dp, end = 16.dp, top = 6.dp)
            .clip(CircleShape).background(t.text.copy(alpha = 0.05f)).padding(2.dp)
            .semantics { contentDescription = label },
    ) {
        for (v in views) {
            val on = v.id == current
            Text(
                v.label.text(), style = HomeType.caption, fontWeight = FontWeight.Medium,
                color = if (on) t.text else t.secondaryText, maxLines = 1,
                modifier = Modifier.clip(CircleShape)
                    .background(if (on) t.text.copy(alpha = 0.10f) else Color.Transparent)
                    .clickable(role = Role.Tab) { choose(v.id) }
                    .semantics { selected = on }
                    .padding(horizontal = 12.dp, vertical = 5.dp),
            )
        }
    }
}

/** A pill in the card's footer: a card button, or an answer to its question. */
@Composable
private fun FootPill(text: String, enabled: Boolean, busy: Boolean = false, danger: Boolean = false, onClick: () -> Unit) {
    val t = AiTheme.tokens
    Text(
        text, style = HomeType.footnote, fontWeight = FontWeight.Medium, maxLines = 1,
        color = when {
            danger -> Color.White
            enabled || busy -> t.text
            else -> t.secondaryText.copy(alpha = 0.6f)
        },
        modifier = Modifier.clip(CircleShape)
            .background(if (danger) ThemeTokens.danger else if (busy) t.hairline else Color.Transparent)
            .border(1.dp, if (danger) ThemeTokens.danger else t.hairline, CircleShape)
            .clickable(enabled = enabled, role = Role.Button, onClick = onClick)
            .padding(horizontal = 12.dp, vertical = 6.dp),
    )
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun WidgetRows(
    widget: CatalogWidget,
    blocks: List<WidgetBlock>?,
    open: (String?) -> Unit,
    onLongPress: () -> Unit,
    ctx: BlockCtx,
    marks: List<BlockChange?>?,
) {
    val t = AiTheme.tokens
    val items = widget.items
    when {
        widget.ok == false -> Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            Icon(Icons.Outlined.ErrorOutline, contentDescription = null, tint = t.secondaryText, modifier = Modifier.size(15.dp))
            Text(widget.error ?: stringResource(R.string.home_not_answering), style = HomeType.footnote, color = t.secondaryText)
        }
        widget.kind == "embed" ->
            Text(stringResource(R.string.home_widget_embed), style = HomeType.footnote, color = t.secondaryText)
        !blocks.isNullOrEmpty() -> Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
            WidgetBlocksView(blocks, widget.size, open = { open(it) }, onLongPress = onLongPress, ctx = ctx, marks = marks)
            if (widget.stale == true) {
                Text(stringResource(R.string.home_widget_last_known), style = HomeType.caption, color = t.secondaryText)
            }
        }
        !items.isNullOrEmpty() -> Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
            items.take(4).forEach { item ->
                Row(
                    Modifier.fillMaxWidth().combinedClickable(onLongClick = onLongPress, onClick = { open(item.url) }),
                    verticalAlignment = Alignment.Top,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Text(
                        item.text, style = HomeType.subheadline, color = t.text, maxLines = 2, overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f),
                    )
                    item.time?.let { Times.parse(it) }?.let { date ->
                        Text(Times.ago(date), style = HomeType.caption, color = t.secondaryText, maxLines = 1, modifier = Modifier.padding(top = 2.dp))
                    }
                }
            }
            if (widget.stale == true) {
                Text(stringResource(R.string.home_widget_last_known), style = HomeType.caption, color = t.secondaryText)
            }
        }
        else -> Text(stringResource(R.string.home_widget_nothing), style = HomeType.footnote, color = t.secondaryText)
    }
}
