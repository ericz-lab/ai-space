package dev.aispace.android.web

import android.net.Uri
import android.util.Base64
import android.webkit.MimeTypeMap
import android.webkit.URLUtil
import android.webkit.WebView
import dev.aispace.android.core.SpaceApi
import dev.aispace.android.core.TicketHosts
import dev.aispace.android.core.Urls
import dev.aispace.android.live.AppPaths
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import okhttp3.ConnectionPool
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.IOException
import java.util.UUID
import java.util.concurrent.TimeUnit
import kotlin.coroutines.resume

/**
 * A page's downloads, saved under [AppPaths.downloads] on their way to the share sheet (b357ab9: they
 * are not kept; the directory is emptied at launch). A page of the Space is fetched with the Space's
 * cookies, as the web view would; a `data:` address is decoded; a `blob:` one exists only inside the
 * page, so the page reads it and the result is collected with plain script calls (there is no bridge
 * from the page to the app, and the page cannot call into it).
 */
internal object WebDownloads {
    /** Larger than any export a page makes; a blob is read through a string, which must fit in memory. */
    private const val BLOB_LIMIT = 25L * 1024 * 1024

    private val client: OkHttpClient by lazy {
        SpaceApi.sharedClient.newBuilder()
            .cookieJar(okhttp3.CookieJar.NO_COOKIES)
            .cache(null)
            .readTimeout(60, TimeUnit.SECONDS)
            .build()
    }

    /** A fresh directory per download keeps the server's file name without replacing anything. */
    private fun target(name: String): File {
        val dir = File(AppPaths.downloads, UUID.randomUUID().toString())
        dir.mkdirs()
        val clean = File(name).name.ifEmpty { "download" }
        return File(dir, clean)
    }

    /** The name the header or the page gives, with the type's ending when it has none; else the system's guess from the address. */
    private fun nameOf(url: String, disposition: String?, mimeType: String?, given: String? = null): String {
        val name = DownloadName.of(disposition) ?: DownloadName.clean(given) ?: return URLUtil.guessFileName(url, disposition, mimeType)
        if ('.' in name) return name
        val ending = MimeTypeMap.getSingleton().getExtensionFromMimeType(mimeType?.substringBefore(';')?.trim()) ?: return name
        return "$name.$ending"
    }

    suspend fun saveHttp(url: String, disposition: String?, mimeType: String?, userAgent: String, profile: SpaceProfile, isRemote: Boolean = false): File =
        withContext(Dispatchers.IO) {
            // Each hop of a redirect carries the cookies the profile has for it, as the web view's own would.
            // A paired Space's old connections may be dead, and nothing tells: its file comes over a new one.
            val ways = client.newBuilder().apply { if (isRemote) connectionPool(ConnectionPool(0, 1, TimeUnit.SECONDS)) }
            // An app in the shell's frame gets its files only as its own page asks (src/space/packages/frame.ts). The web view
            // was just served this one, and hands it on here; the second request says what its first did.
            val ownPage = Urls.parse(url)?.let { TicketHosts.mayBeApp(it) } == true
            val host = Urls.parse(url)?.let { Urls.host(it) }
            val withCookies = ways.addNetworkInterceptor { chain ->
                val request = chain.request()
                val b = request.newBuilder()
                profile.cookieHeaderNow(request.url.toString())?.let { b.header("Cookie", it) }
                if (ownPage && request.url.host == host) b.header("Sec-Fetch-Site", "same-origin")
                chain.proceed(b.build())
            }.build()
            val request = Request.Builder().url(url).header("User-Agent", userAgent).build()
            withCookies.newCall(request).execute().use { response ->
                if (!response.isSuccessful) throw IOException("HTTP ${response.code} ${SpaceApi.reason(response.code)}")
                val body = response.body ?: throw IOException("empty answer")
                val name = nameOf(
                    response.request.url.toString(),
                    disposition?.takeIf { it.isNotEmpty() } ?: response.header("Content-Disposition"),
                    mimeType?.takeIf { it.isNotEmpty() } ?: body.contentType()?.toString(),
                )
                val file = target(name)
                file.outputStream().use { out -> body.byteStream().use { it.copyTo(out) } }
                file
            }
        }

    suspend fun saveData(url: String, disposition: String?, mimeType: String?, given: String? = null): File = withContext(Dispatchers.IO) {
        val (type, bytes) = decodeDataUrl(url) ?: throw IOException("unreadable data address")
        val file = target(nameOf("data:", disposition, mimeType ?: type, given))
        file.writeBytes(bytes)
        file
    }

    /** `data:[type][;base64],payload`: the type and the bytes. */
    private fun decodeDataUrl(url: String): Pair<String?, ByteArray>? {
        if (!url.startsWith("data:", ignoreCase = true)) return null
        val comma = url.indexOf(',')
        if (comma < 0) return null
        val header = url.substring(5, comma)
        val payload = url.substring(comma + 1)
        val base64 = header.endsWith(";base64", ignoreCase = true)
        val type = header.substringBefore(';').takeIf { it.isNotEmpty() }
        val bytes = try {
            if (base64) Base64.decode(payload, Base64.DEFAULT) else Uri.decode(payload).toByteArray(Charsets.UTF_8)
        } catch (e: IllegalArgumentException) {
            return null
        }
        return type to bytes
    }

    suspend fun saveBlob(view: WebView, url: String, disposition: String?, mimeType: String?): File {
        val id = UUID.randomUUID().toString().replace("-", "")
        val quoted = JSONObject.quote(url)
        val start = "(function(){var k='__aispaceBlob';window[k]=window[k]||{};var put=function(v){window[k]['$id']=v};" +
            "var n=window.__aispaceNamed;n=n&&n.url===$quoted?n.name:'';" +
            "fetch($quoted).then(function(r){return r.blob()}).then(function(b){" +
            "if(b.size>$BLOB_LIMIT){put({error:'too large'});return}" +
            "var f=new FileReader();f.onload=function(){put({type:b.type,data:f.result,name:n})};" +
            "f.onerror=function(){put({error:String(f.error)})};f.readAsDataURL(b)})" +
            ".catch(function(e){put({error:String(e)})})})()"
        val take = "(function(){var k=window.__aispaceBlob;var v=k&&k['$id'];if(!v)return null;delete k['$id'];return JSON.stringify(v)})()"
        evaluate(view, start)
        // The page reads the blob asynchronously; its answer is picked up when it is there.
        repeat(300) {
            delay(100)
            val raw = evaluate(view, take)
            if (raw != null && raw != "null") {
                val text = JSONArray("[$raw]").optString(0)
                val o = JSONObject(text)
                if (o.has("error")) throw IOException(o.optString("error"))
                val data = o.optString("data")
                val type = o.optString("type").takeIf { it.isNotEmpty() }
                return saveData(data, disposition, mimeType?.takeIf { it.isNotEmpty() } ?: type, o.optString("name"))
            }
        }
        throw IOException("the page did not hand over the file")
    }

    private suspend fun evaluate(view: WebView, script: String): String? = withContext(Dispatchers.Main) {
        suspendCancellableCoroutine<String?> { cont ->
            try {
                view.evaluateJavascript(script) { if (cont.isActive) cont.resume(it) }
            } catch (e: RuntimeException) {
                // A destroyed view.
                if (cont.isActive) cont.resume(null)
            }
        }
    }
}
