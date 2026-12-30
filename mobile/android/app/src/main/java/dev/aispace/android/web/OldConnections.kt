package dev.aispace.android.web

import android.annotation.SuppressLint
import android.content.Context
import android.util.Log
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebView
import android.webkit.WebViewClient
import dev.aispace.android.BuildConfig
import dev.aispace.android.core.ConnectionRules
import dev.aispace.android.core.Urls
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.async
import kotlinx.coroutines.delay
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withTimeoutOrNull
import org.json.JSONObject
import java.net.URI
import kotlin.coroutines.resume

/** The value of a script in the page as JSON text; null when the page does not say it in time, or is gone. */
internal suspend fun WebView.ask(script: String, patience: Long = 1_500): String? = withTimeoutOrNull(patience) {
    suspendCancellableCoroutine { cont ->
        try {
            evaluateJavascript(script) { if (cont.isActive) cont.resume(it) }
        } catch (e: RuntimeException) {
            // A destroyed view.
            if (cont.isActive) cont.resume(null)
        }
    }
}

/**
 * Gets the dead connections of a Space out of WebView's way. WebView keeps up to six to a host for the next
 * request, and one that died without a word takes a whole try to be found out. There is no way to close them
 * but to use them: so as many small requests go out at once, and those that bring nothing in time are given
 * up, each with its connection. A page of its own asks, since the shell's may not be there; it is in the same
 * profile and so has the same connections. Main thread only.
 */
internal class OldConnections(context: Context, private val space: URI, private val profile: SpaceProfile, private val scope: CoroutineScope) {
    private val app = context.applicationContext
    private var page: WebView? = null
    private var work: Deferred<Unit>? = null
    private var gone = false
    private var rounds = 0

    /** Returns when they are gone: at once when there are none, else after [PATIENCE]. One round at a time. */
    suspend fun clear() {
        if (gone) return
        (work ?: scope.async { round() }.also { job ->
            work = job
            job.invokeOnCompletion { if (work === job) work = null }
        }).await()
    }

    /** The Space is left: its empty page goes. */
    fun stop() {
        gone = true
        work?.cancel()
        page?.destroy()
        page = null
    }

    private suspend fun round() {
        val origin = JSONObject.quote(ConnectionRules.originHeader(space) ?: return)
        val url = JSONObject.quote(Urls.resolve(space, PATH)?.toString() ?: return)
        // An empty page needs no network, only a moment. Its renderer may have ended since the last round.
        var view = page ?: empty().also { page = it }
        for (i in 0 until 40) {
            if (view.ask("location.origin===$origin") == "true") break
            delay(50)
            view = page ?: empty().also { page = it }
        }
        val id = "r${++rounds}"
        view.ask(
            "(()=>{const ask=()=>fetch($url,{mode:'no-cors',cache:'no-store',signal:AbortSignal.timeout($PATIENCE)}).then(r=>r.arrayBuffer());" +
                "Promise.allSettled(Array.from({length:$LIMIT},ask)).then(all=>{window.$id=all.filter(a=>a.status==='rejected').length})})()",
        )
        val gone = withTimeoutOrNull(PATIENCE + 1_000L) {
            while (true) {
                view.ask("window.$id ?? null")?.takeIf { it != "null" }?.let { return@withTimeoutOrNull it }
                delay(60)
            }
            @Suppress("UNREACHABLE_CODE") null
        }
        if (BuildConfig.DEBUG) Log.d("ai-space", "old connections of ${Urls.host(space)} gone: ${gone ?: "?"}")
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun empty(): WebView {
        val view = WebView(app)
        profile.configure(view)
        view.settings.javaScriptEnabled = true
        view.webViewClient = object : WebViewClient() {
            /** The pages of the app share one renderer: when Android ends it, this one goes as they do. */
            override fun onRenderProcessGone(v: WebView, detail: RenderProcessGoneDetail): Boolean {
                if (page === v) page = null
                v.destroy()
                return true
            }
        }
        view.loadDataWithBaseURL(space.toString(), "<!doctype html>", "text/html", "utf-8", null)
        return view
    }

    companion object {
        private const val LIMIT = 6
        const val PATIENCE = 2_500
        const val PATH = "/api/auth/session"
    }
}
