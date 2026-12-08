package dev.aispace.android.core

import org.json.JSONArray
import org.json.JSONObject

/*
 * The shapes the Orders routes answer (docs/orders.md, src/space/orders/api.ts, src/space/team/api.ts,
 * src/space/agents/delegation-view.ts), as the web desk reads them (src/web/orders-rules.ts). Every
 * reader is lenient the way the panel is: a field the Space leaves out takes the panel's default.
 */

enum class TopicState(val wire: String) {
    Working("working"), NeedsYou("needs-you"), Done("done"), Failed("failed");

    companion object {
        fun of(s: String?): TopicState = entries.firstOrNull { it.wire == s } ?: Done
    }
}

enum class Permission(val wire: String) {
    Ask("ask"), Edit("edit"), Full("full");

    companion object {
        fun of(s: String?): Permission = entries.firstOrNull { it.wire == s } ?: Ask
    }
}

/** `{ zh?: { title? } }` of a member or a lead: the Chinese name, when it has one. */
private fun zhTitle(o: JSONObject): String? = o.obj("i18n")?.obj("zh")?.str("title")?.takeIf { it.isNotEmpty() }

/** Who leads a topic: the Director's row, or the member it was given to (`role: ""` once that member was removed). */
data class LeadView(
    val agent: String,
    val role: String,
    val title: String,
    val zhTitle: String? = null,
    val permission: Permission = Permission.Ask,
) {
    companion object : JsonReader<LeadView> {
        override fun from(o: JSONObject): LeadView? { return LeadView(
            agent = o.str("agent") ?: return null,
            role = o.str("role") ?: "",
            title = o.str("title") ?: "",
            zhTitle = zhTitle(o),
            permission = Permission.of(o.str("permission")),
        ) }
    }
}

/** One entry of a delegation's record: the brief, an added message, the stop, the result. */
data class DelegationNote(
    val seq: Int,
    val at: String,
    val kind: String,
    val text: String,
    /** `say`: the runtime took the message into the running turn. */
    val taken: Boolean? = null,
    /** `say`: when the runtime reported the agent read it. */
    val readAt: String? = null,
    /** `say` not taken: why; `stop`: who stopped it; `result`: how it reached the delegator. */
    val reason: String? = null,
) {
    companion object : JsonReader<DelegationNote> {
        override fun from(o: JSONObject): DelegationNote? { return DelegationNote(
            seq = o.int("seq") ?: 0,
            at = o.str("at") ?: "",
            kind = o.str("kind") ?: return null,
            text = o.str("text") ?: "",
            taken = o.bool("taken"),
            readAt = o.str("readAt"),
            reason = o.str("reason"),
        ) }
    }
}

/** A delegation as the routes, the run event and the panel see it (src/space/agents/delegation-view.ts). */
data class DelegationView(
    val id: Long,
    val label: String = "Delegation #$id",
    val fromAgent: String = "",
    val fromSession: String? = null,
    val to: To,
    /** `running`, `waiting`, `done`, `error`, `stopped`, `timeout`, `interrupted`. */
    val state: String = "running",
    val permission: Permission = Permission.Ask,
    val orderId: Long? = null,
    val continued: Long? = null,
    val createdAt: String = "",
    val endedAt: String? = null,
    val notes: List<DelegationNote> = emptyList(),
    /** `steered`, `turn`, `held`, or null. */
    val delivered: String? = null,
    val asking: List<String> = emptyList(),
    val unreachableSince: String? = null,
) {
    data class To(
        val agent: String,
        val role: String = "",
        val title: String = "",
        val machine: String = "",
        val session: String? = null,
        val runId: String? = null,
    )

    val ended: Boolean get() = state in DelegationRules.ENDED

    companion object : JsonReader<DelegationView> {
        override fun from(o: JSONObject): DelegationView? {
            val to = o.obj("to") ?: return null
            return DelegationView(
                id = o.long("id") ?: return null,
                label = o.str("label") ?: "Delegation #${o.long("id")}",
                fromAgent = o.obj("from")?.str("agent") ?: "",
                fromSession = o.obj("from")?.str("session"),
                to = To(
                    agent = to.str("agent") ?: "",
                    role = to.str("role") ?: "",
                    title = to.str("title") ?: "",
                    machine = to.str("machine") ?: "",
                    session = to.str("session"),
                    runId = to.str("runId"),
                ),
                state = o.str("state") ?: "running",
                permission = Permission.of(o.str("permission")),
                orderId = o.long("orderId"),
                continued = o.long("continued"),
                createdAt = o.str("createdAt") ?: "",
                endedAt = o.str("endedAt"),
                notes = Json.lossy(o.arr("notes"), DelegationNote),
                delivered = o.str("delivered"),
                asking = o.strings("asking") ?: emptyList(),
                unreachableSince = o.str("unreachableSince"),
            )
        }
    }
}

/** A topic as `GET /api/orders` lists it. */
data class TopicView(
    val id: Long,
    val title: String,
    val sessionId: String? = null,
    val runId: String? = null,
    val state: TopicState = TopicState.Done,
    val summary: String = "",
    val createdAt: String = "",
    val lastActiveAt: String = "",
    val archived: Boolean = false,
    val orders: Int? = null,
    val asking: List<String> = emptyList(),
    val delegations: List<DelegationView> = emptyList(),
    val full: Boolean = false,
    /** The topic's own model for its next turn; null: the lead's setting. */
    val model: String? = null,
    /** The runtime its conversation runs on, when it has one. */
    val runtime: String? = null,
    /** Its lead; absent only from an older Space, read as the Director. */
    val lead: LeadView? = null,
    /** `plan`, or null. */
    val mode: String? = null,
    val effort: String? = null,
    /** How many of its waiting orders were queued for the next turn. */
    val queued: Int = 0,
) {
    companion object : JsonReader<TopicView> {
        override fun from(o: JSONObject): TopicView? { return TopicView(
            id = o.long("id") ?: return null,
            title = o.str("title") ?: "",
            sessionId = o.str("sessionId"),
            runId = o.str("runId"),
            state = TopicState.of(o.str("state")),
            summary = o.str("summary") ?: "",
            createdAt = o.str("createdAt") ?: "",
            lastActiveAt = o.str("lastActiveAt") ?: "",
            archived = o.bool("archived") == true,
            orders = o.int("orders"),
            asking = o.strings("asking") ?: emptyList(),
            delegations = Json.lossy(o.arr("delegations"), DelegationView),
            full = o.bool("full") == true,
            model = o.str("model"),
            runtime = o.str("runtime"),
            lead = o.obj("lead")?.let { LeadView.from(it) },
            mode = o.str("mode"),
            effort = o.str("effort"),
            queued = o.int("queued") ?: 0,
        ) }
    }
}

/** One order of a topic. */
data class OrderView(
    val id: Long,
    val label: String = "Order #$id",
    val topic: Long? = null,
    val text: String = "",
    val via: String? = null,
    val image: Image? = null,
    val createdAt: String = "",
    val routedBy: String? = null,
    val waiting: Boolean = false,
    val queued: Boolean = false,
    val runId: String? = null,
) {
    data class Image(val mime: String, val bytes: Long, val url: String)

    companion object : JsonReader<OrderView> {
        override fun from(o: JSONObject): OrderView? { return OrderView(
            id = o.long("id") ?: return null,
            label = o.str("label") ?: "Order #${o.long("id")}",
            topic = o.long("topic"),
            text = o.str("text") ?: "",
            via = o.str("via"),
            image = o.obj("image")?.let { i -> i.str("url")?.let { Image(i.str("mime") ?: "", i.long("bytes") ?: 0, it) } },
            createdAt = o.str("createdAt") ?: "",
            routedBy = o.str("routedBy"),
            waiting = o.bool("waiting") == true,
            queued = o.bool("queued") == true,
            runId = o.str("runId"),
        ) }
    }
}

/** An imported room's conversation (hive): read-only. */
data class ImportedTranscript(val source: String, val given: Boolean, val lines: List<Line>) {
    data class Line(val at: String, val who: String, val text: String)

    companion object : JsonReader<ImportedTranscript> {
        override fun from(o: JSONObject): ImportedTranscript {
            val a = o.arr("lines") ?: JSONArray()
            val lines = (0 until a.length()).mapNotNull { i ->
                val l = a.opt(i) as? JSONObject ?: return@mapNotNull null
                Line(l.str("at") ?: "", l.str("who") ?: "", l.str("text") ?: "")
            }
            return ImportedTranscript(o.str("source") ?: "", o.bool("given") == true, lines)
        }
    }
}

/** What a runtime's chat takes (`GET /api/orders` → `capabilities`). */
data class ChatFeatures(val plan: Boolean, val effort: Boolean, val steer: Boolean) {
    companion object {
        val ALL = ChatFeatures(plan = true, effort = true, steer = true)
    }
}

/** A team member as `GET /api/team` lists it. */
data class Member(
    val role: String,
    val title: String,
    val zhTitle: String? = null,
    val agent: String,
    val summary: String = "",
    val model: String? = null,
    val permission: Permission = Permission.Ask,
    val enabled: Boolean = true,
    val builtin: Boolean = false,
    val updatedAt: String = "",
) {
    companion object : JsonReader<Member> {
        override fun from(o: JSONObject): Member? { return Member(
            role = o.str("role") ?: return null,
            title = o.str("title") ?: "",
            zhTitle = zhTitle(o),
            agent = o.str("agent") ?: return null,
            summary = o.str("summary") ?: "",
            model = o.str("model"),
            permission = Permission.of(o.str("permission")),
            enabled = o.bool("enabled") != false,
            builtin = o.bool("builtin") == true,
            updatedAt = o.str("updatedAt") ?: "",
        ) }
    }
}

/** An agent a member may be; a peer's carries its machine, whether it answers, why it cannot be used, and its machine's models. */
data class TeamAgent(
    val id: String,
    val title: String,
    val description: String = "",
    val builtin: Boolean = false,
    val peer: String? = null,
    val offline: Boolean = false,
    val unavailable: String? = null,
    val models: List<ModelChoice> = emptyList(),
) {
    companion object : JsonReader<TeamAgent> {
        override fun from(o: JSONObject): TeamAgent? { return TeamAgent(
            id = o.str("id") ?: return null,
            title = o.str("title") ?: o.str("id") ?: "",
            description = o.str("description") ?: "",
            builtin = o.bool("builtin") == true,
            peer = o.str("peer"),
            offline = o.bool("offline") == true,
            unavailable = o.str("unavailable"),
            models = Json.lossy(o.arr("models"), ModelChoice),
        ) }
    }
}

/** `GET /api/team`: the members, the models a member may take, the permissions, the agents that can be added. */
data class TeamView(
    val members: List<Member>,
    val options: List<ModelChoice> = emptyList(),
    val permissions: List<Permission> = Permission.entries,
    val agents: List<TeamAgent> = emptyList(),
) {
    companion object : JsonReader<TeamView> {
        override fun from(o: JSONObject): TeamView = TeamView(
            members = Json.lossy(o.arr("members"), Member),
            options = Json.lossy(o.arr("options"), ModelChoice),
            permissions = (o.strings("permissions") ?: emptyList()).mapNotNull { p -> Permission.entries.firstOrNull { it.wire == p } }.ifEmpty { Permission.entries },
            agents = Json.lossy(o.arr("agents"), TeamAgent),
        )
    }
}

/** `orders.topicDays` and `orders.notify`. */
data class OrdersSettings(val topicDays: Int = 3, val notify: String = "default")

/** `GET /api/orders`: the topics, how many are being sorted, the settings, the Director's setting, what each runtime takes. */
data class OrdersListView(
    val topics: List<TopicView>,
    val sorting: Int = 0,
    val settings: OrdersSettings = OrdersSettings(),
    val channels: List<String> = emptyList(),
    val full: Boolean = false,
    /** The Director's team model, and the runtime it starts on. */
    val directorModel: String? = null,
    val directorRuntime: String? = null,
    val capabilities: Map<String, ChatFeatures> = emptyMap(),
) {
    companion object : JsonReader<OrdersListView> {
        override fun from(o: JSONObject): OrdersListView {
            val caps = o.obj("capabilities")
            val s = o.obj("settings")
            return OrdersListView(
                topics = Json.lossy(o.arr("topics"), TopicView),
                sorting = o.int("sorting") ?: 0,
                settings = OrdersSettings(s?.int("topicDays") ?: 3, s?.str("notify") ?: "default"),
                channels = o.strings("channels") ?: emptyList(),
                full = o.bool("full") == true,
                directorModel = o.obj("director")?.str("model"),
                directorRuntime = o.obj("director")?.str("runtime"),
                capabilities = caps?.keyList()?.mapNotNull { k ->
                    caps.obj(k)?.let { c -> k to ChatFeatures(c.bool("plan") == true, c.bool("effort") == true, c.bool("steer") == true) }
                }?.toMap() ?: emptyMap(),
            )
        }
    }
}

/** `GET /api/orders/topics/:id`: the topic, its orders, its delegations and an imported room. */
data class TopicDetail(
    val topic: TopicView?,
    val orders: List<OrderView>,
    val delegations: List<DelegationView>,
    val transcript: ImportedTranscript?,
) {
    companion object : JsonReader<TopicDetail> {
        override fun from(o: JSONObject): TopicDetail = TopicDetail(
            topic = o.obj("topic")?.let { TopicView.from(it) },
            orders = Json.lossy(o.arr("orders"), OrderView),
            delegations = Json.lossy(o.arr("delegations"), DelegationView),
            transcript = o.obj("transcript")?.let { ImportedTranscript.from(it) },
        )
    }
}

/** A scheduled order as `GET /api/orders/schedules` lists it (docs/orders.md#scheduled-orders). */
data class ScheduleView(
    val id: Long,
    val title: String,
    val text: String,
    val to: String? = null,
    val model: String? = null,
    val schedule: Schedule,
    /** `new` or `same`. */
    val into: String = "new",
    val topicId: Long? = null,
    val enabled: Boolean = true,
    val createdAt: String = "",
    val lastAt: String? = null,
    val nextAt: String? = null,
    val lastOrderId: Long? = null,
) {
    companion object : JsonReader<ScheduleView> {
        override fun from(o: JSONObject): ScheduleView? { return ScheduleView(
            id = o.long("id") ?: return null,
            title = o.str("title") ?: "",
            text = o.str("text") ?: "",
            to = o.str("to"),
            model = o.str("model"),
            schedule = o.obj("schedule")?.let { Schedule.from(it) } ?: return null,
            into = o.str("into") ?: "new",
            topicId = o.long("topicId"),
            enabled = o.bool("enabled") != false,
            createdAt = o.str("createdAt") ?: "",
            lastAt = o.str("lastAt"),
            nextAt = o.str("nextAt"),
            lastOrderId = o.long("lastOrderId"),
        ) }
    }
}

/** The model's reading of a scheduled order in the person's words: nothing is saved until it is created. */
data class ScheduleProposal(val title: String, val text: String, val schedule: Schedule, val nextAt: String) {
    companion object : JsonReader<ScheduleProposal> {
        override fun from(o: JSONObject): ScheduleProposal? { return ScheduleProposal(
            title = o.str("title") ?: "",
            text = o.str("text") ?: "",
            schedule = o.obj("schedule")?.let { Schedule.from(it) } ?: return null,
            nextAt = o.str("nextAt") ?: "",
        ) }
    }
}

/** `GET /api/delegations/:id`: one delegation with its notes, for a restored transcript's step. */
suspend fun SpaceApi.delegation(id: Long): DelegationView? {
    val o = Json.requireObj(text("/api/delegations/$id"))
    val d = o.obj("delegation")?.let { DelegationView.from(it) } ?: return null
    return if (d.notes.isEmpty()) d.copy(notes = Json.lossy(o.arr("notes"), DelegationNote)) else d
}
