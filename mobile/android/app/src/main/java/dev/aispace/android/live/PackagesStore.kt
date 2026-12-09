package dev.aispace.android.live

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import dev.aispace.android.core.Hub
import dev.aispace.android.core.PackageApp
import dev.aispace.android.core.PackageCatalogue
import dev.aispace.android.core.PackageOperation
import dev.aispace.android.core.PackageUpload
import dev.aispace.android.core.Packages
import dev.aispace.android.core.PendingPackage
import dev.aispace.android.core.SpaceApi
import dev.aispace.android.core.SpaceApiError
import dev.aispace.android.core.SpaceLink
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import org.json.JSONArray
import org.json.JSONObject
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap

/**
 * Settings → Packages (src/web/Packages.tsx): this Space's packages and their processes, what
 * connected Spaces share, the connections with what each may reach here, and the lifecycle:
 * install or upgrade a package file, roll back, uninstall, add and remove a connection. Every
 * change reads the page again after it, as the panel does.
 */
class PackagesStore(api: SpaceApi, scope: CoroutineScope) : HubStore(api, scope) {
    var catalogue by mutableStateOf<PackageCatalogue?>(null)
        private set
    var links by mutableStateOf<List<SpaceLink>>(emptyList())
        private set

    /** The recorded installs, for the versions an app can roll back to. */
    var operations by mutableStateOf<List<PackageOperation>>(emptyList())
        private set

    /** An upload not seen settled; kept for the Space while the app runs, so leaving the page does not lose it. */
    var pending by mutableStateOf(uploads[api.base.toString()])
        private set

    /** What the Space last said of [pending]: its state, or null while unknown. */
    var pendingState by mutableStateOf<String?>(null)
        private set

    /** The Space has no record of [pending] yet: the upload may still be arriving. */
    var notRecorded by mutableStateOf(false)
        private set

    /** The token of the incoming connection just made: shown once. */
    var invite by mutableStateOf<String?>(null)

    override suspend fun load() {
        coroutineScope {
            val connections = async {
                try { Hub.rows("connections", api.text(Packages.CONNECTIONS), SpaceLink) } catch (e: CancellationException) { throw e } catch (e: Exception) { null }
            }
            val ops = async {
                try { Hub.rows("operations", api.text(Packages.OPERATIONS), PackageOperation) } catch (e: CancellationException) { throw e } catch (e: Exception) { null }
            }
            catalogue = Hub.decode(api.text(Packages.CATALOGUE), PackageCatalogue)
            connections.await()?.let { links = it }
            ops.await()?.let { operations = it }
        }
    }

    val local: List<PackageApp> get() = catalogue?.apps ?: emptyList()

    /** One change; the page reads again after it, whether it was taken or not. */
    private suspend fun change(work: suspend () -> Unit) {
        save(work)
        refresh()
    }

    // Processes

    /** Start, stop or restart a package's process. */
    suspend fun control(app: String, action: String) = change { api.send("POST", Packages.runtimePath(app), Packages.actionBody(action), slow = true) }

    /** How the process runs; its own declared mode is saved as `default`. */
    suspend fun setMode(app: PackageApp, mode: String) =
        change { api.send("POST", Packages.runtimePath(app.app), Packages.modeBody(mode, app.runtime?.declaredMode), slow = true) }

    // Lifecycle

    /** Back to a retained version; the data stays, migrations are not reversed. */
    suspend fun rollback(app: String, operationId: String) = change {
        lifecycle("POST", Packages.rollbackPath(app), JSONObject().put("operationId", operationId), mapOf("idempotency-key" to UUID.randomUUID().toString()))
    }

    /** Uninstalls a package; its data and earlier code stay. */
    suspend fun remove(app: String) = change {
        lifecycle("DELETE", Packages.removePath(app), JSONObject(), mapOf("idempotency-key" to UUID.randomUUID().toString()))
    }

    private suspend fun lifecycle(method: String, path: String, body: JSONObject, headers: Map<String, String>) {
        val a = api.answer(method, path, body, headers, slow = true)
        refuse(a)
    }

    private fun refuse(a: SpaceApi.Answer) {
        if (a.status in 300..399 || a.status == 401 || a.status == 403) throw SpaceApiError.AuthenticationRequired
        Packages.refusal(a.status, a.body)?.let { throw SpaceApiError.Http(a.status, it) }
    }

    /**
     * Sends a package file. Its key is remembered first, so an answer lost on the way can still be
     * looked up; a settled answer forgets it, one still installing is followed by [check].
     */
    suspend fun install(data: ByteArray, upgrade: Boolean, unsigned: Boolean): Boolean {
        if (pending != null || isSaving) return false
        val p = PendingPackage(UUID.randomUUID().toString(), upgrade)
        remember(p)
        var ok = false
        change {
            val a = api.answerBytes("POST", Packages.OPERATIONS, data, "application/octet-stream", Packages.uploadHeaders(p.id, upgrade, unsigned))
            if (a.status in 300..399 || a.status == 401 || a.status == 403) throw SpaceApiError.AuthenticationRequired
            val result = PackageUpload.of(a.status, a.body)
            pendingState = result.state
            if (result.settled) remember(null)
            result.error?.let { throw SpaceApiError.Http(a.status, it) }
            ok = true
        }
        return ok
    }

    /** Asks where [pending] is; once it settled the notice goes and the page reads again. */
    suspend fun check() {
        val p = pending ?: return
        try {
            val operations = if (p.upgrade) emptyList() else Hub.rows("operations", api.text(Packages.OPERATIONS), PackageOperation)
            val changes = if (p.upgrade) Hub.rows("changes", api.text(Packages.CHANGES), PackageOperation) else emptyList()
            val found = Packages.find(p, operations, changes)
            notRecorded = found == null
            pendingState = found?.state
            if (found != null && !found.isMoving) {
                remember(null)
                refresh()
            }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            saveError = HubStore.message(e)
        }
    }

    /** Forgets the notice; the Space's work goes on. */
    fun dismiss() = remember(null)

    private fun remember(p: PendingPackage?) {
        pending = p
        if (p == null) {
            uploads.remove(api.base.toString())
            pendingState = null
            notRecorded = false
        } else {
            uploads[api.base.toString()] = p
        }
    }

    // Connections

    /** Turns a connection on or off. The connection itself stays. */
    suspend fun setEnabled(link: SpaceLink, on: Boolean) = patch(link, JSONObject().put("enabled", on))

    /** Shares one of this Space's apps over a connection, or stops sharing it. */
    suspend fun setShared(link: SpaceLink, app: String, on: Boolean) =
        patch(link, JSONObject().put("apps", JSONArray(Packages.apps(link.apps ?: emptyList(), app, on))))

    /** The name this Space gives the other one; empty clears it. */
    suspend fun setAlias(link: SpaceLink, text: String) = patch(link, Packages.aliasBody(text))

    suspend fun setFullTrust(link: SpaceLink, on: Boolean) = patch(link, JSONObject().put("fullTrust", on))

    suspend fun setScope(link: SpaceLink, scope: String, on: Boolean) =
        patch(link, JSONObject().put("scopes", JSONArray(Packages.scopes(link.scopes ?: emptyList(), scope, on))))

    private suspend fun patch(link: SpaceLink, body: JSONObject) = change { api.send("PATCH", Packages.connectionPath(link.id), body) }

    /** Deletes a connection with its sharing and credential. */
    suspend fun removeConnection(link: SpaceLink) = change { api.send("DELETE", Packages.connectionPath(link.id), JSONObject()) }

    /** Makes a connection; an incoming one answers with its token, shown once in [invite]. */
    suspend fun addConnection(remoteSpaceId: String, outgoing: Boolean, url: String, tokenEnv: String): Boolean {
        var ok = false
        change {
            invite = Packages.invite(api.send("POST", Packages.CONNECTIONS, Packages.connectionBody(remoteSpaceId, outgoing, url, tokenEnv)))
            ok = true
        }
        return ok
    }

    companion object {
        /** Each Space's upload not seen settled, by its origin. */
        private val uploads = ConcurrentHashMap<String, PendingPackage>()
    }
}
