package dev.aispace.android.live

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import dev.aispace.android.core.MeshInfo
import dev.aispace.android.core.PeerConnection
import dev.aispace.android.core.RuntimeStatus
import dev.aispace.android.core.ServiceAction
import dev.aispace.android.core.ServiceControl
import dev.aispace.android.core.SpaceApi
import dev.aispace.android.core.SpaceService
import dev.aispace.android.core.SpaceUptime
import dev.aispace.android.core.SpeechStatus
import dev.aispace.android.core.StatusReport
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import org.json.JSONObject

/**
 * Settings › Status beyond what [SettingsLoader] reads (services, backups): the mesh, the connections
 * that say how each peer is reached, the uptime, the runtimes and the speech providers, read side by
 * side each time the page comes up. A route that fails (an older Space, one the session may not call)
 * leaves its group out and never hides the others. Also the start / stop / restart of a service.
 */
class StatusStore(api: SpaceApi, scope: CoroutineScope) : HubStore(api, scope) {
    var report by mutableStateOf<StatusReport?>(null)
        private set

    /** The service a confirmation is asked for, and what to do to it. */
    var confirming by mutableStateOf<Pair<SpaceService, ServiceAction>?>(null)

    /** The app whose action is on its way; its row's buttons wait. */
    var busyApp by mutableStateOf<String?>(null)
        private set

    /** "app: why" when the last action was refused, until the next one. */
    var controlError by mutableStateOf<String?>(null)
        private set

    override suspend fun load() {
        report = coroutineScope {
            val mesh = async { read("/api/mesh") }
            val connections = async { read("/api/panel/connections") }
            val uptime = async { read("/api/space/uptime") }
            val runtimes = async { read("/api/model/status") }
            val speech = async { read("/api/speech") }
            StatusReport(
                mesh = MeshInfo.decode(mesh.await()),
                connections = PeerConnection.decode(connections.await()) ?: emptyList(),
                uptime = SpaceUptime.decode(uptime.await()),
                runtimes = RuntimeStatus.decode(runtimes.await()),
                speech = SpeechStatus.decode(speech.await()),
            )
        }
    }

    private suspend fun read(path: String): String? = try {
        api.text(path)
    } catch (e: CancellationException) {
        throw e
    } catch (e: Exception) {
        null
    }

    /**
     * `POST /api/apps/:app/service {action}` for the Space's own unit of [app]. True when it was taken;
     * a refusal (409 under an operator's supervisor, 404 for an app with no service) is kept in
     * [controlError]. The caller reads the services again after it either way.
     */
    suspend fun control(app: String, action: ServiceAction): Boolean {
        if (busyApp != null) return false
        busyApp = app
        controlError = null
        var ok = false
        try {
            save {
                api.send("POST", ServiceControl.path(app), JSONObject().put("action", action.name), slow = true)
                ok = true
            }
            if (!ok) controlError = "$app: ${saveError ?: ""}"
        } finally {
            busyApp = null
        }
        return ok
    }
}
