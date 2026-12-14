package dev.aispace.android.live

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import dev.aispace.android.R
import dev.aispace.android.core.ChatImage
import dev.aispace.android.core.ChatStep
import dev.aispace.android.core.ChatStored
import dev.aispace.android.core.DelegationView
import dev.aispace.android.core.Hub
import dev.aispace.android.core.Json
import dev.aispace.android.core.OrderView
import dev.aispace.android.core.OrdersListView
import dev.aispace.android.core.OrdersRules
import dev.aispace.android.core.ScheduleProposal
import dev.aispace.android.core.ScheduleView
import dev.aispace.android.core.Schedule
import dev.aispace.android.core.SeenRecord
import dev.aispace.android.core.SpaceApi
import dev.aispace.android.core.SpaceApiError
import dev.aispace.android.core.SpacePath
import dev.aispace.android.core.TeamView
import dev.aispace.android.core.TopicDetail
import dev.aispace.android.core.TopicView
import dev.aispace.android.core.arr
import dev.aispace.android.core.delegation
import dev.aispace.android.core.long
import dev.aispace.android.core.obj
import dev.aispace.android.core.str
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import org.json.JSONArray
import org.json.JSONObject
import java.util.UUID

/** The route base of `<app>/<agent>` on this Space, or on the peer [machine] names (src/web/run-follow.ts `agentPath`). */
fun agentPath(agent: String, machine: String? = null): String {
    val parts = agent.split("/")
    val app = parts.getOrElse(0) { "" }
    val name = parts.getOrElse(1) { "" }
    val prefix = if (!machine.isNullOrEmpty()) "/api/peers/${SpacePath.escape(machine)}" else "/api"
    return "$prefix/agents/${SpacePath.escape(app)}/${SpacePath.escape(name)}"
}

/** Where the desk keeps what the person has seen: per Space, on the phone. */
interface SeenStorage {
    fun read(): String?
    fun write(value: String)
}

/**
 * Orders, the agent command desk (docs/orders.md#the-command-desk-page-as-built): the topics of the
 * open list or the archive, the team, the runtimes of this Space's agents, the settings, and every
 * change the desk makes. The page polls [refresh] every five seconds while it is on show and the
 * app in front (src/web/orders/Orders.tsx `pollWhileVisible`); nothing runs otherwise.
 */
class OrdersStore(api: SpaceApi, scope: CoroutineScope, private val seenStorage: SeenStorage? = null) : HubStore(api, scope) {
    var list by mutableStateOf<OrdersListView?>(null)
        private set
    var archived by mutableStateOf(false)
        private set

    /** `GET /api/team`; null until read, or when the Space refused it (owner-only: [teamRefused]). */
    var team by mutableStateOf<TeamView?>(null)
        private set
    var teamRefused by mutableStateOf(false)
        private set

    /** The Space refused a change to the settings (owner-only): the page shows them read-only. */
    var settingsRefused by mutableStateOf(false)
        private set

    /** This Space's agents' runtimes, by agent id (`GET /api/agents`), for what the lead's next turn runs on. */
    var runtimes by mutableStateOf<Map<String, String>>(emptyMap())
        private set

    var seen by mutableStateOf(OrdersRules.parseSeen(seenStorage?.read()))
        private set

    /** Local changes made so far: a list read that left before the latest one is out of date. */
    private var changes = 0L

    /** List reads started so far, numbered in the order they left. */
    private var reads = 0L

    /** The number of the read [list] came from (0 before the first). */
    var listRead by mutableStateOf(0L)
        private set

    /**
     * The last list read started so far: a screen opened now trusts only a [list] whose [listRead] is
     * above it, since an older read may have left before what the screen shows existed.
     */
    fun readMark(): Long = reads

    /**
     * A change the Space took (or may have taken) was made here, or one is about to be shown (a
     * schedule's run, the archive switch): every list read already on its way is dropped and the
     * list is read again.
     */
    fun noteChange() {
        changes += 1
        refreshLater()
    }

    override suspend fun load() {
        val shown = archived
        val since = changes
        val mine = ++reads
        val next = api.get("/api/orders" + if (shown) "?archived=1" else "", OrdersListView)
        // A read that left before a later change (or switch) may lack what it made: the read the
        // change asked for follows (refresh() coalesces it), so this one is dropped.
        if (shown != archived || since != changes) return
        list = next
        listRead = mine
    }

    /** The open list or the archive; the list is read again. */
    fun showArchived(on: Boolean) {
        if (on == archived) return
        archived = on
        list = null
        noteChange()
    }

    /** The team and the agents' runtimes, once per opening of the page. */
    suspend fun loadTeam() {
        try {
            team = api.get("/api/team", TeamView)
            teamRefused = false
        } catch (e: CancellationException) {
            throw e
        } catch (e: SpaceApiError.AuthenticationRequired) {
            // The list was read with the same session: a 403 here is the owner-only route refusing.
            team = null
            teamRefused = true
        } catch (e: Exception) {
            team = null
        }
        try {
            val o = Json.requireObj(api.text("/api/agents"))
            val a = o.arr("agents") ?: JSONArray()
            runtimes = (0 until a.length()).mapNotNull { i ->
                val x = a.optJSONObject(i) ?: return@mapNotNull null
                if (x.str("peer") != null) null else x.str("id")?.let { id -> x.str("runtime")?.let { id to it } }
            }.toMap()
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            runtimes = emptyMap()
        }
    }

    /** Polls the list every five seconds until cancelled: the page runs it only while it is on show. */
    suspend fun poll(everyMs: Long = 5_000) {
        while (true) {
            refresh()
            delay(everyMs)
        }
    }

    /** An open topic is read: what it says now is seen. */
    fun markSeen(topic: TopicView) {
        val next = OrdersRules.markSeen(seen, topic.id, topic.lastActiveAt)
        if (next === seen) return
        seen = next
        seenStorage?.write(next.json())
    }

    fun isUnread(topic: TopicView): Boolean = OrdersRules.isUnread(seen, topic.id, topic.lastActiveAt)

    // Changes

    /** What a new order carries besides its words. */
    data class NewOrder(
        val text: String,
        val image: ChatImage? = null,
        val topic: Long? = null,
        val to: String? = null,
        val model: String? = null,
        val mode: String? = null,
        val effort: String? = null,
        val queue: Boolean = false,
        /** The order's id, the same on every retry of it: the Space takes an order once per id. */
        val id: String = UUID.randomUUID().toString(),
    )

    /** `POST /api/orders`: the order as the Space took it. Throws when it was not taken. */
    suspend fun send(order: NewOrder): OrderView {
        val body = JSONObject().put("text", order.text).put("id", order.id)
        order.image?.let { body.put("image", JSONObject().put("mediaType", it.mediaType).put("data", java.util.Base64.getEncoder().encodeToString(it.bytes))) }
        if (order.topic != null) body.put("topic", order.topic) else {
            order.to?.takeIf { it != "director" }?.let { body.put("to", it) }
            order.model?.let { body.put("model", it) }
            order.mode?.let { body.put("mode", it) }
            order.effort?.let { body.put("effort", it) }
        }
        if (order.queue) body.put("when", "queue")
        val answer = try {
            Json.requireObj(api.send("POST", "/api/orders", body))
        } catch (e: Exception) {
            // It may have been taken all the same (a lost answer): reads already out are not trusted.
            if (e !is CancellationException) noteChange()
            throw e
        }
        val sent = answer.obj("order")?.let { OrderView.from(it) } ?: throw SpaceApiError.InvalidResponse
        noteChange()
        return sent
    }

    /** `PATCH /api/orders/topics/:id` with any of title, archived, model, mode, effort (JSON null clears). */
    suspend fun patchTopic(id: Long, body: JSONObject) {
        try {
            api.send("PATCH", "/api/orders/topics/$id", body)
        } finally {
            noteChange()
        }
    }

    /** An order's own actions: `now` (send a queued one now), `resend`, `move` to a new topic, `delete`. */
    suspend fun orderAction(id: Long, action: String, title: String? = null) {
        when (action) {
            "delete" -> api.send("DELETE", "/api/orders/$id", JSONObject())
            "move" -> api.send("POST", "/api/orders/$id/move", JSONObject().put("title", title ?: ""))
            else -> api.send("POST", "/api/orders/$id/$action", JSONObject())
        }
        noteChange()
    }

    /** The topic an order belongs to (a link, a schedule's last run). */
    suspend fun topicOfOrder(id: Long): TopicView? =
        Json.requireObj(api.text("/api/orders/$id")).obj("topic")?.let { TopicView.from(it) }

    /** `PUT /api/orders/settings` (owner-only). */
    suspend fun saveSettings(topicDays: Int? = null, notify: String? = null) {
        val body = JSONObject()
        topicDays?.let { body.put("topicDays", it) }
        notify?.let { body.put("notify", it) }
        try {
            api.send("PUT", "/api/orders/settings", body)
        } catch (e: SpaceApiError.AuthenticationRequired) {
            settingsRefused = true
            throw e
        }
        refreshLater()
    }

    /** `PUT /api/team` (owner-only): the team as it is after the change. */
    suspend fun saveTeam(body: JSONObject) {
        try {
            team = Json.decode(api.send("PUT", "/api/team", body), TeamView)
        } catch (e: SpaceApiError.AuthenticationRequired) {
            teamRefused = true
            throw e
        }
    }

    /** `POST /api/delegations/:id/stop`. */
    suspend fun stopDelegation(id: Long) {
        api.send("POST", "/api/delegations/$id/stop", JSONObject())
        noteChange()
    }

    /** One delegation with its notes, for a restored transcript's step. */
    suspend fun delegation(id: Long): DelegationView? = api.delegation(id)
}

/**
 * One agent run followed while it runs (src/web/run-follow.ts `useLiveRun`): `GET <base>/runs/<id>`
 * says whether it still runs; if it does, its events become steps until it ends. [pause] stops
 * following (the page went under or the app to the background); [follow] with the same run picks it
 * up again from its replay.
 */
class LiveRun(private val api: SpaceApi, private val scope: CoroutineScope, private val retryPause: (suspend (Long) -> Unit)? = null) {
    var steps by mutableStateOf<List<ChatStep>>(emptyList())
        private set
    var live by mutableStateOf(false)
        private set
    /** The run's own message, to cut the transcript at. */
    var message by mutableStateOf<String?>(null)
        private set
    var startedAt by mutableStateOf<Long?>(null)
        private set
    var error by mutableStateOf<String?>(null)
        private set
    /** The words of the run so far, for the lead's reply. */
    var text by mutableStateOf("")
        private set

    var base: String? = null
        private set
    var runId: String? = null
        private set
    private var job: Job? = null

    /** Follows [runId] at [base] while [active]; the same run already followed is left alone. [onEnd] runs once when it ends while followed. */
    fun follow(base: String?, runId: String?, active: Boolean, onEnd: () -> Unit = {}) {
        val same = base == this.base && runId == this.runId
        if (same && (job?.isActive == true || !active)) return
        job?.cancel()
        job = null
        this.base = base
        this.runId = runId
        if (!same) reset()
        if (base == null || runId == null || !active) {
            live = false
            return
        }
        job = scope.launch {
            try {
                // The first read is tried again as a reopen is: after the app comes back from the
                // background it often fails once, and the run would look ended while it goes on.
                val run = Json.requireObj(RunFollow.retrying(retryPause) { api.text("$base/runs/${SpacePath.escape(runId)}") }).obj("run")
                if (run?.str("status") != "running") {
                    live = false
                    return@launch
                }
                message = run.str("message")
                startedAt = run.long("startedAt")
                live = true
                error = null
                var reply = RunFollow.follow(api, base, { runId }, null, HubText.get(R.string.chat_connection_lost)) {
                    steps = it.steps
                    text = it.text
                }
                reply = reply.settled()
                steps = reply.steps
                text = reply.text
                live = false
                onEnd()
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                live = false
                error = HubStore.message(e)
            }
        }
    }

    private fun reset() {
        steps = emptyList()
        live = false
        message = null
        startedAt = null
        error = null
        text = ""
    }

    /** Stops following (the run itself goes on); a later [follow] of the same run reads it again. */
    fun pause() {
        job?.cancel()
        job = null
    }

    /** `POST <base>/runs/<id>/stop`. */
    suspend fun stop() {
        val b = base ?: return
        val r = runId ?: return
        api.send("POST", "$b/runs/${SpacePath.escape(r)}/stop", JSONObject())
    }

    /** The person's answer to the run's approval or question; null once it reached the Space, else why not. */
    suspend fun answer(requestId: String, allow: Boolean, answers: Map<String, List<String>>?): String? {
        val b = base ?: return HubText.get(R.string.chat_no_turn)
        val r = runId ?: return HubText.get(R.string.chat_no_turn)
        val body = JSONObject().put("decision", if (allow) "allow" else "deny")
        if (answers != null) {
            val map = JSONObject()
            for ((id, list) in answers) map.put(id, JSONArray(list))
            body.put("answers", map)
        }
        return try {
            api.send("POST", "$b/runs/${SpacePath.escape(r)}/approvals/${SpacePath.escape(requestId)}", body)
            null
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            HubText.get(R.string.chat_answer_failed, HubStore.message(e))
        }
    }

    /** A line added to the running turn through its own steer route (a delegate's). */
    suspend fun steer(message: String) {
        val b = base ?: return
        val r = runId ?: return
        api.call("POST", "$b/runs/${SpacePath.escape(r)}/steer", JSONObject().put("message", message))
    }
}

/**
 * The open topic (src/web/orders/Orders.tsx `useTopicData`): its orders, delegations and imported room, the
 * lead's transcript, and the lead's running turn followed. Read again whenever the topic changes in
 * the list (a turn ended, an order came in, one was queued).
 */
class TopicConversation(val api: SpaceApi, private val scope: CoroutineScope, val id: Long) {
    var detail by mutableStateOf<TopicDetail?>(null)
        private set
    /** The lead's transcript; null while the first read is out. */
    var messages by mutableStateOf<List<ChatStored>?>(null)
        private set
    var error by mutableStateOf<String?>(null)
    val run = LiveRun(api, scope)
    private var request = 0
    private var readKey: List<Any?>? = null

    /** Reads the topic when [topic] changed since the last read (or [force]). */
    fun load(topic: TopicView, force: Boolean = false) {
        val key = listOf(topic.lastActiveAt, topic.state, topic.sessionId, topic.queued, topic.orders)
        if (!force && key == readKey) return
        readKey = key
        val mine = ++request
        scope.launch {
            try {
                val d = api.get("/api/orders/topics/${topic.id}", TopicDetail)
                if (mine == request) {
                    detail = d
                    error = null
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                if (mine == request) error = HubStore.message(e)
            }
        }
        val session = topic.sessionId
        if (session == null) {
            messages = emptyList()
            return
        }
        // The conversation is the lead's: the Director's, or the member's the topic was given to.
        scope.launch {
            val lead = OrdersRules.leadOf(topic)
            val m = try {
                Hub.rows("messages", api.text("${agentPath(lead.agent)}/sessions/${SpacePath.escape(session)}"), ChatStored)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                emptyList()
            }
            if (mine == request) messages = m
        }
    }

    /** Follows the lead's turn while the topic works or waits; at its end the list and the topic are read again. */
    fun followRun(topic: TopicView, onEnd: () -> Unit) {
        val watching = topic.runId != null && (topic.state == dev.aispace.android.core.TopicState.Working || topic.state == dev.aispace.android.core.TopicState.NeedsYou)
        run.follow(agentPath(OrdersRules.leadOf(topic).agent), topic.runId, watching) {
            load(topic, force = true)
            onEnd()
        }
    }
}

/**
 * An open delegation drawn as the delegate's own conversation (src/web/orders/Orders.tsx `useDelegateData`):
 * the delegate's session, read from its agent's route (through the peer route on another machine),
 * read again when the delegation's state, run or session changes and when its followed run ends;
 * its running turn followed.
 */
class DelegateConversation(val api: SpaceApi, private val scope: CoroutineScope, val id: Long) {
    var messages by mutableStateOf<List<ChatStored>?>(null)
        private set
    /** The session could not be read: the brief and the result stand in. */
    var unread by mutableStateOf(false)
        private set
    val run = LiveRun(api, scope)
    private var readKey: List<Any?>? = null
    private var ends = 0

    fun load(d: DelegationView, onChanged: () -> Unit) {
        val base = agentPath(d.to.agent, d.to.machine)
        run.follow(base, d.to.runId, !d.ended) {
            ends += 1
            load(d, onChanged)
            onChanged()
        }
        val key = listOf(d.id, d.to.session, d.state, d.to.runId, ends)
        if (key == readKey) return
        readKey = key
        val session = d.to.session
        if (session == null) {
            messages = emptyList()
            return
        }
        scope.launch {
            try {
                messages = Hub.rows("messages", api.text("$base/sessions/${SpacePath.escape(session)}"), ChatStored)
                unread = false
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                if (messages == null) messages = emptyList()
                unread = true
            }
        }
    }
}

/** Scheduled orders (docs/orders.md#scheduled-orders): the list, and each change to it. */
class SchedulesStore(api: SpaceApi, scope: CoroutineScope) : HubStore(api, scope) {
    var schedules by mutableStateOf<List<ScheduleView>>(emptyList())
        private set

    override suspend fun load() {
        schedules = Hub.rows("schedules", api.text("/api/orders/schedules"), ScheduleView)
    }

    /** What a schedule's form sends. */
    data class Draft(val title: String, val text: String, val schedule: Schedule, val into: String = "new", val to: String? = null, val model: String? = null) {
        fun json(): JSONObject = JSONObject().put("title", title).put("text", text).put("schedule", schedule.json()).put("into", into)
            .put("to", to ?: JSONObject.NULL).put("model", model ?: JSONObject.NULL)
    }

    suspend fun create(d: Draft) {
        api.send("POST", "/api/orders/schedules", d.json())
        refresh()
    }

    suspend fun update(id: Long, body: JSONObject) {
        api.send("PATCH", "/api/orders/schedules/$id", body)
        refresh()
    }

    suspend fun delete(id: Long) {
        api.send("DELETE", "/api/orders/schedules/$id", JSONObject())
        refresh()
    }

    /** Runs it now: the order it sent. */
    suspend fun runNow(id: Long): Long? {
        val o = Json.requireObj(api.send("POST", "/api/orders/schedules/$id/run", JSONObject()))
        refresh()
        return o.obj("order")?.long("id")
    }

    /** The model's reading of the person's words; [SpaceApiError.Http] 422 with why when no time was understood. */
    suspend fun propose(text: String, timezone: String): ScheduleProposal {
        val o = Json.requireObj(api.send("POST", "/api/orders/schedules/propose", JSONObject().put("text", text).put("timezone", timezone)))
        return o.obj("proposal")?.let { ScheduleProposal.from(it) } ?: throw SpaceApiError.InvalidResponse
    }
}
