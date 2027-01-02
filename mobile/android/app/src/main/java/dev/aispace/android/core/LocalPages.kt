package dev.aispace.android.core

import java.net.URI
import java.util.UUID

/**
 * The addresses beside a Space that runs on this phone: what an agent of such a Space starts on another
 * port (`http://127.0.0.1:8765`) is on this phone too, and opens in the app. It is not the Space's:
 * cookies do not tell ports apart, and any app on the phone may listen on one, so a page there has web
 * storage of its own, without the Space's sign-in ([profile]). For a Space elsewhere a loopback address
 * names that machine, and says nothing here.
 */
object LocalPages {
    /** Whether [url] is a page of something else that runs beside the Space at [space], on this phone. */
    fun isBeside(url: URI, space: URI): Boolean = onPhone(url, space) && port(url) != port(space)

    /** The Space's own address for [url] when it names the Space by another name of this phone (`localhost`); null for any other. */
    fun own(url: URI, space: URI): URI? {
        val host = Urls.host(url) ?: return null
        if (!onPhone(url, space) || !ConnectionRules.isLoopback(host) || Urls.scheme(url) != Urls.scheme(space) || port(url) != port(space)) return null
        val at = ConnectionRules.originHeader(space) ?: return null
        return Urls.parse(at + url.rawPath.orEmpty().ifEmpty { "/" } + (url.rawQuery?.let { "?$it" } ?: "") + (url.rawFragment?.let { "#$it" } ?: ""))
    }

    /** The web profile of the pages beside the Space saved as [space]: one for all of them, kept and removed with it. */
    fun profile(space: UUID): UUID = UUID.nameUUIDFromBytes("beside:$space".toByteArray())

    private fun onPhone(url: URI, space: URI): Boolean {
        val scheme = Urls.scheme(url)
        if (scheme != "http" && scheme != "https" || url.rawUserInfo != null) return false
        return isLocal(Urls.host(url)) && Urls.host(space)?.let { ConnectionRules.isLoopback(it) } == true
    }

    private fun isLocal(host: String?) = host != null && (ConnectionRules.isLoopback(host) || host.endsWith(".localhost"))

    private fun port(url: URI): Int = Urls.port(url) ?: if (Urls.scheme(url) == "https") 443 else 80
}
