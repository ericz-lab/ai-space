package dev.aispace.android.core

import org.json.JSONArray
import org.json.JSONObject

/*
 * Packages and connections (docs/app-packages.md, src/web/Packages.tsx): this Space's installed
 * packages with their process, the packages connected Spaces share, the connections and what each
 * may reach here, and the package lifecycle (install, upgrade, roll back, uninstall). Every route is
 * the panel's (`/api/panel/packages…`, `/api/panel/connections…`), which takes the owner's session
 * and a write from the Space's own origin, as the phone sends them.
 */

/** A package app's process (runtime.ts `status`): only a `process` kind can be started, stopped or given a mode. */
data class PackageRuntime(
    val state: String? = null,
    val kind: String? = null,
    val mode: String? = null,
    val declaredMode: String? = null,
    val unit: String? = null,
    val pid: Int? = null,
    val startedAt: String? = null,
    val error: String? = null,
) {
    companion object : JsonReader<PackageRuntime> {
        override fun from(o: JSONObject) = PackageRuntime(
            o.str("state"), o.str("kind"), o.str("mode"), o.str("declaredMode"), o.str("unit"), o.int("pid"), o.str("startedAt"), o.str("error"),
        )
    }
}

data class PackageApp(
    val app: String,
    val title: String? = null,
    val version: String? = null,
    val url: String? = null,
    val page: Boolean? = null,
    val state: String? = null,
    val operationId: String? = null,
    val runtime: PackageRuntime? = null,
    /** What works without a connection and what needs one, as the package declares. */
    val offline: Offline? = null,
    val sourceIncluded: Boolean? = null,
) {
    val id: String get() = app

    data class Offline(val features: List<String>, val online: List<String>)

    /** A process that runs or is starting: Stop, not Start (Packages.tsx). */
    val isRunning: Boolean get() = state == "running" || state == "starting"

    /** A paused or archived app is not started or restarted from here. */
    val canStart: Boolean get() = state != "paused" && state != "archived"

    val hasProcess: Boolean get() = runtime?.kind == "process"

    companion object : JsonReader<PackageApp> {
        override fun from(o: JSONObject): PackageApp? {
            return PackageApp(
                o.str("app") ?: return null, o.str("title"), o.str("version"), o.str("url"), o.bool("page"), o.str("state"),
                o.str("operationId"), o.obj("runtime")?.let { PackageRuntime.from(it) },
                o.obj("offline")?.let { Offline(it.strings("features") ?: emptyList(), it.strings("online") ?: emptyList()) },
                o.bool("sourceIncluded"),
            )
        }
    }
}

data class PackageCatalogue(
    val spaceId: String? = null,
    val apps: List<PackageApp>? = null,
    val remotes: List<Remote>? = null,
    /** What a grant can name here: installed packages and apps with a service; `page: false` is shared API-only. */
    val shareable: List<Shareable>? = null,
) {
    data class Remote(
        val connectionId: String,
        val spaceId: String? = null,
        val available: Boolean? = null,
        val apps: List<PackageApp>? = null,
    ) {
        val id: String get() = connectionId

        companion object : JsonReader<Remote> {
            override fun from(o: JSONObject): Remote? {
                return Remote(
                    o.str("connectionId") ?: return null, o.str("spaceId"), o.bool("available"),
                    o.arr("apps")?.let { Json.lossy(it, PackageApp) },
                )
            }
        }
    }

    data class Shareable(val app: String, val title: String, val page: Boolean = true) {
        companion object : JsonReader<Shareable> {
            override fun from(o: JSONObject): Shareable? {
                val app = o.str("app") ?: return null
                return Shareable(app, o.str("title") ?: app, o.bool("page") != false)
            }
        }
    }

    /** The apps a connection's ticks offer: the Space's list, or its packages on a Space that sends none. */
    val grantable: List<Shareable>
        get() = shareable ?: (apps ?: emptyList()).map { Shareable(it.app, it.title ?: it.app, it.page != false) }

    companion object : JsonReader<PackageCatalogue> {
        override fun from(o: JSONObject) = PackageCatalogue(
            o.str("spaceId"), o.arr("apps")?.let { Json.lossy(it, PackageApp) }, o.arr("remotes")?.let { Json.lossy(it, Remote) },
            o.arr("shareable")?.let { Json.lossy(it, Shareable) },
        )
    }
}

/** A connection to another Space, and the apps and scopes this Space grants over it. */
data class SpaceLink(
    val id: String,
    val remoteSpaceId: String? = null,
    val direction: String? = null,
    val url: String? = null,
    val apps: List<String>? = null,
    val enabled: Boolean? = null,
    val connected: Boolean? = null,
    /** The name this Space gives the other one, and the name the other one gives itself. */
    val alias: String? = null,
    val remoteName: String? = null,
    val peer: Peer? = null,
    /** What the other Space may do through this Space's peer API (docs/app-packages.md#peer-scopes). */
    val scopes: List<String>? = null,
    /** Every scope, present and future. */
    val fullTrust: Boolean? = null,
    /** The mesh node the endpoint names, and the path when the client knows it. */
    val mesh: Mesh? = null,
    /** An outgoing connection's fallback endpoint, and which of the two its channel is on while it is up. */
    val fallback: String? = null,
    val via: String? = null,
) {
    /** How the other Space shows here as a peer. */
    data class Peer(val name: String? = null, val state: String? = null)

    data class Mesh(val node: String, val path: String? = null)

    /**
     * What the other Space is called here, as the web panel names it: the alias, the name it
     * gives itself, its peer name, or the start of its id.
     */
    val name: String
        get() = listOf(alias, remoteName, peer?.name).firstNotNullOfOrNull { it?.trim()?.ifEmpty { null } }
            ?: (remoteSpaceId ?: id).take(8)

    /** The scope is granted: ticked, or under full trust. */
    fun grants(scope: String): Boolean = fullTrust == true || (scopes ?: emptyList()).contains(scope)

    /** The fallback's host while the channel runs over it. */
    val fallbackHost: String?
        get() = if (via == "fallback") fallback?.let { Urls.parse(it)?.host } else null

    companion object : JsonReader<SpaceLink> {
        override fun from(o: JSONObject): SpaceLink? {
            return SpaceLink(
                o.str("id") ?: return null, o.str("remoteSpaceId"), o.str("direction"), o.str("url"),
                o.strings("apps"), o.bool("enabled"), o.bool("connected"),
                o.str("alias"), o.str("remoteName"), o.obj("peer")?.let { Peer(it.str("name"), it.str("state")) },
                o.strings("scopes"), o.bool("fullTrust"),
                o.obj("mesh")?.let { m -> m.str("node")?.let { Mesh(it, m.str("path")) } },
                o.str("fallback"), o.str("via"),
            )
        }

        /** The name of the Space behind a catalogue's remote: its connection's, or the start of its id. */
        fun name(remote: PackageCatalogue.Remote, links: List<SpaceLink>): String =
            links.firstOrNull { it.id == remote.connectionId }?.name ?: (remote.spaceId ?: remote.connectionId).take(8)
    }
}

/** One install, upgrade, rollback or removal the Space recorded (`/api/panel/packages`, `/api/panel/packages/changes`). */
data class PackageOperation(val id: String, val app: String? = null, val version: String? = null, val state: String) {
    /** Still on its way: the page asks again. */
    val isMoving: Boolean get() = Packages.isMoving(state)

    companion object : JsonReader<PackageOperation> {
        override fun from(o: JSONObject): PackageOperation? {
            return PackageOperation(o.str("id") ?: return null, o.str("app"), o.str("version"), o.str("state") ?: return null)
        }
    }
}

/** An upload the phone sent and has not seen settle: its idempotency key, and whether it was an upgrade. */
data class PendingPackage(val id: String, val upgrade: Boolean)

/** What an upload's answer says: the state it reached, and why it failed when it did. */
data class PackageUpload(val state: String?, val error: String?) {
    val settled: Boolean get() = state != null && !Packages.isMoving(state)

    companion object {
        /** Packages.tsx `upload`: a refusal's error, else the change's or the operation's. */
        fun of(status: Int, body: String): PackageUpload {
            val o = Json.obj(body)
            val change = o?.obj("change")
            val operation = o?.obj("operation")
            val state = change?.str("state") ?: operation?.str("state")
            val failed = status !in 200..299 || o?.bool("ok") != true
            val error = if (failed) Packages.refusal(status, body) ?: SpaceApi.reason(status) else null
            return PackageUpload(state, error)
        }
    }
}

object Packages {
    /** What a connection may grant, in the server's order (Packages.tsx `SCOPES`). */
    val SCOPES = listOf("panel", "agents", "events", "model", "tasks", "terminal", "desktop", "apps", "manage")

    /** The run modes a process may be given (runtime.ts `RUNTIME_MODES` and the standalone one the panel offers). */
    val MODES = listOf("on-demand", "background", "standalone")

    /** The archive limit the Space takes (archive.ts `DEFAULT_ARCHIVE_LIMIT`). */
    const val MAX_BYTES: Long = 128L * 1024 * 1024

    /**
     * The stream's bytes, read up to one byte past [limit] and no further: a result longer than
     * [limit] means the file is too large, and a file of unknown size is never read whole.
     */
    fun readCapped(input: java.io.InputStream, limit: Long = MAX_BYTES): ByteArray {
        val out = java.io.ByteArrayOutputStream()
        val buffer = ByteArray(64 * 1024)
        var left = limit + 1
        while (left > 0) {
            val n = input.read(buffer, 0, minOf(buffer.size.toLong(), left).toInt())
            if (n < 0) break
            out.write(buffer, 0, n)
            left -= n
        }
        return out.toByteArray()
    }

    const val CATALOGUE = "/api/panel/package-catalogue"
    const val CONNECTIONS = "/api/panel/connections"
    const val OPERATIONS = "/api/panel/packages"
    const val CHANGES = "/api/panel/packages/changes"

    fun runtimePath(app: String) = "/api/panel/packages/apps/${SpacePath.escape(app)}/runtime"
    fun rollbackPath(app: String) = "/api/panel/packages/apps/${SpacePath.escape(app)}/rollback"
    fun removePath(app: String) = "/api/panel/packages/apps/${SpacePath.escape(app)}"
    fun connectionPath(id: String) = "/api/panel/connections/${SpacePath.escape(id)}"

    fun isMoving(state: String): Boolean = state == "pending" || state == "installing"

    /** `{ action: start | stop | restart }`. */
    fun actionBody(action: String): JSONObject = JSONObject().put("action", action)

    /** A mode; the package's own one is sent as `default`, so the app's declaration rules again. */
    fun modeBody(mode: String, declared: String?): JSONObject = JSONObject().put("mode", if (mode == declared) "default" else mode)

    /** The ticks after one scope changed, kept in the server's order; one this app does not know stays granted. */
    fun scopes(now: List<String>, scope: String, on: Boolean): List<String> =
        if (on) SCOPES.filter { it == scope || it in now } + now.filter { it !in SCOPES } else now.filter { it != scope }

    /** The apps a connection shares after one was ticked or unticked. */
    fun apps(now: List<String>, app: String, on: Boolean): List<String> = now.filter { it != app } + (if (on) listOf(app) else emptyList())

    /** An alias as typed: trimmed, and an empty one clears it (the other Space's own name rules again). */
    fun aliasBody(text: String): JSONObject = JSONObject().put("alias", text.trim().ifEmpty { null } ?: JSONObject.NULL)

    /** A new connection: an incoming one waits for the peer, an outgoing one dials the hub with the credential in that env variable. */
    fun connectionBody(remoteSpaceId: String, outgoing: Boolean, url: String, tokenEnv: String): JSONObject =
        JSONObject().put("remoteSpaceId", remoteSpaceId.trim()).put("direction", if (outgoing) "outgoing" else "incoming").put("apps", JSONArray()).apply {
            if (outgoing) put("url", url.trim()).put("tokenEnv", tokenEnv.trim())
        }

    /** The token an incoming connection was made with: shown once. */
    fun invite(answer: String): String? = Json.obj(answer)?.str("token")?.ifEmpty { null }

    /** The headers an upload carries (Packages.tsx `upload`). */
    fun uploadHeaders(id: String, upgrade: Boolean, unsigned: Boolean): Map<String, String> = buildMap {
        put("idempotency-key", id)
        if (unsigned) put("x-space-allow-unsigned", "true")
        if (upgrade) put("x-space-upgrade", "true")
    }

    /** The versions of an app the Space retained, which it can roll back to. */
    fun retained(operations: List<PackageOperation>, app: String): List<PackageOperation> =
        operations.filter { it.app == app && it.state == "retired" }

    /**
     * Why a lifecycle change was not taken, or null when it was: the route's error, else the
     * change's or operation's own (a rollback or removal answers 409 with only the change).
     */
    fun refusal(status: Int, body: String): String? {
        val o = Json.obj(body)
        if (status in 200..299 && o?.bool("ok") != false) return null
        return o?.str("error") ?: o?.obj("change")?.str("error") ?: o?.obj("operation")?.str("error") ?: SpaceApi.reason(status)
    }

    /** An upload's record in the list it went to: the changes for an upgrade, the operations for an install. */
    fun find(pending: PendingPackage, operations: List<PackageOperation>, changes: List<PackageOperation>): PackageOperation? =
        (if (pending.upgrade) changes else operations).firstOrNull { it.id == pending.id }
}
