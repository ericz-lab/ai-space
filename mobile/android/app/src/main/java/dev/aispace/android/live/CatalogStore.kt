package dev.aispace.android.live

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import dev.aispace.android.core.AppForms
import dev.aispace.android.core.CreatedApp
import dev.aispace.android.core.Hub
import dev.aispace.android.core.Json
import dev.aispace.android.core.SpaceApi
import dev.aispace.android.core.SpaceApiError
import dev.aispace.android.core.StoreApp
import dev.aispace.android.core.StoreProgress
import dev.aispace.android.core.StoreRefusal
import dev.aispace.android.core.StoreRequest
import dev.aispace.android.core.StoreRules
import dev.aispace.android.core.StoreView
import dev.aispace.android.core.int
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import org.json.JSONObject

/** What a change did, for the pages around the store: a new tile pinned, the catalogue read again. */
data class CatalogChange(val app: String, val action: String)

/** The app being changed and how, so only the button that started it says so. */
data class StoreWorking(val app: String, val how: String) {
    companion object {
        const val INSTALL = "install"
        const val UPGRADE = "upgrade"
        const val SOURCE = "source"
        const val REMOVE = "remove"
    }
}

/** The owner's yes, asked over the page: a publisher this Space does not trust yet. */
class TrustAsk(val app: String, val publisher: StoreApp.Publisher, private val answer: CompletableDeferred<Boolean>) {
    fun resolve(yes: Boolean) { answer.complete(yes) }
}

/** The owner's yes to taking an update over source they changed. */
class SourceAsk(val app: String, private val answer: CompletableDeferred<Boolean>) {
    fun resolve(yes: Boolean) { answer.complete(yes) }
}

/**
 * The App Store's catalog and every change to it, one at a time (src/web/AppCatalog.tsx
 * `useCatalog`): install, upgrade, rebuild and uninstall, with the owner's yes to an untrusted
 * publisher and to an update over changed source. A refusal lands in [err] (several of one batch
 * are listed together), and the catalog is read again after every change. While an install or
 * upgrade waits for its answer, its step is read every half second.
 *
 * State is Compose snapshot state, changed on the main thread: the store runs in the page's scope.
 */
class CatalogStore(val api: SpaceApi, private val scope: CoroutineScope) {
    var view by mutableStateOf<StoreView?>(null)
        private set
    var err by mutableStateOf<String?>(null)
    var busy by mutableStateOf(false)
        private set
    var working by mutableStateOf<StoreWorking?>(null)
        private set
    var progress by mutableStateOf<StoreProgress?>(null)
        private set
    var done by mutableStateOf<List<String>>(emptyList())
        private set
    var ask by mutableStateOf<TrustAsk?>(null)
        private set
    var askSource by mutableStateOf<SourceAsk?>(null)
        private set
    /** A read of the catalog is on its way (the Refresh button turns busy). */
    var loading by mutableStateOf(false)
        private set

    /** Called after each change that went through. */
    var onChange: (CatalogChange) -> Unit = {}

    private var polling: Job? = null

    /** A refusal joins the ones before it in the same run, so "Update all" reports every app that failed. */
    private fun fail(message: String) {
        err = err?.let { "$it\n$message" } ?: message
    }

    /** Reads the catalog; [refresh] has the Space read the catalogs now instead of its 6-hour copy. */
    suspend fun load(refresh: Boolean = false): StoreView? {
        loading = true
        try {
            val v = Hub.decode(api.text("/api/app-catalog" + if (refresh) "?refresh=1" else ""), StoreView)
            view = v
            return v
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            fail(HubStore.message(e))
            return null
        } finally {
            loading = false
        }
    }

    /** Reads the catalog again now (Refresh), with the page's errors cleared first. */
    fun reload() {
        if (busy) return
        err = null
        scope.launch { load(refresh = true) }
    }

    /** One write whose answer is read whether or not it went through; a sign-in is still a sign-in. */
    private suspend fun write(method: String, path: String, body: JSONObject, slow: Boolean): SpaceApi.Answer {
        val a = api.answer(method, path, body, slow = slow)
        if (a.status in 300..399 || a.status == 401 || a.status == 403) throw SpaceApiError.AuthenticationRequired
        return a
    }

    private fun report(c: CatalogChange) {
        done = done.filter { it != c.app } + c.app
        onChange(c)
    }

    private fun startWorking(w: StoreWorking) {
        working = w
        progress = null
        polling?.cancel()
        if (w.how == StoreWorking.REMOVE) return
        polling = scope.launch {
            while (isActive) {
                try {
                    val p = StoreProgress.of(api.text("/api/app-catalog/progress"), w.app)
                    if (working == w) progress = p
                } catch (e: CancellationException) {
                    throw e
                } catch (_: Exception) {
                    // The step is a nicety: the change's own answer says how it went.
                }
                delay(500)
            }
        }
    }

    private fun stopWorking() {
        polling?.cancel()
        polling = null
        working = null
        progress = null
    }

    /** One install or upgrade, asking about an untrusted publisher and changed source on the way. */
    suspend fun change(app: String, kind: String, request: StoreRequest): Boolean {
        startWorking(StoreWorking(app, if (request.from == "source") StoreWorking.SOURCE else kind))
        try {
            val path = StoreRules.changePath(app, kind)
            var req = request
            var a = write("POST", path, req.json(), slow = true)
            var refusal = StoreRefusal.of(a.status, a.body)
            if (refusal?.code == "trust-required" && refusal.publisher != null) {
                val answer = CompletableDeferred<Boolean>()
                ask = TrustAsk(app, refusal.publisher!!, answer)
                val yes = try { answer.await() } finally { ask = null }
                if (!yes) return false
                req = req.copy(trust = true)
                a = write("POST", path, req.json(), slow = true)
                refusal = StoreRefusal.of(a.status, a.body)
            }
            if (refusal?.code == "source-modified") {
                val answer = CompletableDeferred<Boolean>()
                askSource = SourceAsk(app, answer)
                val yes = try { answer.await() } finally { askSource = null }
                if (!yes) return false
                a = write("POST", path, req.copy(replaceSource = true).json(), slow = true)
                refusal = StoreRefusal.of(a.status, a.body)
            }
            if (refusal != null) {
                fail("$app: ${refusal.error}")
                return false
            }
            report(CatalogChange(app, if (kind == "install") "installed" else "upgraded"))
            return true
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            fail("$app: ${HubStore.message(e)}")
            return false
        } finally {
            stopWorking()
        }
    }

    /** Builds what is in app-src/<app> and runs it in place of the installed version. */
    private suspend fun rebuildOne(app: String): Boolean = simple(app, StoreWorking.SOURCE, "rebuilt") {
        write("POST", "/api/studio/apps/${dev.aispace.android.core.SpacePath.escape(app)}/build", JSONObject(), slow = true)
    }

    /** The package lifecycle's removal: the app stops and leaves the panel; its data and app-src/<app> stay. */
    private suspend fun removeOne(app: String): Boolean = simple(app, StoreWorking.REMOVE, "removed") {
        write("DELETE", AppForms.packagePath(app), JSONObject(), slow = true)
    }

    private suspend fun simple(app: String, how: String, action: String, work: suspend () -> SpaceApi.Answer): Boolean {
        startWorking(StoreWorking(app, how))
        try {
            val a = work()
            val refusal = StoreRefusal.of(a.status, a.body)
            if (refusal != null) {
                fail("$app: ${refusal.error}")
                return false
            }
            report(CatalogChange(app, action))
            return true
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            fail("$app: ${HubStore.message(e)}")
            return false
        } finally {
            stopWorking()
        }
    }

    /** Runs changes with the store busy, then reads the catalog again. */
    private fun run(work: suspend () -> Unit): Job? {
        if (busy) return null
        err = null
        busy = true
        return scope.launch {
            try {
                work()
            } finally {
                load()
                busy = false
            }
        }
    }

    fun install(app: String, request: StoreRequest = StoreRequest()) = run { change(app, "install", request) }
    fun upgrade(app: String, request: StoreRequest = StoreRequest()) = run { change(app, "upgrade", request) }
    fun rebuild(app: String) = run { rebuildOne(app) }
    fun remove(app: String, after: () -> Unit = {}) = run {
        removeOne(app)
        after()
    }

    /** Batch Install: the ticked apps one after the other, with their source; the first refusal stops it. */
    fun installPicked(names: List<String>, installed: (String) -> Unit = {}) = run {
        for (name in names) {
            if (!change(name, "install", StoreRequest(withSource = true))) break
            installed(name)
        }
    }

    /** Update all: every app with a newer release, one after the other; a refusal stops none of the others. */
    fun updateAll(names: List<String>) = run {
        for (name in names) change(name, "upgrade", StoreRequest())
    }

    /** The page went away: a question still open is answered no, so its change ends. */
    fun dismissAsks() {
        ask?.resolve(false)
        askSource?.resolve(false)
    }
}

/**
 * The add-app dialog's two ways and the uninstall from a tile (src/web/AppForms.tsx): a new app
 * made by Studio, a link app, and the confirmation's DELETE. Each answers what was made, or throws
 * with the Space's words.
 */
class AppAdmin(val api: SpaceApi) {
    /** `POST /api/studio/apps`: the template copied, filled in and installed; the build can take a while. */
    suspend fun create(name: String, title: String, description: String): CreatedApp {
        val a = api.answer("POST", "/api/studio/apps", AppForms.createBody(name, title, description), slow = true)
        val refusal = StoreRefusal.of(a.status, a.body)
        if (a.status in 300..399 || a.status == 401 || a.status == 403) throw SpaceApiError.AuthenticationRequired
        if (refusal != null) throw SpaceApiError.Http(a.status, refusal.error)
        return AppForms.created(a.body, description) ?: throw SpaceApiError.InvalidResponse
    }

    /** `POST /api/apps { link }`: the link resolved into a manifest-only app; its id, to pin it. */
    suspend fun addLink(link: String): String? = AppForms.linkedApp(api.send("POST", "/api/apps", JSONObject().put("link", link.trim())))

    /**
     * Uninstalls an app through the panel (a peer's through the hub); a package app, which the panel
     * route refuses, goes through the package lifecycle instead.
     */
    suspend fun uninstall(name: String, peer: String?) {
        try {
            api.send("DELETE", AppForms.uninstallPath(name, peer), JSONObject(), slow = true)
        } catch (e: SpaceApiError.Http) {
            if (peer != null || !AppForms.isPackageRefusal(e.code, e.msg)) throw e
            val a = api.answer("DELETE", AppForms.packagePath(name), JSONObject(), slow = true)
            StoreRefusal.of(a.status, a.body)?.let { throw SpaceApiError.Http(a.status, it.error) }
        }
    }

    /** `GET /api/app-catalog/updates`: how many installed apps have a newer release; null when it cannot say. */
    suspend fun updates(): Int? = Json.obj(api.text("/api/app-catalog/updates"))?.int("count")

    /** How many catalog apps a Space with none of them could install (the first-use card). */
    suspend fun welcomeOffers(): Int = StoreRules.welcomeOffers(
        try { Hub.decode(api.text("/api/app-catalog"), StoreView) } catch (e: CancellationException) { throw e } catch (e: Exception) { null },
    )
}
