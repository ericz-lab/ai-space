package dev.aispace.android.live

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import dev.aispace.android.core.Hub
import dev.aispace.android.core.JsonReader
import dev.aispace.android.core.ModelChoice
import dev.aispace.android.core.PeerAppModels
import dev.aispace.android.core.PeerStatus
import dev.aispace.android.core.PeerTasks
import dev.aispace.android.core.SpaceApi
import dev.aispace.android.core.SpaceApiError
import dev.aispace.android.core.SpaceTask
import dev.aispace.android.core.TaskCounts
import dev.aispace.android.core.TaskRoutes
import dev.aispace.android.core.TaskRun
import dev.aispace.android.core.obj
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.launch
import org.json.JSONObject

/** One app's tasks on one machine: this Space's (no [peer]) or a peer's. */
data class TaskGroup(val app: String, val peer: String?, val tasks: List<SpaceTask>)

/**
 * Scheduled tasks (src/web/Tasks.tsx): this Space's, and on a hub each peer's, read through
 * `/api/peers/:peer/tasks` each on its own so a slow peer holds up only its part. A peer's runs,
 * model choices and model change go through the hub too, since the task runs there.
 */
class TasksStore(api: SpaceApi, scope: CoroutineScope) : HubStore(api, scope) {
    var tasks by mutableStateOf<List<SpaceTask>>(emptyList())
        private set

    /** This Space's model choices. */
    var options by mutableStateOf<List<ModelChoice>>(emptyList())
        private set

    /** Each peer's own choices, read when one of its tasks is opened. */
    var peerOptions by mutableStateOf<Map<String, List<ModelChoice>>>(emptyMap())
        private set

    /** The peers, by name; empty on a Space without peers. */
    var peers by mutableStateOf<List<PeerTasks>>(emptyList())
        private set

    /** Runs and their errors by [TaskRoutes.key]. */
    var runs by mutableStateOf<Map<String, List<TaskRun>>>(emptyMap())
        private set
    var runErrors by mutableStateOf<Map<String, String>>(emptyMap())
        private set

    override suspend fun load() {
        if (options.isEmpty()) scope.launch { options = fetchOptions(null) ?: emptyList() }
        coroutineScope {
            val names = async { fetchLabels() }
            val peerNames = async {
                try { Hub.rows("peers", api.text("/api/peers"), PeerStatus).map { it.name }.sorted() } catch (e: CancellationException) { throw e } catch (e: Exception) { null }
            }
            val fresh = Hub.rows("tasks", api.text(TaskRoutes.list(null)), SpaceTask)
            names.await()
            tasks = fresh
            // A failed peer list keeps the peers shown; a peer read before keeps its rows while it is read again.
            val listed = peerNames.await() ?: return@coroutineScope
            peers = listed.map { name -> peers.firstOrNull { it.peer == name } ?: PeerTasks(name) }
            for (name in listed) scope.launch { loadPeer(name) }
        }
    }

    private suspend fun loadPeer(name: String) {
        val fresh = try {
            PeerTasks.answer(name, api.text(TaskRoutes.list(name)))
        } catch (e: CancellationException) {
            throw e
        } catch (e: SpaceApiError.Http) {
            PeerTasks.failure(name, e.code, e.msg)
        } catch (e: Exception) {
            PeerTasks(name, error = HubStore.message(e))
        }
        peers = peers.map { if (it.peer == name) fresh else it }
    }

    private suspend fun fetchOptions(peer: String?): List<ModelChoice>? {
        val text = try { api.text(TaskRoutes.models(peer)) } catch (e: CancellationException) { throw e } catch (e: Exception) { return null }
        return try { Hub.rows("models", text, ModelChoice) } catch (e: Exception) { null }
    }

    /** A peer's model choices, once; a failure leaves the menu empty and is asked again next time. */
    suspend fun loadOptions(peer: String) {
        if (peerOptions.containsKey(peer)) return
        fetchOptions(peer)?.let { peerOptions = peerOptions + (peer to it) }
    }

    fun options(peer: String?): List<ModelChoice> = if (peer == null) options else peerOptions[peer] ?: emptyList()

    /** An app's title: by its id (`<peer>/<app>` on a peer), else its bare name. */
    fun title(app: String, peer: String?): String = labels[peer?.let { "$it/$app" } ?: app]?.displayTitle() ?: app

    /** The app's icon: the hub's label, else the peer's own icon route. */
    fun icon(app: String, peer: String?): String? =
        labels[peer?.let { "$it/$app" } ?: app]?.icon ?: peer?.let { PeerAppModels.iconPath(it, app) }

    private fun groups(list: List<SpaceTask>, peer: String?): List<TaskGroup> =
        list.groupBy { it.app }
            .map { (app, of) -> TaskGroup(app, peer, of.sortedBy { it.name }) }
            .sortedWith { a, b -> HubStore.titleOrder.compare(title(a.app, peer), title(b.app, peer)) }

    /** This Space's tasks by app, apps by title, tasks by name. */
    val groups: List<TaskGroup> get() = groups(tasks, null)

    fun groups(peer: PeerTasks): List<TaskGroup> = groups(peer.tasks ?: emptyList(), peer.peer)

    /** What the page counts: every machine that has answered. */
    val counts: TaskCounts get() = TaskCounts.of(tasks + peers.flatMap { it.tasks ?: emptyList() })

    fun task(id: String, peer: String? = null): SpaceTask? =
        (if (peer == null) tasks else peers.firstOrNull { it.peer == peer }?.tasks ?: emptyList()).firstOrNull { it.id == id }

    suspend fun loadRuns(id: String, peer: String? = null) {
        val key = TaskRoutes.key(id, peer)
        try {
            val rows = Hub.rows("runs", api.text(TaskRoutes.runs(id, peer)), TaskRun)
            runs = runs + (key to rows)
            runErrors = runErrors - key
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            runErrors = runErrors + (key to HubStore.message(e))
        }
    }

    /** Sets the model the task runs on from its next run, or returns it to its default with null; a peer's on the peer. */
    suspend fun setModel(id: String, value: String?, peer: String? = null) {
        save {
            val answer = api.send("PATCH", TaskRoutes.model(id, peer), JSONObject().put("model", value ?: JSONObject.NULL))
            val fresh = HubStore.decodeOrNull(answer, JsonReader<SpaceTask> { o -> o.obj("task")?.let { SpaceTask.from(it) } })
            if (fresh != null) {
                if (peer == null) tasks = tasks.map { if (it.id == id) fresh else it }
                else peers = peers.map { if (it.peer == peer) it.replacing(fresh) else it }
            }
        }
    }
}
