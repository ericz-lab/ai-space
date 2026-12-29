package dev.aispace.android.core

import org.json.JSONObject

/*
 * What the agent chat needs beyond one turn's events (src/web/Chat.tsx, chat-request.ts,
 * src/space/agents/steps.ts): the runs a conversation is restored from and follows when they start elsewhere,
 * the `watch` stream's news, the background jobs (docs/runtimes.md#background-work), and the
 * model and permission a turn is sent with.
 */

/**
 * What a failed write that adds to a running turn means (a steer, an order to a topic): it was
 * [refused] when the Space answered no (a 4xx: 409 the turn just ended, 400 the message, 404 the
 * run is gone; a sign-in) or the connection never opened, so it can go again as the next turn.
 * Anything else (a timeout, a dropped link, a 5xx) may have reached the turn: it is not sent again
 * and the person is told it may not have arrived.
 */
object ChatSteer {
    fun refused(e: Throwable): Boolean = when (e) {
        is SpaceApiError.Http -> e.code in 400..499
        is SpaceApiError.AuthenticationRequired -> true
        is java.net.ConnectException, is java.net.UnknownHostException, is java.net.NoRouteToHostException -> true
        else -> false
    }
}

/** A conversation's background job as `GET …/watch` reports it (`BackgroundJob` on the server). */
data class ChatJob(
    val id: String,
    /** `bash`, `monitor`, `agent` or `other`. */
    val kind: String,
    val description: String,
    /** `running`, `completed`, `failed` or `stopped`. */
    val status: String,
    val startedAt: Long,
    val endedAt: Long? = null,
    val toolUseId: String? = null,
    val summary: String? = null,
) {
    val running: Boolean get() = status == "running"

    companion object : JsonReader<ChatJob> {
        override fun from(o: JSONObject): ChatJob? = o.str("id")?.let { id -> ChatJob(
            id = id,
            kind = o.str("kind") ?: "other",
            description = o.str("description") ?: "",
            status = o.str("status") ?: "running",
            startedAt = o.long("startedAt") ?: 0,
            endedAt = o.long("endedAt"),
            toolUseId = o.str("toolUseId"),
            summary = o.str("summary"),
        ) }

        /** A job's end as a tool row's state; null while it runs or for an unknown status. */
        fun endState(status: String?): ChatStepState? = when (status) {
            "completed" -> ChatStepState.Succeeded
            "failed" -> ChatStepState.Failed
            "stopped", "killed" -> ChatStepState.Stopped
            else -> null
        }

        /**
         * A conversation's job list applied to its tool rows: a row still in the background takes
         * its job's end. The same list when nothing changed (chat-steps.ts `applyJobs`).
         */
        fun apply(steps: List<ChatStep>, jobs: List<ChatJob>): List<ChatStep> {
            var changed = false
            val next = steps.map { step ->
                if (step.state != ChatStepState.Background) return@map step
                val job = jobs.firstOrNull { it.toolUseId != null && "tool:${it.toolUseId}" == step.id }
                val end = endState(job?.status) ?: return@map step
                changed = true
                step.copy(state = end)
            }
            return if (changed) next else steps
        }
    }
}

/** A chat turn running, or run, in the background on the Space (src/space/agents/runs.ts, src/web/api.ts `ChatRun`). */
data class ChatRun(
    val id: String,
    /** `<app>/<agent>`. */
    val agent: String,
    val sessionId: String? = null,
    val sid: String? = null,
    val message: String = "",
    val runtime: String? = null,
    val model: String? = null,
    /** `running`, `done`, `error`, `stopped`, `timeout` or `interrupted`. */
    val status: String = "done",
    val startedAt: Long? = null,
    /** `user`, `background` (the agent started it to answer a background job) or `delegation` (a delegation's result). */
    val trigger: String = "user",
) {
    val running: Boolean get() = status == "running"
    val background: Boolean get() = trigger == "background"

    /** Whether the run belongs to the conversation of [session]. */
    fun on(session: String?): Boolean = session != null && (sessionId == session || sid == session)

    companion object : JsonReader<ChatRun> {
        override fun from(o: JSONObject): ChatRun? = o.str("id")?.let { id -> ChatRun(
            id = id,
            agent = o.str("agent") ?: "",
            sessionId = o.str("sessionId"),
            sid = o.str("sid"),
            message = o.str("message") ?: "",
            runtime = o.str("runtime"),
            model = o.str("model"),
            status = o.str("status") ?: "done",
            startedAt = o.long("startedAt"),
            trigger = o.str("trigger") ?: "user",
        ) }

        /** `GET …/runs?recent=<s>`: newest first. */
        fun list(body: String): List<ChatRun> = Json.lossy(Json.obj(body)?.arr("runs"), ChatRun)
    }
}

/** What `GET …/watch` sends (docs/runtimes.md#background-work). */
sealed class WatchNews {
    data class Run(val run: ChatRun) : WatchNews()
    data class Jobs(val agent: String?, val sessionId: String, val jobs: List<ChatJob>) : WatchNews()

    companion object {
        fun parse(data: String): WatchNews? {
            val o = Json.obj(data) ?: return null
            return when (o.str("type")) {
                "run" -> o.obj("run")?.let { ChatRun.from(it) }?.let { Run(it) }
                "jobs" -> Jobs(o.str("agent"), o.str("sessionId") ?: return null, Json.lossy(o.arr("jobs"), ChatJob))
                else -> null
            }
        }
    }
}

/**
 * The model and permission of a chat turn (src/web/chat-request.ts, Chat.tsx): the choices each
 * menu offers, what a turn is sent with, a team member's one permission.
 */
object ChatTurns {
    /**
     * A linked draft (`aispace://chat?text=`) added to what the field already holds, never in its
     * place (src/web/panel-link.ts `withDraft`): an unsent message is not lost to a link.
     */
    fun withDraft(current: String, text: String): String = if (current.isNotBlank()) "$current\n\n$text" else text

    /** How long after it ended a run still comes back when the chat opens (Chat.tsx `RESTORE_RECENT_S`). */
    const val RESTORE_RECENT_S = 1800

    /** The model menu of an agent without runtime options: the shared Claude choice. */
    val CLAUDE_MODELS = listOf("", "haiku", "sonnet", "opus", "fable")

    /** The permission menu's three tiers: read-only (asks before changes), edit files, all permissions. */
    val PERMISSIONS = listOf("", "acceptEdits", "bypassPermissions")

    /** Space Assistant, and every agent that offers runtime/tier options, sends its own runtime/tier pick. */
    fun picksRuntime(app: String, name: String, options: List<ModelChoice>?): Boolean =
        (app == "space" && name == "assistant") || options != null

    /**
     * The `model` a turn is sent with: the agent's runtime/tier pick, or the shared Claude pick for an
     * agent of an older peer without options; null for the default.
     */
    fun model(picksRuntime: Boolean, appModel: String, runtimeModel: String): String? =
        (if (picksRuntime) runtimeModel else appModel).ifEmpty { null }

    /** The runtime a runtime/tier value names, the agent's own for the default. */
    fun runtimeOf(value: String, agentRuntime: String?): String = value.ifEmpty { agentRuntime ?: "" }.substringBefore('/')

    /** Picking another runtime starts a new conversation: a session belongs to the runtime that holds it. */
    fun switchesRuntime(previous: String, next: String, agentRuntime: String?): Boolean =
        runtimeOf(previous, agentRuntime) != runtimeOf(next, agentRuntime)

    /** A past session's runtime/tier, as the menu shows it when the session is picked again. */
    fun sessionChoice(options: List<ModelChoice>, runtime: String?, model: String?, agentRuntime: String?): String {
        val rt = runtime ?: agentRuntime
        return options.firstOrNull { it.runtime == rt && it.model == model }?.value ?: if (model.isNullOrEmpty()) "" else "$rt/$model"
    }

    /** The team member an agent is: its id here, or `<peer>/<app>/<agent>` for a peer's. */
    fun memberOf(members: List<Member>?, app: String, name: String, peer: String?): Member? {
        val id = (peer?.let { "$it/" } ?: "") + "$app/$name"
        return members?.firstOrNull { it.agent == id }
    }

    /** A team permission as the chat's permission mode. */
    fun chatPermOfTeam(p: Permission): String = when (p) {
        Permission.Ask -> ""
        Permission.Edit -> "acceptEdits"
        Permission.Full -> "bypassPermissions"
    }

    /** A chat permission mode as the team's setting; an unknown mode is `ask`. */
    fun teamPermOfChat(mode: String): Permission = when (mode) {
        "bypassPermissions" -> Permission.Full
        "acceptEdits" -> Permission.Edit
        else -> Permission.Ask
    }

    /** After a refusal: commands need every permission, an edit just "edit files" (Chat.tsx `retryWithPerm`). */
    fun retryPermission(denied: List<String>, current: String): String =
        if (denied.contains("Bash") || current == "acceptEdits") "bypassPermissions" else "acceptEdits"

    /**
     * A session's transcript up to a turn still running on it: the cut is at the last of the person's
     * messages holding the run's message; an empty message (a turn the agent started) cuts nothing
     * (run-follow.ts `historyBeforeRun`).
     */
    fun <M> historyBeforeRun(history: List<M>, message: String?, isUser: (M) -> Boolean, text: (M) -> String): List<M> {
        val own = (message ?: "").trim()
        if (own.isEmpty()) return history
        val at = history.indexOfLast { isUser(it) && text(it).contains(own) }
        return if (at >= 0) history.subList(0, at) else history
    }
}
