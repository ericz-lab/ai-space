package dev.aispace.android.core

import java.net.URI

/**
 * Apps of a connected Space are on hosts that no list of this Space has. Each is opened by an entry of the Space's
 * (`/_space/apps/<app>`, `/_space/connections/<id>/apps/<app>`), which answers with a ticket at the app's own host
 * (src/space/packages/panel.ts, gateway.ts). A host is taken only from such an answer, both ends over https, and only
 * for the microphone and for downloads: it does not become a page of the Space.
 */
class TicketHosts(private val space: URI) {
    private val origins = HashSet<String>()

    /** [from] redirected to [to]: takes the app's host when it was the Space's entry and its ticket. */
    fun take(from: URI?, to: URI?): Boolean {
        val origin = to?.let { ticketOrigin(it) } ?: return false
        if (from == null || !isEntry(from, space)) return false
        origins.add(origin)
        return true
    }

    fun contains(url: URI): Boolean = SpaceHosts.origin(url)?.let { it in origins } == true

    companion object {
        private const val TICKET = "/_space/package-session"
        private val ENTRY = Regex("/_space/(?:apps|connections/[^/]+/apps)/[^/]+")
        /** An app's name before its Space's domain: its slug and 16 hex digits. */
        private val LABEL = Regex("[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?-[0-9a-f]{16}")

        fun isEntry(url: URI, space: URI): Boolean =
            Urls.scheme(url) == "https" && url.rawUserInfo == null && ConnectionRules.sameOrigin(url, space) && ENTRY.matches(url.rawPath ?: "")

        fun isAppName(label: String): Boolean = LABEL.matches(label)

        /** Whether an address is at a host an app may have; it says nothing about whose. */
        fun mayBeApp(url: URI): Boolean = Urls.scheme(url) == "https" && url.rawUserInfo == null &&
            Urls.host(url)?.let { it.contains('.') && LABEL.matches(it.substringBefore('.')) } == true

        /** The origin a ticket is for; null for any other address. */
        fun ticketOrigin(url: URI): String? {
            val items = Urls.queryItems(url.rawQuery)
            val isTicket = mayBeApp(url) && url.rawPath == TICKET && url.rawFragment == null &&
                items.size == 1 && items[0].first == "ticket" && !items[0].second.isNullOrEmpty()
            return if (isTicket) SpaceHosts.origin(url) else null
        }

        /** The Space's entry a frame of the shell was given, as the app asks for it itself: for a tab, at the app's start. */
        fun entry(frame: String, space: URI): URI? {
            val url = Urls.resolve(space, frame) ?: return null
            if (!isEntry(url, space)) return null
            // Which of the app's addresses it is depends on these two alone.
            val road = url.rawQuery.orEmpty().split('&').filter { it == "mesh=1" || it == "local=1" }
            return Urls.resolve(space, url.rawPath + if (road.isEmpty()) "" else "?" + road.joinToString("&"))
        }
    }
}

/** What Android says of the microphone for this app, as the shell reads it (src/web/mic.ts). */
object MicAccess {
    /** The link of the shell's message that leads to the switch. Only the shell's page has it: it is no deep link. */
    fun isSwitch(url: URI): Boolean = Urls.scheme(url) == DeepLink.scheme && Urls.host(url) == "microphone"

    /**
     * Whether a request just answered was refused for good: Android asks no more. [mayExplain] before and after it is
     * `shouldShowRequestPermissionRationale`. Nobody reads a question in [NO_QUESTION] ms, so then there was none.
     */
    fun isRefusedForGood(granted: Boolean, mayExplainBefore: Boolean, mayExplainAfter: Boolean, took: Long): Boolean =
        !granted && !mayExplainAfter && (mayExplainBefore || took < NO_QUESTION)

    private const val NO_QUESTION = 300L

    fun script(granted: Boolean, refusedForGood: Boolean): String =
        "document.documentElement.setAttribute('data-client-mic','${if (!granted && refusedForGood) "denied" else "ok"}')"
}

/** What a page's file input takes. */
object FileInput {
    private val PICTURES = setOf(".jpg", ".jpeg", ".png", ".webp", ".heic", ".heif", ".gif")

    /** Whether a photo will do. An input that names nothing takes everything. */
    fun takesPhoto(accept: List<String>): Boolean {
        val types = accept.flatMap { it.split(',') }.map { it.trim().lowercase() }.filter { it.isNotEmpty() }
        return types.isEmpty() || types.any { it == "*/*" || it.startsWith("image/") || it in PICTURES }
    }
}

/** Whether a page has something to lose when its tab closes. */
object PageLeave {
    /** A page with no answer in this time closes all the same: nobody is kept by one that hangs. */
    const val patience = 1_500L

    /** Asks the page's `beforeunload` handlers, as the browser would: only of a page that was touched. */
    const val objects = "(()=>{if(navigator.userActivation&&!navigator.userActivation.hasBeenActive)return false;" +
        "const e=document.createEvent('BeforeUnloadEvent');e.initEvent('beforeunload',false,true);window.dispatchEvent(e);" +
        "return e.defaultPrevented||!!e.returnValue})()"
}
