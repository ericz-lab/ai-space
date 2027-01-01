package dev.aispace.android.ui.hub

import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.WindowInsetsSides
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.ime
import androidx.compose.foundation.layout.navigationBars
import androidx.compose.foundation.layout.only
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.union
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.filled.ArrowUpward
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.Stop
import androidx.compose.material.icons.outlined.AttachFile
import androidx.compose.material.icons.outlined.History
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.PathEffect
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.compositeOver
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.sp
import dev.aispace.android.core.BareAddress
import dev.aispace.android.core.ChatSessionInfo
import dev.aispace.android.core.delegation
import dev.aispace.android.core.Times
import dev.aispace.android.ui.shell.rememberReduceMotion
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Person
import androidx.compose.material.icons.filled.Cancel
import androidx.compose.material.icons.outlined.AutoAwesome
import androidx.compose.material.icons.outlined.Checklist
import androidx.compose.material.icons.outlined.Code
import androidx.compose.material.icons.outlined.Computer
import androidx.compose.material.icons.outlined.Description
import androidx.compose.material.icons.outlined.EditNote
import androidx.compose.material.icons.outlined.ExpandLess
import androidx.compose.material.icons.outlined.ExpandMore
import androidx.compose.material.icons.outlined.ChevronRight
import androidx.compose.material.icons.outlined.HelpOutline
import androidx.compose.material.icons.outlined.Language
import androidx.compose.material.icons.outlined.Search
import androidx.compose.material.icons.outlined.NotificationsNone
import androidx.compose.material.icons.outlined.Settings
import androidx.compose.material.icons.outlined.Shield
import androidx.compose.material.icons.outlined.Terminal
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Button
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.LinkAnnotation
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextLinkStyles
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withLink
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import dev.aispace.android.AppModel
import dev.aispace.android.R
import dev.aispace.android.core.AgentGroups
import dev.aispace.android.core.Catalogue
import dev.aispace.android.core.InlineMarks
import dev.aispace.android.core.Inventory
import dev.aispace.android.core.MachineInventory
import dev.aispace.android.core.CatalogueEntry
import dev.aispace.android.core.ChatActivity
import dev.aispace.android.core.ChatApproval
import dev.aispace.android.core.ChatApprovalState
import dev.aispace.android.core.ChatImage
import dev.aispace.android.core.ChatQuestion
import dev.aispace.android.core.ChatStep
import dev.aispace.android.core.ChatStepKind
import dev.aispace.android.core.ChatStepState
import dev.aispace.android.core.ChatTools
import dev.aispace.android.core.ToolVariant
import dev.aispace.android.core.ChatRoute
import dev.aispace.android.core.CardApp
import dev.aispace.android.core.CardRules
import dev.aispace.android.core.Urls
import dev.aispace.android.core.Connection
import dev.aispace.android.live.CatalogueLoader
import dev.aispace.android.live.ChatImages
import dev.aispace.android.live.ChatStore
import dev.aispace.android.live.IconImages
import dev.aispace.android.ui.common.EntryIcon
import dev.aispace.android.ui.common.VoiceButton
import dev.aispace.android.ui.common.rememberVoice
import dev.aispace.android.ui.theme.AiTheme
import dev.aispace.android.ui.theme.ThemeTokens
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch

/**
 * An agent's conversation by its entry key, with the machines it runs on: switching machine calls
 * [onSwitch] with that machine's variant, which keeps its own conversation. False when the key is
 * not an agent the catalogue lists.
 */
@Composable
internal fun AgentChat(
    model: AppModel,
    connection: Connection,
    catalogue: Catalogue?,
    key: String,
    icons: IconImages,
    onSwitch: (CatalogueEntry) -> Unit,
): Boolean {
    val agent = catalogue?.agents?.firstOrNull { it.key == key } ?: return false
    val base = ChatRoute.base(agent.ref, agent.peer) ?: return false
    val store = model.chat(connection, base)
    // The picks belong to this agent; a team member's permission is the team's.
    store.bind(agent.agent, agent.ref, agent.peer)
    val inFront = dev.aispace.android.ui.orders.rememberInFront()
    LaunchedEffect(store) {
        store.loadTeam()
        store.restore()
    }
    // Turns started elsewhere and the background jobs, while the chat is on show and the app in front.
    LaunchedEffect(store, inFront) { if (inFront) store.watch() }
    val nav = LocalHubNav.current
    (nav.top as? HubDest.Delegation)?.takeIf { it.agentKey == key }?.let { opened ->
        val facts = agent.agent
        ChatDelegationPage(
            store.api, opened.id, facts?.let { (agent.peer?.let { p -> "$p/" } ?: "") + "${it.app}/${it.name}" } ?: agent.ref,
            agent.displayTitle(), store.team ?: emptyList(),
        )
        return true
    }
    val group = catalogue.agentGroup(agent.key)
    val machines = group?.machines ?: listOf(agent)
    // Which agent CLIs each machine has, for the machine menu; read when there is a choice.
    var inventory by remember(group?.key) { mutableStateOf<List<MachineInventory>>(emptyList()) }
    LaunchedEffect(group?.key, machines.size > 1) {
        if (machines.size > 1) {
            inventory = try {
                Inventory.decode(model.loader(connection).api.text(Inventory.PATH))
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                emptyList()
            }
        }
    }
    ChatPage(
        agent, store, icons,
        cardApp = CardApp.of(agent, catalogue.apps),
        // An item's link opens as any link on the Space's pages: an app page in the app, else the browser.
        openLink = { url, title -> Urls.resolve(connection.url, url)?.let { model.openFromHub(it, title, connection) } },
        machines = machines,
        machineClis = { m -> Inventory.machine(inventory, m.peer)?.usableClis ?: emptyList() },
        onMachine = { m ->
            if (m.key != agent.key && !AgentGroups.isOffline(m)) {
                group?.let { model.rememberMachine(connection, it.key, m.peer) }
                onSwitch(m)
            }
        },
        voiceLanguage = { model.voiceLanguageCode },
        openDelegation = { d -> nav.push(HubDest.Delegation(key, d.id)) },
    )
    return true
}

/** The agents of the Space, once each whatever the machines, each leading to its conversation. */
@Composable
internal fun AgentsPage(model: AppModel, connection: Connection, loader: CatalogueLoader, icons: IconImages) {
    val nav = LocalHubNav.current
    val catalogue by loader.catalogue.collectAsState()
    val listState = rememberLazyListState()
    val top = nav.top
    val agentKey = (top as? HubDest.Agent)?.key ?: (top as? HubDest.Delegation)?.agentKey
    if (agentKey != null) {
        if (AgentChat(model, connection, catalogue, agentKey, icons) { nav.replace(HubDest.Agent(it.key)) }) return
    }
    HubScaffold(stringResource(R.string.hub_chat)) { padding ->
        val groups = catalogue?.agentGroups ?: emptyList()
        HubList(padding, onRefresh = { loader.refresh() }, state = listState) {
            if (groups.isEmpty()) group(key = "none") { NoteCell(stringResource(R.string.hub_no_agents)) }
            groupItems(groups.filter { ChatRoute.base(it.primary.ref, it.primary.peer) != null }, key = { "agent:${it.key}" }) { g ->
                val agent = g.primary
                val online = g.machines.any { !AgentGroups.isOffline(it) }
                Cell(onClick = { nav.push(HubDest.Agent(model.preferredAgent(connection, agent).key)) }, enabled = online, chevron = true) {
                    EntryIcon(agent.icon, Icons.Filled.Person, icons, size = 40.dp, isRound = true)
                    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                        Text(agent.displayTitle(), color = AiTheme.tokens.text)
                        agent.displayDetail()?.let {
                            Text(it, style = MaterialTheme.typography.bodySmall, color = AiTheme.tokens.secondaryText, maxLines = 2, overflow = TextOverflow.Ellipsis)
                        }
                        if (g.machines.size > 1) {
                            Text(
                                stringResource(R.string.chat_on_machines, machineNames(g.machines)),
                                style = MaterialTheme.typography.labelSmall, color = AiTheme.tokens.secondaryText,
                                maxLines = 1, overflow = TextOverflow.Ellipsis,
                            )
                        }
                    }
                }
            }
        }
    }
}

/** "this machine, david (offline)", the machines of an agent in their order. */
@Composable
private fun machineNames(machines: List<CatalogueEntry>): String {
    val here = stringResource(R.string.chat_this_machine)
    val offline = stringResource(R.string.chat_machine_offline)
    val sep = stringResource(R.string.chat_machine_separator)
    return machines.joinToString(sep) { m -> (m.peer ?: here) + if (AgentGroups.isOffline(m)) " ($offline)" else "" }
}

/**
 * One agent's conversation, as the panel's chat on a phone (src/web/Chat.tsx, styles.css `.chat`): a
 * head with the agent, whether the conversation is new, in a session or thinking, and Stop, History and
 * New conversation; the messages, the reply as it streams in, and the field to write in, on the
 * translucent sheet. The head picks the model and the permission each message goes with, as the
 * panel's does, and shows the conversation's background jobs.
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun ChatPage(
    agent: CatalogueEntry,
    store: ChatStore,
    icons: IconImages,
    cardApp: CardApp = CardApp(),
    openLink: (url: String, title: String) -> Unit = { _, _ -> },
    machines: List<CatalogueEntry> = listOf(agent),
    machineClis: (CatalogueEntry) -> List<String> = { emptyList() },
    onMachine: (CatalogueEntry) -> Unit = {},
    /** The code voice input sends (VoiceLanguage), read when a recording starts. */
    voiceLanguage: () -> String = { "" },
    /** A delegation of a reply opened as the delegate's conversation. */
    openDelegation: ((dev.aispace.android.core.DelegationView) -> Unit)? = null,
) {
    // A machine that does not answer is shown, and nothing is sent there.
    val offline = AgentGroups.isOffline(agent)
    val scope = rememberCoroutineScope()
    val t = AiTheme.tokens
    // The field edits a local copy, written through to the store: a field bound straight to a flow's
    // collected value lags the keyboard by a frame and drops or doubles fast typing.
    val stored by store.draft.collectAsState()
    var draft by remember(store) { mutableStateOf(store.draft.value) }
    // A change from elsewhere (sent, voice, a restored draft): the store's value now, never a stale emission.
    LaunchedEffect(stored) { store.draft.value.let { if (it != draft) draft = it } }
    // Voice fills the field and sends nothing; switching machine or conversation ends a recording.
    val voice = rememberVoice(store.api)
    LaunchedEffect(store) { voice.cancel() }
    val bubbles = store.bubbles
    val running = store.isRunning
    val listState = rememberLazyListState()
    var history by remember { mutableStateOf(false) }
    val context = LocalContext.current
    // Photos being read: Send waits for them, so a message never leaves without its pictures.
    var reading by remember { mutableStateOf(0) }
    val unreadable = stringResource(R.string.chat_image_unreadable)
    val picker = rememberLauncherForActivityResult(ActivityResultContracts.PickMultipleVisualMedia(ChatImage.MAX_COUNT)) { uris ->
        if (uris.size + store.images.size > ChatImage.MAX_COUNT) {
            store.imageError = context.getString(R.string.chat_image_limits)
            return@rememberLauncherForActivityResult
        }
        for (uri in uris) {
            reading += 1
            scope.launch {
                try {
                    val image = ChatImages.read(context, uri)
                    if (image == null) store.imageError = unreadable else store.addImage(image)
                } finally {
                    reading -= 1
                }
            }
        }
    }

    val appName = cardApp.entry?.displayTitle()
    val cardContext = remember(store, cardApp, appName, icons, openLink) { CardContext(store.cards, cardApp, appName, icons, openLink) }
    LaunchedEffect(store) { if (store.isRunning) store.loadSessions() }
    LaunchedEffect(running) { if (!running) store.loadSessions() }
    // The end of the conversation stays in view as the reply grows.
    LaunchedEffect(bubbles.size, bubbles.lastOrNull()?.text, bubbles.lastOrNull()?.steps?.size, bubbles.lastOrNull()?.cards?.size) {
        // The intro (when there are no messages), the bubbles, then the end.
        listState.scrollToItem((if (bubbles.isEmpty()) 1 else 0) + bubbles.size)
    }

    Column(
        Modifier.fillMaxSize()
            .windowInsetsPadding(WindowInsets.safeDrawing.only(WindowInsetsSides.Top + WindowInsetsSides.Horizontal))
            .windowInsetsPadding(WindowInsets.ime.union(WindowInsets.navigationBars).only(WindowInsetsSides.Bottom)),
    ) {
        ChatHead(
            agent, icons, store, running,
            machines = machines,
            machineClis = machineClis,
            onMachine = onMachine,
            history = history,
            onHistory = { history = !history },
            onNew = {
                history = false
                store.newChat()
            },
            onPick = { session ->
                history = false
                scope.launch { store.open(session) }
            },
        )
        // Pictures the replies name by a path on the agent's machine come through this conversation's image route.
        val pictures = remember(store, store.sessionID) { ReplyImageSource(store.api, store.base, store.sessionID) }
        CompositionLocalProvider(LocalReplyImages provides pictures) {
        LazyColumn(
            Modifier.weight(1f).fillMaxWidth(),
            state = listState,
            contentPadding = PaddingValues(horizontal = 18.dp, vertical = 16.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            if (bubbles.isEmpty()) item(key = "intro") { Intro(agent, icons) }
            // Cards act only under the conversation's latest reply (src/web/Chat.tsx).
            val isUser = bubbles.map { it.isUser }
            itemsIndexed(bubbles, key = { _, b -> b.id }) { i, it ->
                ChatBubble(
                    it, answer = if (it.live) { id, allow, answers -> store.answer(id, allow, answers) } else null,
                    cards = cardContext, actionable = CardRules.actionable(isUser, i),
                    fetchDelegation = { id -> store.api.delegation(id) },
                    openDelegation = openDelegation,
                    onRetry = { denied -> scope.launch { store.grantAndRetry(denied) } },
                )
            }
            item(key = "end") { Spacer(Modifier.height(1.dp)) }
        }
        }
        store.error?.let {
            Text(
                stringResource(R.string.hub_unavailable, it),
                style = MaterialTheme.typography.bodySmall,
                color = ThemeTokens.danger,
                modifier = Modifier.padding(horizontal = 18.dp).padding(bottom = 6.dp),
            )
        }
        if (offline) {
            Text(
                stringResource(R.string.chat_machine_offline_note, agent.peer ?: stringResource(R.string.chat_this_machine)),
                style = MaterialTheme.typography.bodySmall,
                color = t.secondaryText,
                modifier = Modifier.padding(horizontal = 18.dp).padding(bottom = 6.dp),
            )
        }
        store.imageError?.let {
            Text(
                it,
                style = MaterialTheme.typography.bodySmall,
                color = t.secondaryText,
                modifier = Modifier.padding(horizontal = 18.dp).padding(bottom = 6.dp),
            )
        }
        if (store.images.isNotEmpty()) {
            Row(
                Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).padding(horizontal = 16.dp, vertical = 8.dp),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                for (image in store.images) {
                    Box {
                        ImageThumb(image, 64.dp)
                        val remove = stringResource(R.string.chat_remove_image)
                        Icon(
                            Icons.Filled.Cancel, contentDescription = remove, tint = t.text,
                            modifier = Modifier.align(Alignment.TopEnd).padding(2.dp).size(20.dp)
                                .clip(RoundedCornerShape(10.dp)).background(t.solid)
                                .clickable(enabled = reading == 0) { store.removeImage(image.id) },
                        )
                    }
                }
            }
        }
        // The composer (`.chat-input`): a hairline above, the attach button, the field on glass, and
        // the round send button in the accent's gradient.
        HorizontalDivider(color = t.hairline)
        Row(
            Modifier.fillMaxWidth().padding(start = 10.dp, end = 14.dp, top = 12.dp, bottom = 12.dp),
            verticalAlignment = Alignment.Bottom,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            IconButton(
                onClick = { picker.launch(PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly)) },
                enabled = reading == 0 && store.images.size < ChatImage.MAX_COUNT,
                modifier = Modifier.size(40.dp),
            ) {
                Icon(Icons.Outlined.AttachFile, contentDescription = stringResource(R.string.chat_add_images), tint = t.secondaryText, modifier = Modifier.size(20.dp))
            }
            val shape = RoundedCornerShape(t.radiusSmall)
            BasicTextField(
                value = draft,
                onValueChange = {
                    draft = it
                    store.draft.value = it
                },
                readOnly = voice.busy,
                maxLines = 6,
                textStyle = MaterialTheme.typography.bodyLarge.copy(color = t.text),
                cursorBrush = SolidColor(t.accent),
                modifier = Modifier.weight(1f).heightIn(min = 40.dp),
                decorationBox = { field ->
                    Box(
                        Modifier.clip(shape).background(t.sheetGlass).border(1.dp, t.hairline, shape).padding(horizontal = 12.dp, vertical = 9.dp),
                        contentAlignment = Alignment.CenterStart,
                    ) {
                        if (draft.isEmpty()) {
                            Text(
                                stringResource(if (running) R.string.chat_message_busy else R.string.chat_message),
                                style = MaterialTheme.typography.bodyLarge, color = t.secondaryText, maxLines = 1, overflow = TextOverflow.Ellipsis,
                            )
                        }
                        field()
                    }
                },
            )
            if (voice.available || voice.busy) {
                Box(Modifier.size(40.dp), contentAlignment = Alignment.Center) {
                    VoiceButton(
                        voice, store.api,
                        prefix = { store.draft.value },
                        language = voiceLanguage,
                        deliver = { store.draft.value = it },
                        tint = t.secondaryText,
                        size = 22.dp,
                    )
                }
            }
            // A message written during a turn joins it, so Send stays while the turn runs; Stop is in the head.
            val canSend = store.canSend && reading == 0 && !offline && !voice.busy
            SendButton(enabled = canSend) { store.send() }
        }
    }
}

/** The chat's head (`.chat-head`): back or close, the agent, the conversation's state, and its buttons. */
@Composable
private fun ChatHead(
    agent: CatalogueEntry,
    icons: IconImages,
    store: ChatStore,
    running: Boolean,
    machines: List<CatalogueEntry>,
    machineClis: (CatalogueEntry) -> List<String>,
    onMachine: (CatalogueEntry) -> Unit,
    history: Boolean,
    onHistory: () -> Unit,
    onNew: () -> Unit,
    onPick: (ChatSessionInfo) -> Unit,
) {
    val nav = LocalHubNav.current
    val t = AiTheme.tokens
    Column(Modifier.fillMaxWidth()) {
        Row(
            Modifier.fillMaxWidth().padding(start = 4.dp, end = 8.dp, top = 6.dp, bottom = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            if (nav.depth == 0) {
                IconButton(onClick = { nav.close() }) { Icon(Icons.Filled.Close, contentDescription = stringResource(R.string.hub_close), tint = t.accent) }
            } else {
                IconButton(onClick = { nav.back() }) { Icon(Icons.AutoMirrored.Filled.ArrowBack, contentDescription = stringResource(R.string.hub_back), tint = t.accent) }
            }
            EntryIcon(agent.icon, Icons.Filled.Person, icons, size = 26.dp, isRound = true)
            Spacer(Modifier.width(10.dp))
            Text(
                agent.displayTitle(), style = MaterialTheme.typography.titleSmall, fontWeight = FontWeight.Bold, color = t.text,
                maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f, fill = false),
            )
            Spacer(Modifier.width(10.dp))
            Text(
                stringResource(
                    when {
                        running -> R.string.chat_thinking
                        store.sessionID != null -> R.string.chat_in_session
                        else -> R.string.chat_new_session
                    },
                ) + if (running && store.queued > 0) stringResource(R.string.chat_queued, store.queued) else "",
                style = MaterialTheme.typography.labelMedium, fontWeight = FontWeight.Normal, color = t.secondaryText, maxLines = 1,
                overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f),
            )
            JobsBadge(store.jobs)
            if (running && store.stopping) {
                // Stop was sent: a spinner until the turn ends, or until a failed stop gives it back.
                val stopping = stringResource(R.string.chat_stopping)
                Box(Modifier.size(40.dp).semantics { contentDescription = stopping }, contentAlignment = Alignment.Center) {
                    CircularProgressIndicator(Modifier.size(16.dp), strokeWidth = 2.dp, color = t.secondaryText)
                }
            } else if (running) {
                HeadButton(Icons.Filled.Stop, stringResource(R.string.chat_stop)) { store.stop() }
            }
            HeadButton(Icons.Outlined.History, stringResource(R.string.chat_history), on = history, enabled = !running) { onHistory() }
            HeadButton(Icons.Outlined.EditNote, stringResource(R.string.chat_new_conversation), enabled = !running) { onNew() }
        }
        // The same agent on several machines: the machine it runs on, switched here (`.chat-machine`).
        if (machines.size > 1) MachineMenu(agent, machines, machineClis, onMachine)
        // The model and the permission the next message goes with (`.chat-opts`).
        ChatOptions(store, running)
        // The history button opens the past sessions under the head (`.chat-hist`).
        if (history) {
            val sessions = store.sessions
            Column(
                Modifier.fillMaxWidth().heightIn(max = 260.dp).verticalScroll(rememberScrollState()).padding(horizontal = 12.dp).padding(bottom = 8.dp),
                verticalArrangement = Arrangement.spacedBy(2.dp),
            ) {
                if (sessions.isEmpty()) {
                    Text(
                        stringResource(R.string.chat_no_sessions), style = MaterialTheme.typography.labelMedium, color = t.secondaryText,
                        textAlign = TextAlign.Center, modifier = Modifier.fillMaxWidth().padding(vertical = 8.dp),
                    )
                }
                for (session in sessions) {
                    val on = session.sid == store.sessionID
                    Row(
                        Modifier.fillMaxWidth().clip(RoundedCornerShape(8.dp))
                            .background(if (on) t.text.copy(alpha = 0.10f) else Color.Transparent)
                            .clickable { onPick(session) }
                            .padding(horizontal = 10.dp, vertical = 9.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Text(
                            session.title?.takeIf { it.isNotEmpty() } ?: stringResource(R.string.chat_untitled),
                            style = MaterialTheme.typography.bodyMedium, color = t.text, maxLines = 1, overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.weight(1f),
                        )
                        session.ts?.let {
                            Text(Times.ago(Times.fromMillis(it)), style = MaterialTheme.typography.labelSmall, color = t.secondaryText, maxLines = 1)
                        }
                    }
                }
            }
        }
        HorizontalDivider(color = t.hairline)
    }
}

/**
 * The chat's machine menu: the machine this conversation runs on, and the others the agent runs on.
 * An offline machine is listed, greyed, and cannot be picked; each machine keeps its own conversation.
 */
@Composable
private fun MachineMenu(
    agent: CatalogueEntry,
    machines: List<CatalogueEntry>,
    clis: (CatalogueEntry) -> List<String>,
    onMachine: (CatalogueEntry) -> Unit,
) {
    val t = AiTheme.tokens
    var open by remember { mutableStateOf(false) }
    val here = stringResource(R.string.chat_this_machine)
    val offline = stringResource(R.string.chat_machine_offline)
    // "david · claude, codex (offline)": the machine, the CLIs it can chat with, whether it answers.
    fun label(m: CatalogueEntry): String {
        val found = clis(m)
        return (m.peer ?: here) + (if (found.isNotEmpty()) " · " + found.joinToString(", ") else "") +
            if (AgentGroups.isOffline(m)) " ($offline)" else ""
    }
    Box(Modifier.padding(start = 16.dp, end = 16.dp, bottom = 8.dp)) {
        Row(
            Modifier.clip(RoundedCornerShape(8.dp)).background(t.text.copy(alpha = 0.06f))
                .clickable(role = Role.DropdownList) { open = true }
                .padding(horizontal = 10.dp, vertical = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Icon(Icons.Outlined.Computer, contentDescription = null, tint = t.secondaryText, modifier = Modifier.size(16.dp))
            Text(stringResource(R.string.chat_machine), style = MaterialTheme.typography.labelMedium, color = t.secondaryText)
            Text(label(agent), style = MaterialTheme.typography.labelMedium, fontWeight = FontWeight.SemiBold, color = t.text, maxLines = 1, overflow = TextOverflow.Ellipsis)
            Icon(Icons.Outlined.ExpandMore, contentDescription = stringResource(R.string.chat_machine_title), tint = t.secondaryText, modifier = Modifier.size(16.dp))
        }
        DropdownMenu(expanded = open, onDismissRequest = { open = false }) {
            for (m in machines) {
                val down = AgentGroups.isOffline(m) && m.key != agent.key
                DropdownMenuItem(
                    text = { Text(label(m), fontWeight = if (m.key == agent.key) FontWeight.SemiBold else FontWeight.Normal) },
                    enabled = !down,
                    onClick = {
                        open = false
                        onMachine(m)
                    },
                )
            }
        }
    }
}

/** A flat round button of the head (`.chat-hbtn`): muted, the link colour while [on]. */
@Composable
private fun Intro(agent: CatalogueEntry, icons: IconImages) {
    // `.chat-hello`: the agent's picture, its name and what it does, quiet and centred.
    Column(
        Modifier.fillMaxWidth().padding(top = 28.dp, start = 20.dp, end = 20.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        EntryIcon(agent.icon, Icons.Filled.Person, icons, size = 52.dp, isRound = true)
        Spacer(Modifier.height(4.dp))
        Text(agent.displayTitle(), style = MaterialTheme.typography.titleSmall, fontWeight = FontWeight.Bold, color = AiTheme.tokens.text)
        agent.displayDetail()?.let {
            Text(it, style = MaterialTheme.typography.bodyMedium, color = AiTheme.tokens.secondaryText, textAlign = TextAlign.Center)
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun ChatBubble(
    bubble: ChatStore.Bubble,
    answer: (suspend (String, Boolean, Map<String, List<String>>?) -> String?)?,
    cards: CardContext? = null,
    actionable: Boolean = false,
    fetchDelegation: (suspend (Long) -> dev.aispace.android.core.DelegationView?)? = null,
    openDelegation: ((dev.aispace.android.core.DelegationView) -> Unit)? = null,
    onRetry: (List<String>) -> Unit = {},
) {
    BoxWithConstraints(Modifier.fillMaxWidth()) { BubbleRow(bubble, answer, widest = maxWidth * 0.88f, cards, actionable, fetchDelegation, openDelegation, onRetry) }
}

/**
 * The person's message is a light bubble in the link colour, its lower trailing corner tucked in
 * (`.msg.user`); the reply has no bubble and runs at [widest], 88 % of the width (`.msg.ai`).
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun BubbleRow(
    bubble: ChatStore.Bubble,
    answer: (suspend (String, Boolean, Map<String, List<String>>?) -> String?)?,
    widest: androidx.compose.ui.unit.Dp,
    cards: CardContext?,
    actionable: Boolean,
    fetchDelegation: (suspend (Long) -> dev.aispace.android.core.DelegationView?)?,
    openDelegation: ((dev.aispace.android.core.DelegationView) -> Unit)?,
    onRetry: (List<String>) -> Unit,
) {
    val t = AiTheme.tokens
    // A delegation's result delivered into this conversation is not a message of the person's.
    if (bubble.isUser && dev.aispace.android.core.DelegationRules.parseResultHeader(bubble.text) != null) {
        Box(Modifier.width(widest)) { DelegationResultCard(bubble.text) }
        return
    }
    val r = t.radiusSmall
    val shape = RoundedCornerShape(topStart = r, topEnd = r, bottomEnd = 4.dp, bottomStart = r)
    Row(Modifier.fillMaxWidth(), horizontalArrangement = if (bubble.isUser) Arrangement.End else Arrangement.Start) {
        Column(
            if (bubble.isUser) {
                Modifier.widthIn(max = widest)
                    .clip(shape)
                    .background(ThemeTokens.link.copy(alpha = 0.14f))
                    .border(1.dp, ThemeTokens.link.copy(alpha = 0.20f), shape)
                    .padding(horizontal = 12.dp, vertical = 8.dp)
            } else {
                Modifier.width(widest).padding(horizontal = 4.dp, vertical = 8.dp)
            },
            verticalArrangement = Arrangement.spacedBy(if (bubble.isUser) 6.dp else 14.dp),
        ) {
            if (bubble.isUser) {
                if (bubble.images.isNotEmpty()) {
                    FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        for (image in bubble.images) ImageThumb(image, 96.dp)
                    }
                }
                if (bubble.text.isNotEmpty()) RichText(bubble.text, t.text, ThemeTokens.link)
            } else {
                // The reply's work in the order it happened: text, runs of tool calls, approvals and
                // questions, messages added while it ran (src/web/Chat.tsx).
                val steps = bubble.steps
                if (bubble.background) {
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                        Icon(Icons.Outlined.NotificationsNone, contentDescription = null, tint = t.secondaryText, modifier = Modifier.size(12.dp))
                        Text(stringResource(R.string.chat_background_run), fontSize = 11.sp, color = t.secondaryText)
                    }
                }
                StepList(
                    steps, historic = bubble.historic, answer = if (bubble.live) answer else null,
                    fetchDelegation = fetchDelegation, openDelegation = openDelegation,
                )
                // Without text among the steps (a reply restored without them, or none yet), the
                // words follow the work; with it, only how the turn ended does.
                // How the turn ended is a quiet note (`.msg-note`); the agent's own words are text.
                if (steps.any { it.kind == ChatStepKind.Text }) {
                    bubble.note?.takeIf { it.isNotEmpty() }?.let { RichText(it, t.secondaryText, ThemeTokens.link) }
                } else if (bubble.text.isNotEmpty()) {
                    MarkdownText(bubble.text, t.text)
                }
                // What the turn's tools did, under the reply, with Undo while it is the latest.
                if (cards != null && bubble.cards.isNotEmpty()) ChatCards(bubble.id.toString(), bubble.cards, actionable, cards)
                for (text in bubble.pending) SteerLine(text, pending = true)
                // A call refused for want of permission with no approval asked: raise it and ask again.
                if (bubble.denied.isNotEmpty() && steps.none { it.kind == ChatStepKind.Approval }) {
                    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                        Text(stringResource(R.string.chat_refused, bubble.denied.joinToString(", ")), fontSize = 13.sp, color = ThemeTokens.danger)
                        if (!bubble.live) OutlinedButton(onClick = { onRetry(bubble.denied) }) { Text(stringResource(R.string.chat_grant_retry)) }
                    }
                }
                val waiting = steps.filter { it.kind == ChatStepKind.Approval && it.state == ChatStepState.Waiting }
                if (bubble.live && waiting.isNotEmpty()) {
                    Text(
                        stringResource(if (waiting.any { it.questions.isNotEmpty() }) R.string.chat_waiting_answer else R.string.chat_waiting_approval),
                        style = MaterialTheme.typography.labelSmall, color = t.secondaryText,
                    )
                }
            }
            bubble.activity?.let { activity -> ActivityLine(activityText(activity)) }
        }
    }
}

/** What the turn is doing (`.msg-status`): muted words and a small dot pulsing after them. */
/**
 * Inline Markdown (bold, italic, code, links) with the line breaks kept; blocks stay as written,
 * as the iOS client's `inlineOnlyPreservingWhitespace` reads it.
 */
internal fun inlineMarkdown(
    text: String,
    link: Color,
    code: Color,
    /**
     * Opens a picture a link names (`[label](/abs/path.png)`, or an inline `![alt](src)`) in the
     * app's viewer; null leaves a path link as plain text and a web one to the browser.
     */
    openImage: ((src: String) -> Unit)? = null,
    /** A bare https:// address is a link; not inside a link's own label. */
    addresses: Boolean = true,
): AnnotatedString = buildAnnotatedString {
    var i = 0
    val n = text.length
    while (i < n) {
        val c = text[i]
        if (addresses && (c == 'h' || c == 'H')) {
            val end = BareAddress.end(text, i)
            if (end > i) {
                val url = text.substring(i, end)
                withLink(LinkAnnotation.Url(url, TextLinkStyles(style = SpanStyle(color = link, textDecoration = TextDecoration.Underline)))) { append(url) }
                i = end
                continue
            }
        }
        // The backslashes of a path on Windows are no escapes.
        val path = InlineMarks.pathEnd(text, i)
        if (path > i) {
            append(InlineMarks.path(text.substring(i, path)))
            i = path
            continue
        }
        // An escaped punctuation mark is itself.
        if (c == '\\' && i + 1 < n && text[i + 1] in "\\`*_[]()#+-.!~") {
            append(text[i + 1])
            i += 2
            continue
        }
        if (c == '`') {
            // As many backticks end the code as began it.
            var from = i
            while (from < n && text[from] == '`') from += 1
            val ticks = text.substring(i, from)
            var end = text.indexOf(ticks, from)
            while (end >= 0 && text.getOrNull(end + ticks.length) == '`') {
                while (end < n && text[end] == '`') end += 1
                end = text.indexOf(ticks, end)
            }
            if (end > from) {
                withStyle(SpanStyle(fontFamily = FontFamily.Monospace, background = code)) { append(text.substring(from, end)) }
                i = end + ticks.length
            } else {
                append(ticks)
                i = from
            }
            continue
        }
        if ((c == '*' || c == '_') && i + 1 < n && text[i + 1] == c) {
            val marker = "$c$c"
            val end = InlineMarks.end(text, i, marker)
            if (end > i + 2) {
                withStyle(SpanStyle(fontWeight = FontWeight.Bold)) { append(inlineMarkdown(text.substring(i + 2, end), link, code, openImage, addresses)) }
                i = end + 2
            } else {
                append(marker)
                i += 2
            }
            continue
        }
        if (c == '~' && i + 1 < n && text[i + 1] == '~') {
            val end = text.indexOf("~~", i + 2)
            if (end > i + 2) {
                withStyle(SpanStyle(textDecoration = TextDecoration.LineThrough)) { append(inlineMarkdown(text.substring(i + 2, end), link, code, openImage, addresses)) }
                i = end + 2
                continue
            }
        }
        if (c == '*' || c == '_') {
            val end = InlineMarks.end(text, i, c.toString())
            if (end > i + 1 && text.indexOf('\n', i).let { it < 0 || it > end }) {
                withStyle(SpanStyle(fontStyle = FontStyle.Italic)) { append(inlineMarkdown(text.substring(i + 1, end), link, code, openImage, addresses)) }
                i = end + 1
                continue
            }
        }
        // A picture inside a line (`![alt](src)`): its alt as a link to it.
        val picture = c == '!' && i + 1 < n && text[i + 1] == '['
        if (c == '[' || picture) {
            val open = if (picture) i + 1 else i
            val close = text.indexOf(']', open + 1)
            if (close > open && close + 1 < n && text[close + 1] == '(') {
                val paren = text.indexOf(')', close + 2)
                val url = if (paren > close) InlineMarks.target(text.substring(close + 2, paren)) else ""
                if (paren > close && url.isNotEmpty() && !url.contains(' ')) {
                    val label = text.substring(open + 1, close).ifEmpty { if (picture) url.substringAfterLast('/') else "" }
                    val styles = TextLinkStyles(style = SpanStyle(color = link, textDecoration = TextDecoration.Underline))
                    // A picture on the agent's machine opens through the conversation's image route, in the viewer.
                    val viewed = openImage != null && (dev.aispace.android.core.ReplyImages.isPicturePath(url) || picture)
                    val annotation = when {
                        viewed -> LinkAnnotation.Clickable(url, styles) { openImage?.invoke(url) }
                        dev.aispace.android.core.ReplyImages.isWeb(url) || !(url.startsWith("/") || InlineMarks.isDrive(url)) -> LinkAnnotation.Url(url, styles)
                        else -> null
                    }
                    if (annotation != null) {
                        withLink(annotation) { append(inlineMarkdown(label, link, code, openImage, addresses = false)) }
                    } else {
                        append(inlineMarkdown(label, link, code, openImage))
                    }
                    i = paren + 1
                    continue
                }
            }
        }
        append(c)
        i += 1
    }
}
