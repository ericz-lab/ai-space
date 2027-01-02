package dev.aispace.android.core

import java.net.URI

/**
 * The hostnames that belong to one Space: the panel's origin, the page origin of every app
 * that runs a service there or on a peer, and, when the Space routes app hostnames itself,
 * every HTTPS host under its domain (docs/router.md). A Space on this phone has its installed apps at
 * `<app>.localhost`, on the port of its package gateway. Pages on these stay in the app and share
 * the Space's web session. Anything else is another site, a link app's page included (a tile
 * that points at documentation or a repository elsewhere): it opens in the browser, where the
 * operator's own logins for that site are.
 */
class SpaceHosts private constructor(
    val origins: Set<String>,
    val domain: String?,
    /** The Space's own address at a relay, whose apps are each one name below it on the same port. */
    private val entry: URI? = null,
    /** Whether the Space is on this phone. */
    private val local: Boolean = false,
) {

    fun contains(url: URI): Boolean {
        val origin = origin(url) ?: return false
        if (origin in origins) return true
        entry?.let { return isApp(url, it) }
        if (isLocalApp(url)) return true
        val domain = domain ?: return false
        if (Urls.scheme(url) != "https") return false
        val host = Urls.host(url) ?: return false
        val port = Urls.port(url)
        if (port != null && port != 443) return false
        return host == domain || host.endsWith(".$domain")
    }

    /** Whether an address is at a host the Space on this phone gives an installed app (src/space/packages/gateway.ts). */
    private fun isLocalApp(url: URI): Boolean = local && Urls.scheme(url) == "http" && url.rawUserInfo == null &&
        Urls.host(url)?.let { it.endsWith(".localhost") && TicketHosts.isAppName(it.removeSuffix(".localhost")) } == true

    override fun equals(other: Any?) = other is SpaceHosts && other.origins == origins && other.domain == domain && other.entry == entry && other.local == local
    override fun hashCode() = origins.hashCode() * 31 + (domain?.hashCode() ?: 0)
    override fun toString() = "SpaceHosts(origins=$origins, domain=$domain)"

    companion object {
        operator fun invoke(space: URI, pages: List<URI> = emptyList(), domain: String? = null): SpaceHosts {
            val origins = (listOf(space) + pages).mapNotNull { origin(it) }.toSet()
            // The domain only widens the list for a Space that is itself served under it.
            val d = domain?.lowercase()?.trim('.')
            val host = Urls.host(space)
            val kept = if (!d.isNullOrEmpty() && Urls.scheme(space) == "https" && host != null &&
                (host == d || host.endsWith(".$d"))
            ) d else null
            val local = Urls.scheme(space) == "http" && host != null && ConnectionRules.isLoopback(host)
            return SpaceHosts(origins, kept, local = local)
        }

        /**
         * A Space this device is paired with: its panel's origin, and an app's page at
         * `https://<app>-<hash>.<name>.<relay>` on the same port (docs/remote.md#app-pages). Nothing the Space says
         * widens that. Every Space on a relay is under the same domain, so the next one's names are not this one's.
         */
        fun paired(space: URI): SpaceHosts = SpaceHosts(setOfNotNull(origin(space)), null, space)

        fun of(connection: Connection, catalogue: Catalogue?): SpaceHosts =
            if (connection.isPaired) paired(connection.url) else of(connection.url, catalogue)

        /** Whether an address is an app's of the Space at [entry]: one label more, the same scheme and port. */
        private fun isApp(url: URI, entry: URI): Boolean {
            if (Urls.scheme(url) != "https" || Urls.scheme(entry) != "https" || url.rawUserInfo != null) return false
            if ((Urls.port(url) ?: 443) != (Urls.port(entry) ?: 443)) return false
            val name = Urls.host(entry) ?: return false
            val app = Urls.host(url)?.takeIf { it.endsWith(".$name") }?.removeSuffix(".$name") ?: return false
            return app.isNotEmpty() && !app.contains('.')
        }

        /** The panel and the pages of the apps that run a service (not link apps), and the catalogue's domain. */
        fun of(space: URI, catalogue: Catalogue?): SpaceHosts {
            val pages = (catalogue?.apps ?: emptyList()).filter { it.reach != Reach.link }.mapNotNull { it.pageURL(space) }
            return invoke(space, pages, catalogue?.domain)
        }

        /** `scheme://host:port` with the default port written out; null for anything but http(s). */
        fun origin(url: URI): String? {
            val scheme = Urls.scheme(url)
            if (scheme != "http" && scheme != "https") return null
            val host = Urls.host(url)
            if (host.isNullOrEmpty()) return null
            return "$scheme://$host:${Urls.port(url) ?: if (scheme == "https") 443 else 80}"
        }
    }
}

/**
 * Where a navigation of a Space page goes on the phone. It is the desktop client's policy
 * ([NavigationPolicy]) with the Space's host list in place of one origin: Space pages stay, a
 * link tapped on a Space page to another site leaves for the browser, and a redirect off the list
 * stays in the view so the access layer's sign-in can finish there, in the Space's session.
 */
object MobileNavigation {
    fun decide(r: NavigationRequest, hosts: SpaceHosts, space: URI): NavigationDecision =
        NavigationPolicy.decide(r, if (hosts.contains(r.url)) r.url else space)

    /** What to do with a link the policy sent out of the view (a new window, or a tapped link). */
    fun external(url: URI, hosts: SpaceHosts): ExternalRoute =
        if (hosts.contains(url)) ExternalRoute.sameView else ExternalRoute.browser

    enum class ExternalRoute {
        /** A Space page asked for a new window: the phone has one view, so it loads there. */
        sameView,
        browser,
    }
}
