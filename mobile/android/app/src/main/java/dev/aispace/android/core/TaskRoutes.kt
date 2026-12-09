package dev.aispace.android.core

/*
 * Tasks on a hub (src/web/Tasks.tsx, docs/peers.md): this Space's own tasks, and each peer's read
 * through the hub, since a peer's task runs there. The runs, the model choices and the model change
 * are forwarded the same way.
 */

/** The task routes of this machine, or of a peer through the hub (Tasks.tsx `tasksBase`). */
object TaskRoutes {
    fun list(peer: String?): String = if (peer == null) "/api/tasks" else "/api/peers/${SpacePath.escape(peer)}/tasks"

    fun runs(id: String, peer: String?): String = "${list(peer)}/${SpacePath.escape(id)}/runs?limit=20"

    fun models(peer: String?): String = "${list(peer)}/models"

    /** This machine's change goes through the panel's own route; a peer's through the hub's forward. */
    fun model(id: String, peer: String?): String =
        if (peer == null) "/api/panel/tasks/${SpacePath.escape(id)}/model" else "${list(peer)}/${SpacePath.escape(id)}/model"

    /** A task's key across machines: its id, after its peer's name on a peer. */
    fun key(id: String, peer: String?): String = if (peer == null) id else "$peer/$id"
}

/** One peer's part of the Tasks page: its tasks, or why there are none (Tasks.tsx `PeerTasks`). */
data class PeerTasks(
    val peer: String,
    /** null while it is being read, or when it could not be. */
    val tasks: List<SpaceTask>? = null,
    val error: String? = null,
    /** The peer runs a core without the route. */
    val old: Boolean = false,
) {
    val isLoading: Boolean get() = tasks == null && error == null && !old

    /** The same peer with one task as a save answered it. */
    fun replacing(task: SpaceTask): PeerTasks = copy(tasks = tasks?.map { if (it.id == task.id) task else it })

    companion object {
        /** A success's body: an older core answers a path it does not know with its page, not JSON. */
        fun answer(peer: String, body: String): PeerTasks {
            val o = Json.obj(body) ?: return PeerTasks(peer, old = true)
            if (o.bool("ok") == false) return PeerTasks(peer, error = o.str("error") ?: "not ok")
            return PeerTasks(peer, o.arr("tasks")?.let { Json.lossy(it, SpaceTask) } ?: emptyList())
        }

        /** A refusal: a 404 that is not the hub's "unknown peer" means the peer's core has no such route. */
        fun failure(peer: String, code: Int, message: String): PeerTasks =
            if (code == 404 && !message.startsWith("unknown peer")) PeerTasks(peer, old = true)
            else PeerTasks(peer, error = message.ifEmpty { "HTTP $code" })
    }
}

/** How many tasks there are, how many are on, and how many of those failed their last run (Tasks.tsx `counts`). */
data class TaskCounts(val total: Int, val active: Int, val failing: Int) {
    companion object {
        fun of(tasks: List<SpaceTask>): TaskCounts = TaskCounts(tasks.size, tasks.count { it.isActive }, tasks.count { it.isFailing })
    }
}
