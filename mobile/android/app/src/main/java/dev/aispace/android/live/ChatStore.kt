package dev.aispace.android.live

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import dev.aispace.android.R
import dev.aispace.android.core.AgentFacts
import dev.aispace.android.core.ChatActivity
import dev.aispace.android.core.ChatApproval
import dev.aispace.android.core.ChatImage
import dev.aispace.android.core.ChatJob
import dev.aispace.android.core.ChatReply
import dev.aispace.android.core.ChatRun
import dev.aispace.android.core.ChatSessionInfo
import dev.aispace.android.core.ChatSteer
import dev.aispace.android.core.ChatStep
import dev.aispace.android.core.ChatStepKind
import dev.aispace.android.core.ChatStored
import dev.aispace.android.core.ChatTurns
import dev.aispace.android.core.Hub
import dev.aispace.android.core.Json
import dev.aispace.android.core.Member
import dev.aispace.android.core.ShownCard
import dev.aispace.android.core.SpaceApi
import dev.aispace.android.core.SpacePath
import dev.aispace.android.core.TeamView
import dev.aispace.android.core.WatchNews
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.launch
import org.json.JSONArray
import org.json.JSONObject
import java.util.UUID

/** Where the chat keeps its picks on the phone, as the panel keeps them in localStorage (per Space). */
interface ChatPrefs {
    fun get(key: String): String?
    fun set(key: String, value: String)

    /** Kept in memory only: tests, and a store made without the app's preferences. */
    class Memory : ChatPrefs {
        private val map = HashMap<String, String>()
        override fun get(key: String) = map[key]
        override fun set(key: String, value: String) { map[key] = value }
    }
}

/**
 * One agent's conversation. A turn is a background run on the Space (docs/panel.md#chat): the
 * reply is followed over its event stream and survives the page closing; a stream that breaks
 * is picked up again from the last event seen.
 *
 * As the panel's chat does (src/web/Chat.tsx): each turn goes with the model and permission picked
 * in the head (a team member's permission is the team's); when the chat opens, the agent's running
 * or recently ended run comes back ([restore]); while it is shown the agent's `watch` stream
 * ([watch]) says when a turn starts elsewhere on the conversation (an order's, a delegation's
 * result, another device's, the agent's own for a background job), which is then followed too, and
 * carries the conversation's background jobs.
 *
 * Kept by the app model while the app runs, so its [scope] is the app's (main thread); state is
 * Compose snapshot state, and the field's text a [MutableStateFlow] so a link can fill it.
 */
class ChatStore(
    val api: SpaceApi,
    val base: String,
    private val scope: CoroutineScope,
    private val prefs: ChatPrefs = ChatPrefs.Memory(),
    /** A turn ended: what the agent did (an app it installed) may have changed the catalogue. */
    private val onSettled: () -> Unit = {},
) {
    data class Bubble(
        val isUser: Boolean,
        /** What the agent wrote with any note after it, or the person's message. */
        val text: String,
        val tools: List<String> = emptyList(),
        val activity: ChatActivity? = null,
        /**
         * The reply's work in order: text, tool calls, approvals and questions, messages the person
         * added while the turn ran.
         */
        val steps: List<ChatStep> = emptyList(),
        /** How the turn ended when that is not the agent's words: an error, or that it was stopped. */
        val note: String? = null,
        /** Messages added to the running turn that the agent has not read yet. */
        val pending: List<String> = emptyList(),
        /** The images the person sent with the message. */
        val images: List<ChatImage> = emptyList(),
        val live: Boolean = false,
        /** A reply restored from a past session's transcript: its runs of calls open folded. */
        val historic: Boolean = false,
        /** What the agent's tools did, as cards under the reply; a live reply's carry their event's token. */
        val cards: List<ShownCard> = emptyList(),
        /** A turn the agent started by itself to answer a background job. */
        val background: Boolean = false,
        /** Tools refused for want of permission without an approval asked: Grant and retry. */
        val denied: List<String> = emptyList(),
        val id: UUID = UUID.randomUUID(),
    ) {
        val approvals: List<ChatApproval> get() = steps.mapNotNull { it.approval }
        val steers: List<String> get() = steps.filter { it.kind == ChatStepKind.Steer }.map { it.text }
    }

    val draft = MutableStateFlow("")

    /** The shown cards' state, Undo and read-only (docs/chat-cards.md). */
    val cards = ChatCardStore(api, base, scope)

    var bubbles by mutableStateOf<List<Bubble>>(emptyList())
        private set
    var isRunning by mutableStateOf(false)
        private set
    /** Stop was pressed and the turn has not ended yet. */
    var stopping by mutableStateOf(false)
        private set
    var sessions by mutableStateOf<List<ChatSessionInfo>>(emptyList())
        private set
    var error by mutableStateOf<String?>(null)
        private set
    /** The images to go with the next message (docs/panel.md#agent-chat-images). */
    var images by mutableStateOf<List<ChatImage>>(emptyList())
    var imageError by mutableStateOf<String?>(null)
    /** Turns waiting behind the running one. */
    var queued by mutableStateOf(0)
        private set
    /** The conversation's background jobs, as the watch stream last listed them. */
    var jobs by mutableStateOf<List<ChatJob>>(emptyList())
        private set

    /** The session the next message continues; null for a new conversation. */
    var sessionID by mutableStateOf<String?>(null)
        private set
    private var runID: String? = null
    private var turn: Job? = null
    private var history: Job? = null
    // Sign-out invalidates every request; selection changes only invalidate history loads.
    private var generation = 0
    private var selection = 0
    var isOpening by mutableStateOf(false)
        private set

    // The model and permission (Chat.tsx): the shared Claude pick and the permission per Space, the
    // runtime/tier pick per agent; a team member's permission is the team's.

    /** The agent this conversation is with, for the picks; set by the page that shows it. */
    var agent by mutableStateOf<AgentFacts?>(null)
        private set
    private var agentKey = ""
    /** The shared Claude model pick (`chat-model`): "", haiku, sonnet, opus, fable. */
    var appModel by mutableStateOf(prefs.get("chat-model") ?: "")
        private set
    /** This agent's runtime/tier pick (`chat-base-model:<agent>`); "" for the agent's default. */
    var baseModel by mutableStateOf("")
        private set
    /** The permission menu (`chat-perm`): "" asks before changes, acceptEdits, bypassPermissions. */
    var permission by mutableStateOf(prefs.get("chat-perm") ?: "")
        private set
    /** The team (`GET /api/team`); null when it cannot be read (a caller that is not the owner). */
    var team by mutableStateOf<List<Member>?>(null)
        private set
    /** Why the team's permission was not changed. */
    var permError by mutableStateOf<String?>(null)
        private set

    /** Whether this agent picks a runtime and tier (Space Assistant, an agent with options). */
    val picksRuntime: Boolean get() = agent?.let { ChatTurns.picksRuntime(it.app, it.name, it.modelOptions) } ?: false

    /** The team member this agent is, whose one permission the chat shows and changes. */
    val member: Member? get() = agent?.let { ChatTurns.memberOf(team, it.app, it.name, peer) }
    private var peer: String? = null

    /** The permission mode a turn is sent with: the team's for a member, else the menu's. */
    val turnPermission: String get() = member?.let { ChatTurns.chatPermOfTeam(it.permission) } ?: permission

    /**
     * Turns written while one runs that it could not take, each tied to the message it answers so
     * its reply is inserted right after that message. A turn started from universal search carries
     * the shortcut intent it was matched to. The model and permission are those at send time.
     */
    private data class QueuedTurn(
        val bubble: UUID,
        val text: String,
        val images: List<ChatImage> = emptyList(),
        val intentID: String? = null,
        val timezone: String? = null,
        val model: String? = null,
        val permissionMode: String? = null,
    )

    /** A run on the Space to follow: one the agent started by itself, or one started outside this phone. */
    private data class Attach(val runId: String, val background: Boolean, val elsewhere: Boolean)

    private var queue = mutableListOf<QueuedTurn>()
    private var attachQueue = mutableListOf<Attach>()
    private var pending = emptyList<String>()
    private var steersSeen = 0
    private var stopRequested = false
    /** Runs this conversation follows or has followed: their news on the watch stream is not news. */
    private val attached = HashSet<String>()

    /** Runs told by the watch stream whose transcript is being read before they are followed. */
    private val reading = HashSet<String>()
    private var restored = false
    /** After the watch stream reopened: whether the conversation's job list came again. */
    private var jobsResynced: Boolean? = null

    val canSend: Boolean get() = !isOpening && (draft.value.trim().isNotEmpty() || images.isNotEmpty())

    /** The agent the page shows; its runtime/tier pick is read from the phone. */
    fun bind(facts: AgentFacts?, key: String, peer: String?) {
        agent = facts
        this.peer = peer
        if (key != agentKey) {
            agentKey = key
            baseModel = prefs.get("chat-base-model:$key") ?: ""
        }
    }

    /** The shared Claude model for agents without runtime options. */
    fun pickModel(value: String) {
        appModel = value
        prefs.set("chat-model", value)
    }

    /** This agent's runtime/tier; another runtime starts a new conversation (its sessions are that runtime's). */
    fun pickBaseModel(value: String) {
        if (ChatTurns.switchesRuntime(baseModel, value, agent?.runtime) && !isRunning) newChat(keepComposer = true)
        baseModel = value
        prefs.set("chat-base-model:$agentKey", value)
    }

    /** The permission menu: a member's goes to the team; anyone else's is kept on the phone. */
    suspend fun pickPermission(value: String): Boolean {
        member?.let { return setMemberPermission(it, value) }
        permission = value
        prefs.set("chat-perm", value)
        return true
    }

    /** Reads the team, for a member's one permission; a refusal leaves the menu alone. */
    suspend fun loadTeam() {
        team = try {
            Json.decode(api.text("/api/team"), TeamView).members
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            return
        }
    }

    private suspend fun setMemberPermission(m: Member, mode: String): Boolean = try {
        val body = JSONObject().put("members", JSONArray().put(JSONObject().put("role", m.role).put("permission", ChatTurns.teamPermOfChat(mode).wire)))
        team = Json.decode(api.call("PUT", "/api/team", body), TeamView).members
        permError = null
        true
    } catch (e: CancellationException) {
        throw e
    } catch (e: Exception) {
        permError = HubText.get(R.string.chat_perm_team_failed, HubStore.message(e))
        false
    }

    /**
     * After a refusal: raise the tier the refused tool needs and ask the agent to redo the refused
     * step in the same session (Chat.tsx `retryWithPerm`).
     */
    suspend fun grantAndRetry(denied: List<String>, message: String = HubText.get(R.string.chat_retry_message)) {
        val next = ChatTurns.retryPermission(denied, turnPermission)
        if (!pickPermission(next)) return
        send(message)
    }

    /** Adds an image to the next message, or says why it cannot go: four at most, 5 MB each, 10 MB together. */
    fun addImage(image: ChatImage): Boolean {
        val next = images + image
        if (!ChatImage.validate(next)) {
            imageError = HubText.get(R.string.chat_image_limits)
            return false
        }
        images = next
        imageError = null
        return true
    }

    fun removeImage(id: String) {
        images = images.filter { it.id != id }
        imageError = null
    }

    suspend fun loadSessions() {
        val generation = this.generation
        val data = try {
            api.text("$base/sessions")
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            return
        }
        if (generation != this.generation) return
        sessions = try { Hub.rows("sessions", data, ChatSessionInfo) } catch (e: Exception) { emptyList() }
    }

    /**
     * A new conversation. [keepComposer] leaves the field's images as they are: a question asked
     * from universal search starts a chat without taking what is being written here.
     */
    fun newChat(keepComposer: Boolean = false) {
        if (isRunning) return
        selection += 1
        history?.cancel()
        history = null
        isOpening = false
        sessionID = null
        bubbles = emptyList()
        jobs = emptyList()
        cards.clear()
        error = null
        if (!keepComposer) {
            images = emptyList()
            imageError = null
        }
    }

    private fun bubblesOf(stored: List<ChatStored>): List<Bubble> = stored.mapNotNull { m ->
        val user = m.role == "user"
        val work = if (user) emptyList() else m.work
        if (m.text.isNullOrEmpty() && work.isEmpty() && (user || m.cards.isEmpty())) null
        else Bubble(
            isUser = user, text = m.text ?: "", tools = work.filter { it.kind == ChatStepKind.Tool }.map { it.title }, steps = work, historic = !user,
            // A restored card has no token: it shows its items' state, read-only.
            cards = if (user) emptyList() else m.cards,
        )
    }

    private suspend fun transcript(session: String): List<Bubble> =
        bubblesOf(Hub.rows("messages", api.text("$base/sessions/${SpacePath.escape(session)}"), ChatStored))

    private fun before(history: List<Bubble>, message: String?) = ChatTurns.historyBeforeRun(history, message, { it.isUser }, { it.text })

    /** Shows a stored conversation; the next message continues it. A turn running on it is followed. */
    suspend fun open(session: ChatSessionInfo) = coroutineScope {
        if (isRunning) return@coroutineScope
        history?.cancel()
        val selected = ++selection
        val generation = this@ChatStore.generation
        history = currentCoroutineContext()[Job]
        isOpening = true
        fun current() = selected == selection && generation == this@ChatStore.generation
        try {
            agent?.modelOptions?.let { options ->
                val value = ChatTurns.sessionChoice(options, session.runtime, session.model, agent?.runtime)
                baseModel = value
                prefs.set("chat-base-model:$agentKey", value)
            }
            val shown = transcript(session.sid)
            if (!current()) return@coroutineScope
            // A turn running on the session (an order's, another device's): the transcript up to it, then the run followed.
            val run = try {
                ChatRun.list(api.text("$base/runs?recent=0")).firstOrNull { it.running && it.on(session.sid) && it.id !in attached }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                null
            }
            if (!current()) return@coroutineScope
            cards.clear()
            sessionID = session.sid
            jobs = emptyList()
            error = null
            if (run != null && !isRunning) {
                bubbles = before(shown, run.message) + (if (run.background) emptyList() else listOf(Bubble(isUser = true, text = run.message)))
                attach(Attach(run.id, run.background, elsewhere = !run.background))
            } else {
                bubbles = shown
            }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            if (current()) error = HubStore.message(e)
        } finally {
            if (current()) {
                isOpening = false
                history = null
            }
        }
    }

    /**
     * When the chat opens the first time while the app runs: the agent's latest run that still goes,
     * or ended in the last half hour, comes back as the conversation: the session's earlier turns from
     * its transcript, the run's message, then its events replayed and followed (Chat.tsx `restoreRuns`).
     */
    suspend fun restore() {
        if (restored) return
        restored = true
        if (bubbles.isNotEmpty() || isRunning || isOpening) return
        val generation = this.generation
        // The conversation on show when the wait began: the person may open an earlier chat or start
        // a new one meanwhile, and the run then belongs to none of what is on show.
        val selected = selection
        fun still() = generation == this.generation && selected == selection && bubbles.isEmpty() && !isRunning && !isOpening
        val run = try {
            ChatRun.list(api.text("$base/runs?recent=${ChatTurns.RESTORE_RECENT_S}")).firstOrNull()
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            null
        } ?: return
        if (!still() || run.id in attached) return
        var shown = emptyList<Bubble>()
        val session = run.sessionId
        if (session != null) {
            shown = try {
                before(transcript(session), run.message)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                emptyList()
            }
        }
        if (!still() || run.id in attached) return
        attached.add(run.id)
        sessionID = run.sid ?: run.sessionId
        // A turn the agent started by itself has no message of the person's; one that ended is in the transcript already.
        if (run.background) {
            bubbles = shown
            if (run.running) attach(Attach(run.id, background = true, elsewhere = false))
            return
        }
        bubbles = shown + Bubble(isUser = true, text = run.message)
        attach(Attach(run.id, background = false, elsewhere = true))
    }

    /**
     * The agent's `watch` stream while the chat is shown (docs/runtimes.md#background-work): runs
     * starting and ending on this conversation's session, and its job list. A dropped stream opens
     * again; after a gap, what the replay cannot say is read ([resync]). Returns when cancelled.
     */
    suspend fun watch() {
        var gapSince: Long? = null
        var tries = 0
        while (true) {
            try {
                val stream = api.events("GET", "$base/watch")
                gapSince?.let { since -> resync(((System.currentTimeMillis() - since + 999) / 1000).toInt()) }
                gapSince = null
                tries = 0
                stream.messages.collect { message -> WatchNews.parse(message.data)?.let { onNews(it) } }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                // A Space too old for the route, or a refusal: no background work to show.
                if (e is dev.aispace.android.core.SpaceApiError.Http && e.code in 400..499) return
                if (e is dev.aispace.android.core.SpaceApiError && e !is dev.aispace.android.core.SpaceApiError.Http) return
            }
            if (gapSince == null) gapSince = System.currentTimeMillis()
            tries += 1
            delay(minOf(30_000L, 1000L shl minOf(tries, 5)))
        }
    }

    /**
     * After the watch stream reopened: a turn that started and ended within the gap reloads the
     * transcript; a job list the Space no longer sends (restarted, aged out) stops showing jobs as running.
     */
    private suspend fun resync(gapS: Int) {
        jobsResynced = false
        scope.launch {
            delay(2000)
            if (jobsResynced == false && jobs.any { it.running }) jobs = emptyList()
            jobsResynced = null
        }
        val runs = try {
            ChatRun.list(api.text("$base/runs?recent=${gapS + 5}"))
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            return
        }
        for (run in runs.reversed()) if (!run.running) onNews(WatchNews.Run(run))
    }

    /** One piece of the watch stream's news (Chat.tsx `onNews`). */
    internal fun onNews(news: WatchNews) {
        val sid = sessionID ?: return
        when (news) {
            is WatchNews.Jobs -> {
                if (news.sessionId != sid) return
                if (jobsResynced == false) jobsResynced = true
                jobs = news.jobs
                bubbles = bubbles.map { b -> if (!b.isUser && !b.live && b.steps.isNotEmpty()) b.copy(steps = ChatJob.apply(b.steps, news.jobs)) else b }
            }
            is WatchNews.Run -> {
                val run = news.run
                if (!run.on(sid) || run.id in attached) return
                if (!run.running) {
                    // A turn that started and ended unseen: the transcript, which now holds it, replaces what is shown.
                    if (isRunning) return
                    attached.add(run.id)
                    val generation = this.generation
                    scope.launch {
                        val shown = try { transcript(sid) } catch (e: CancellationException) { throw e } catch (e: Exception) { return@launch }
                        if (generation == this@ChatStore.generation && sessionID == sid && !isRunning) bubbles = shown
                    }
                    return
                }
                // A turn of the person's while this conversation follows one is this one's own.
                if (run.trigger != "background" && run.trigger != "delegation" && isRunning) return
                if (run.id in reading) return
                followElsewhere(sid, run)
            }
        }
    }

    /**
     * A turn started elsewhere on the shown session: the transcript up to the run's own message is
     * read first (turns may have come and gone unseen), then the run's message and its events. A turn
     * the agent started by itself, or one arriving while another is followed, goes after what is shown.
     */
    private fun followElsewhere(sid: String, run: ChatRun) {
        val next = Attach(run.id, run.background, elsewhere = !run.background)
        val own = if (run.background) emptyList() else listOf(Bubble(isUser = true, text = run.message))
        if (run.background || isRunning) {
            bubbles = bubbles + own
            if (isRunning) queueAttach(next) else attach(next)
            return
        }
        val generation = this.generation
        // Marked attached only once it is begun or queued: a run dropped on the way (another thread
        // opened meanwhile) stays news for the next time it is told, or for that thread's own open.
        reading.add(run.id)
        scope.launch {
            val shown = try {
                transcript(sid)
            } catch (e: CancellationException) {
                reading.remove(run.id)
                throw e
            } catch (e: Exception) {
                null
            }
            reading.remove(run.id)
            if (generation != this@ChatStore.generation || sessionID != sid || run.id in attached) return@launch
            if (isRunning) {
                bubbles = bubbles + own
                queueAttach(next)
                return@launch
            }
            bubbles = (shown?.let { before(it, run.message) } ?: bubbles) + own
            attach(next)
        }
    }

    /**
     * Sends the field (and its images). [intentID] and [timezone] name the shortcut intent universal
     * search matched the text to (docs/shortcuts.md); such a turn keeps its own route, so while a
     * turn runs it is queued rather than added to it.
     */
    fun send(intentID: String? = null, timezone: String? = null) {
        val text = draft.value.trim()
        val images = this.images
        if (isOpening || (text.isEmpty() && images.isEmpty())) return
        draft.value = ""
        this.images = emptyList()
        imageError = null
        submit(text, images, intentID, timezone)
    }

    /**
     * Sends [text] as it is, leaving the field and its images alone: a question asked from
     * universal search must not take what is being written here, nor send its images.
     */
    fun send(text: String, intentID: String? = null, timezone: String? = null) {
        val question = text.trim()
        if (isOpening || question.isEmpty()) return
        submit(question, emptyList(), intentID, timezone)
    }

    private fun submit(text: String, images: List<ChatImage>, intentID: String?, timezone: String?) {
        error = null
        val turn = QueuedTurn(
            UUID.randomUUID(), text, images, intentID, timezone,
            model = ChatTurns.model(picksRuntime, appModel, baseModel),
            permissionMode = turnPermission.ifEmpty { null },
        )
        // A message written while a turn runs joins that turn (docs/runtimes.md#live-chat); a turn
        // that cannot take it is queued and sent next.
        if (isRunning) {
            if (intentID != null || queue.isNotEmpty() || stopRequested) enqueue(turn) else steer(turn)
            return
        }
        bubbles = bubbles + Bubble(isUser = true, text = text, images = images, id = turn.bubble)
        start(turn)
    }

    /**
     * The person's answer to one of the running turn's approvals; null once it reached the Space. A
     * question is answered with allow and its [answers]; without answers it is skipped.
     */
    suspend fun answer(requestID: String, allow: Boolean, answers: Map<String, List<String>>? = null): String? {
        val run = runID ?: return HubText.get(R.string.chat_no_turn)
        val body = JSONObject().put("decision", if (allow) "allow" else "deny")
        if (answers != null) {
            val map = JSONObject()
            for ((id, list) in answers) map.put(id, JSONArray(list))
            body.put("answers", map)
        }
        return try {
            api.call("POST", "$base/runs/${SpacePath.escape(run)}/approvals/${SpacePath.escape(requestID)}", body)
            null
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            HubText.get(R.string.chat_answer_failed, HubStore.message(e))
        }
    }

    /** Hands the message to the running turn; when that is refused it becomes the next turn. */
    private fun steer(turn: QueuedTurn) {
        val run = runID
        if (run == null) {
            enqueue(turn)
            drain()
            return
        }
        val selection = this.selection
        // An image-only message is named by its count, as the panel does.
        val text = turn.text.ifEmpty { "🖼 ×${turn.images.size}" }
        markPending(text, true)
        scope.launch {
            try {
                val body = JSONObject().put("message", turn.text)
                if (turn.images.isNotEmpty()) body.put("images", ChatImage.array(turn.images))
                api.call("POST", "$base/runs/${SpacePath.escape(run)}/steer", body)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                // The person moved to another thread while the answer was on its way: the message
                // belongs to the one that is gone, not to the new one.
                if (selection != this@ChatStore.selection) return@launch
                if (!ChatSteer.refused(e)) {
                    // No answer (a timeout, a dropped link): the turn may have taken it, so it is not
                    // sent again; it stays waiting in the reply and the person is told.
                    error = HubText.get(R.string.chat_steer_unsure, HubStore.message(e))
                    return@launch
                }
                markPending(text, false)
                enqueue(turn)
                drain()
            }
        }
    }

    private fun markPending(text: String, add: Boolean) {
        if (add) {
            pending = pending + text
        } else {
            val at = pending.lastIndexOf(text)
            if (at >= 0) pending = pending.filterIndexed { i, _ -> i != at }
        }
        val live = bubbles.indexOfLast { !it.isUser && it.live }
        if (live >= 0) bubbles = bubbles.toMutableList().also { it[live] = it[live].copy(pending = pending) }
    }

    /// The reply took one added message in: its text names it.
    private fun takePending(text: String) {
        val at = pending.indexOf(text)
        if (at >= 0) pending = pending.filterIndexed { i, _ -> i != at }
    }

    private fun enqueue(turn: QueuedTurn) {
        bubbles = bubbles + Bubble(isUser = true, text = turn.text, images = turn.images, id = turn.bubble)
        queue.add(turn)
        queued = queue.size
    }

    /// Starts the next waiting turn when nothing runs.
    private fun drain() {
        if (isRunning) return
        val next = if (queue.isEmpty()) null else queue.removeAt(0)
        queued = queue.size
        if (next != null) start(next)
    }

    private fun begin(index: Int, reply: Bubble) {
        val list = bubbles.toMutableList()
        list.add(index, reply)
        bubbles = list
        isRunning = true
        stopRequested = false
        stopping = false
        pending = emptyList()
        steersSeen = 0
    }

    private fun start(turn: QueuedTurn) {
        // A queued turn's reply belongs right after its own message: with two waiting, appending it
        // at the end would separate each message from the turn that answers it.
        val at = bubbles.indexOfFirst { it.id == turn.bubble }
        val index = if (at >= 0) at + 1 else bubbles.size
        runID = null
        begin(index, Bubble(isUser = false, text = "", activity = ChatActivity.Starting, live = true))
        val generation = this.generation
        this.turn = scope.launch { follow(turn, null, index, generation) }
    }

    private fun queueAttach(next: Attach) {
        attached.add(next.runId)
        attachQueue.add(next)
    }

    /** Follows a run already on the Space: its events replayed from the start, then live. */
    private fun attach(run: Attach) {
        val index = bubbles.size
        runID = run.runId
        attached.add(run.runId)
        begin(index, Bubble(isUser = false, text = "", activity = if (run.background) ChatActivity.Background else ChatActivity.Reconnecting, live = true, background = run.background))
        val generation = this.generation
        this.turn = scope.launch { follow(null, run, index, generation) }
    }

    private suspend fun follow(turn: QueuedTurn?, run: Attach?, index: Int, generation: Int) {
        var reply = ChatReply(activity = if (run?.background == true) ChatActivity.Background else if (run != null) ChatActivity.Reconnecting else ChatActivity.Starting)
        fun show() {
            if (generation != this.generation) return
            val list = bubbles
            if (index !in list.indices) return
            while (steersSeen < reply.consumedSteers.size) {
                takePending(reply.consumedSteers[steersSeen])
                steersSeen += 1
            }
            bubbles = list.toMutableList().also {
                it[index] = it[index].copy(
                    text = shown(reply),
                    tools = reply.tools,
                    activity = reply.activity,
                    steps = ChatJob.apply(reply.steps, jobs),
                    cards = reply.cards,
                    note = note(reply),
                    pending = pending,
                    denied = reply.denied,
                )
            }
        }
        try {
            val first = if (turn != null) {
                val body = JSONObject().put("message", turn.text).put("interactive", true)
                if (turn.images.isNotEmpty()) body.put("images", ChatImage.array(turn.images))
                turn.intentID?.let { body.put("intentId", it) }
                turn.timezone?.let { body.put("timezone", it) }
                turn.model?.let { body.put("model", it) }
                turn.permissionMode?.let { body.put("permissionMode", it) }
                sessionID?.let { body.put("sessionId", it) }
                api.events("POST", "$base/chat", body).also { stream ->
                    runID = stream.runId
                    stream.runId?.let { attached.add(it) }
                    // Stop was pressed before the Space named the run: send it now that it has.
                    if (stopRequested && generation == this.generation) stream.runId?.let { sendStop(it) }
                }
            } else null
            // Never repeat the POST: the Space may already be executing that turn.
            reply = RunFollow.follow(api, base, { runID }, first?.messages, HubText.get(R.string.chat_connection_lost), reply) {
                reply = it
                show()
            }
        } catch (e: CancellationException) {
            // Cancelled (the Space was removed): end the turn as it stands, then stop.
            finishTurn(reply, generation, index)
            throw e
        } catch (e: Exception) {
            reply = reply.copy(note = "⚠️ " + HubStore.message(e))
        }
        reply = reply.settled().copy(activity = null)
        show()
        finishTurn(reply, generation, index)
    }

    private fun finishTurn(reply: ChatReply, generation: Int, index: Int) {
        if (generation != this.generation) return
        sessionID = reply.sessionID ?: sessionID
        runID = null
        pending = emptyList()
        if (index in bubbles.indices) {
            bubbles = bubbles.toMutableList().also {
                it[index] = it[index].copy(
                    text = shown(reply),
                    tools = reply.tools,
                    steps = ChatJob.apply(reply.steps, jobs),
                    cards = reply.cards,
                    note = note(reply),
                    pending = emptyList(),
                    activity = null,
                    live = false,
                    denied = reply.denied,
                )
            }
        }
        onSettled()
        // A turn the agent started by itself runs next; then a message that could not join this turn, in order.
        val attach = if (attachQueue.isEmpty()) null else attachQueue.removeAt(0)
        if (attach != null) {
            attach(attach)
            return
        }
        val next = if (queue.isEmpty()) null else queue.removeAt(0)
        queued = queue.size
        if (next != null) start(next) else {
            stopRequested = false
            stopping = false
            isRunning = false
        }
    }

    /**
     * Stops the run on the Space; the stream then ends by itself. Before the Space has named the
     * new run, the stop is sent as soon as it does (`follow`).
     */
    fun stop() {
        if (!isRunning || stopping) return
        stopRequested = true
        stopping = true
        val run = runID ?: return
        sendStop(run)
    }

    /** A stop the Space did not take is said, and Stop can be pressed again. */
    private fun sendStop(run: String) {
        val generation = this.generation
        scope.launch {
            try {
                api.call("POST", "$base/runs/${SpacePath.escape(run)}/stop", JSONObject())
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                if (generation != this@ChatStore.generation || runID != run) return@launch
                error = HubStore.message(e)
                stopRequested = false
                stopping = false
            }
        }
    }

    /** Clears this phone's conversation on sign-out or removal; the server run itself goes on. */
    fun cancel() {
        generation += 1
        selection += 1
        history?.cancel()
        history = null
        turn?.cancel()
        turn = null
        isOpening = false
        isRunning = false
        sessionID = null
        runID = null
        queue.clear()
        attachQueue.clear()
        queued = 0
        attached.clear()
        reading.clear()
        pending = emptyList()
        stopRequested = false
        stopping = false
        draft.value = ""
        images = emptyList()
        imageError = null
        bubbles = emptyList()
        jobs = emptyList()
        cards.clear()
        sessions = emptyList()
        error = null
        team = null
        permError = null
    }

    /** The reply as text: the agent's words, its note, and that it was stopped. */
    private fun shown(reply: ChatReply): String = if (reply.stopped) {
        listOf(reply.text, HubText.get(R.string.chat_stopped)).filter { it.isNotEmpty() }.joinToString("\n\n")
    } else {
        reply.text
    }

    /** What the reply says beside the agent's words, drawn after its steps. */
    private fun note(reply: ChatReply): String? =
        listOfNotNull(reply.note, if (reply.stopped) HubText.get(R.string.chat_stopped) else null).joinToString("\n\n").ifEmpty { null }
}
