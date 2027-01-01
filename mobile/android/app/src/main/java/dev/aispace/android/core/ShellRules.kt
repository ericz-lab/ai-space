package dev.aispace.android.core

import java.net.URI

/**
 * Whether a Space has the web shell (docs/unified-shell.md), which is then this app's main screen. An
 * older Space keeps the native launcher. Kept per Space, so the app opens on the right one at once.
 */
enum class ShellSupport {
    Unknown, Yes, No;

    /** What is learnt from an answer to [path]; this one when the answer says nothing (a sign-in, a tunnel's error). */
    fun after(answer: Answer): ShellSupport = when (answer) {
        Answer.Listed -> Yes
        Answer.NoRoute -> No
        Answer.Nothing -> this
    }

    /**
     * Whether what the Space says now may change the screen: a person in the middle of something keeps the one
     * they have, and sees the other the next time it is asked. [covered]: something lies over the main screen.
     */
    fun mayBecome(now: ShellSupport, isSelected: Boolean, covered: Boolean): Boolean =
        now == this || this == Unknown || !isSelected || !covered

    enum class Answer {
        /** The conversations came. */
        Listed,
        /** An ai-space that does not know the route. */
        NoRoute,
        Nothing,
    }

    companion object {
        /** The list the shell is drawn from; a Space without it has no shell. */
        const val path = "/api/conversations"

        fun of(stored: String?): ShellSupport = entries.firstOrNull { it.name == stored } ?: Unknown

        /** An answer's status and body, sign-ins and failures aside. */
        fun read(status: Int, body: String): Answer {
            val o = Json.obj(body)
            return when {
                status == 200 && o?.bool("ok") == true && o.arr("conversations") != null -> Answer.Listed
                // The Space's own 404, not one of something in front of it.
                status == 404 && o?.bool("ok") == false -> Answer.NoRoute
                else -> Answer.Nothing
            }
        }
    }
}

/**
 * The shell's addresses (src/web/shell/route.ts, src/web/front.ts). It is at `/next` here: `/` gives
 * this app's user agent the old panel, for the clients that draw their own launcher around it.
 */
object ShellAddress {
    const val path = "/next"

    /** Where the Space opens an installed app at the app's own address (src/space/packages/gateway.ts). */
    private const val TICKET = "/_space/package-session"

    /** The host of the installed app that this address opens, when it is a ticket for one. */
    fun appHost(url: URI?): String? = if (url?.path == TICKET) url.host else null

    fun home(space: URI): URI = Urls.resolve(space, path) ?: space

    /** The shell's address with [fragment] (`#/inbox`); one it does not know opens its start. */
    fun at(space: URI, fragment: String): URI = Urls.resolve(space, path + fragment) ?: home(space)

    fun isShell(url: URI, space: URI): Boolean = ConnectionRules.sameOrigin(url, space) && url.path == path

    /** The app on show at a shell address (`#/app/<id>`), by its catalogue id. */
    fun app(url: URI): String? {
        val fragment = url.rawFragment ?: return null
        if (url.path != path || !fragment.startsWith("/app/")) return null
        return Urls.decode(fragment.removePrefix("/app/").substringBefore('/').substringBefore('?')).ifEmpty { null }
    }

    /**
     * The fragment a page of the panel is in the shell: `/#order=12` (a notification's or a receipt's link)
     * and `/?page=orders&order=12` lead to the same page there. Null for any other address, and for `/?next=…`, the Space's sign-in.
     */
    fun fragment(url: URI, space: URI): String? {
        if (!ConnectionRules.sameOrigin(url, space) || url.path !in listOf("", "/", path)) return null
        url.rawFragment?.takeIf { it.isNotEmpty() }?.let { return "#$it" }
        val query = url.rawQuery ?: ""
        val items = Urls.queryItems(query)
        if (items.any { it.first == "next" }) return null
        return if (items.firstOrNull()?.first == "page") "#$query" else "#/"
    }

    /** Built-in pages by name (`orders`, or `builtin:orders` as a tile is keyed), those this app draws itself aside. */
    private val tools = listOf("store", "orders", "develop", "pages", "shortcuts", "tasks")

    /**
     * Where an `aispace://` link leads. A message is only put in the box: the shell never sends a link's
     * text by itself. A built-in page comes before an app of that name.
     */
    fun target(link: DeepLink, catalogue: Catalogue?): Target = when (link) {
        is DeepLink.Show -> Target.Stay
        is DeepLink.Settings -> Target.Page("#/settings")
        is DeepLink.Talk -> Target.Page("#/talk/${Urls.encodeComponent(link.id)}")
        // `/#/dashboard/x`: the shell is at another path here, its places are the same.
        is DeepLink.Place -> Target.Page(link.place.removePrefix("/"))
        is DeepLink.Inbox -> Target.Page("#/inbox")
        is DeepLink.Spaces -> Target.Spaces
        is DeepLink.Terminal -> Target.Terminal
        is DeepLink.Desktop -> Target.Desktop
        is DeepLink.Chat ->
            if (link.agent == null && link.text == null) Target.Page("#/")
            else Target.Page("#chat=${Urls.encodeComponent(link.agent ?: "")}" + (link.text?.let { "&text=${Urls.encodeComponent(it)}" } ?: ""))
        is DeepLink.Open -> {
            val name = link.app.removePrefix("builtin:")
            when {
                name == "terminal" -> Target.Terminal
                name == "desktop" -> Target.Desktop
                name == "inbox" || name == "settings" -> Target.Page("#/$name")
                name in tools -> Target.Page("#/tool/$name")
                else -> Target.Page(appFragment(catalogue?.app(name)?.ref ?: name))
            }
        }
    }

    private fun appFragment(id: String) = "#/app/${Urls.encodeComponent(id)}"

    sealed class Target {
        /** The shell as it is. */
        data object Stay : Target()
        data class Page(val fragment: String) : Target()
        /** This app's own sheet and pages. */
        data object Spaces : Target()
        data object Terminal : Target()
        data object Desktop : Target()
    }
}

/** What becomes of a new window, or a tapped link, the shell's page asks for. */
enum class ShellWindow {
    /** A page of the shell itself: shown in it. */
    shell,
    /** Another page of the Space: an app tab over the shell. */
    tab,
    browser,
    /** An `aispace://` link: this app's. */
    app,
    none;

    companion object {
        fun of(url: URI, hosts: SpaceHosts, space: URI): ShellWindow = when (Urls.scheme(url)) {
            DeepLink.scheme -> app
            "http", "https" -> when {
                ShellAddress.isShell(url, space) -> shell
                hosts.contains(url) -> tab
                else -> browser
            }
            else -> none
        }

        /**
         * Where in the shell a navigation of an app's tab leads: a link, a script or a new window to the Space's own
         * page (`/`, `/#order=12`, `/next#/talk/7`) is the shell's. Null for what the tab shows itself.
         */
        fun backToShell(r: NavigationRequest, space: URI): String? =
            if (r.shouldDownload || !r.isMainFrame && !r.opensNewWindow) null else ShellAddress.fragment(r.url, space)
    }
}

/** The rail's pinned entries (`GET /api/dashboards`), in the person's order: `app:`, `agent:`, `dashboard:` and `builtin:` refs. */
object ShellRail {
    const val path = "/api/dashboards"

    fun read(body: String): List<String>? {
        val rail = Json.obj(body)?.arr("rail") ?: return null
        return (0 until rail.length()).mapNotNull { rail.opt(it) as? String }
    }
}
