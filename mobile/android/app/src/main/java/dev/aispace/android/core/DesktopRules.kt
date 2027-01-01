package dev.aispace.android.core

import java.net.URI

/**
 * `aispace://` links, for shortcuts and other apps. A link may fill in a message but never
 * sends it: any web page can open such a link, so sending always waits for the operator.
 */
sealed class DeepLink {
    data class Chat(val agent: String?, val text: String?) : DeepLink()
    data class Open(val app: String) : DeepLink()
    /** One conversation of the shell, by its id. */
    data class Talk(val id: String) : DeepLink()
    /** A place of the shell (`/#/dashboard/x`), one of those [parse] lets through. */
    data class Place(val place: String) : DeepLink()
    data object Inbox : DeepLink()
    data object Settings : DeepLink()
    data object Show : DeepLink()
    /** The app's own sheet: the saved Spaces and what is kept on the phone (the shell's rail leads here). */
    data object Spaces : DeepLink()
    data object Terminal : DeepLink()
    data object Desktop : DeepLink()

    companion object {
        const val scheme = "aispace"

        /** What a link may open by its place: a conversation, a dashboard, or the Progress page and what one task asks. */
        private val PLACE = Regex("""/#/(?:talk/[^/?#\s]+|dashboard/[^/?#\s]+|work(?:/[^/?#\s]+)?)""")
        private val TALK = Regex("[A-Za-z0-9_-]{1,128}")

        /** The link of a URL text, or null when it is not one this app takes. */
        fun parse(url: String): DeepLink? {
            Urls.parse(url)?.let { return parse(it) }
            // `aispace://` alone has no authority, which `URI` refuses; it shows the app.
            val lower = url.trim().lowercase()
            return if (lower == "$scheme://" || lower == "$scheme:") Show else null
        }

        fun parse(url: URI): DeepLink? {
            if (url.scheme?.lowercase() != scheme) return null
            val items = Urls.queryItems(url.rawQuery)
            fun q(name: String): String? = items.firstOrNull { it.first == name }?.second?.ifEmpty { null }
            val host = (url.host ?: url.rawAuthority?.substringAfter("@")?.substringBefore(":"))?.lowercase() ?: ""
            return when (host) {
                "chat" -> Chat(agent = q("agent"), text = q("text")?.let { prefix(it, 20_000) })
                "open" -> q("app")?.let { Open(it) } ?: q("place")?.takeIf { PLACE.matches(it) }?.let { Place(it) }
                "talk" -> q("id")?.takeIf { TALK.matches(it) }?.let { Talk(it) }
                "inbox" -> Inbox
                "settings" -> Settings
                "spaces" -> Spaces
                "terminal" -> Terminal
                "desktop" -> Desktop
                "", "show" -> Show
                else -> null
            }
        }

        private fun prefix(s: String, n: Int): String {
            if (s.length <= n) return s
            val end = if (Character.isHighSurrogate(s[n - 1])) n - 1 else n
            return s.substring(0, end)
        }
    }
}
