package dev.aispace.android.core

import org.json.JSONObject
import java.net.URI

/*
 * Settings › Status beyond services and backups (src/web/SettingsStatus.tsx): the private network
 * (`GET /api/mesh`, docs/mesh.md), how each peer is reached (`GET /api/panel/connections`), this
 * Space's running time (`GET /api/space/uptime`, docs/usage.md#uptime), each machine's runtimes
 * (`GET /api/model/status`, docs/model-machines.md#status) and the speech providers (`GET
 * /api/speech`, docs/speech.md#status). Each route is read on its own: an older Space without one,
 * or one that refuses, leaves only its group out. A malformed row is skipped.
 */

/** How a dot reads, as the panel's `status` classes: green, red, amber, grey. */
enum class StatusTone { ok, down, paused, idle }

// The private network

/** One node of the mesh as the local client reports it (src/space/mesh/status.ts `MeshNode`). */
data class MeshNode(
    val name: String,
    val dnsName: String = "",
    val addresses: List<String> = emptyList(),
    val online: Boolean = false,
    val os: String? = null,
    val tags: List<String> = emptyList(),
    /** How traffic to it goes now; peers only. */
    val path: String? = null,
    val relay: String? = null,
) {
    val id: String get() = dnsName.ifEmpty { name }

    /** The address the row shows: the first IPv4 one, else the first. */
    val address: String get() = addresses.firstOrNull { !it.contains(':') } ?: addresses.firstOrNull() ?: ""

    enum class State { online, direct, relay, idle, offline }

    /**
     * Online is the word for this machine; for another node it is how traffic goes now. A node whose
     * path the client does not say reads online, as the panel's row does.
     */
    fun state(self: Boolean): State = when {
        !online -> State.offline
        self || path == null -> State.online
        path == "direct" -> State.direct
        path == "relay" -> State.relay
        path == "idle" -> State.idle
        else -> State.online
    }

    /** An offline node is grey, not red (a laptop that sleeps is not a fault); relayed is amber, worth a look. */
    fun tone(self: Boolean): StatusTone = when (state(self)) {
        State.offline, State.idle -> StatusTone.idle
        State.relay -> StatusTone.paused
        else -> StatusTone.ok
    }

    companion object : JsonReader<MeshNode> {
        override fun from(o: JSONObject): MeshNode? {
            val name = o.str("name") ?: return null
            return MeshNode(
                name = name,
                dnsName = o.str("dnsName") ?: "",
                addresses = o.strings("addresses") ?: emptyList(),
                online = o.bool("online") == true,
                os = o.str("os"),
                tags = o.strings("tags") ?: emptyList(),
                path = o.str("path"),
                relay = o.str("relay"),
            )
        }
    }
}

/** `GET /api/mesh` while this machine's mesh client runs: this node first, then the others. */
data class MeshInfo(val self: MeshNode? = null, val nodes: List<MeshNode> = emptyList()) {
    /** Every node, this machine first, as the panel lists them. */
    val all: List<MeshNode> get() = listOfNotNull(self) + nodes

    companion object {
        /** Null when the mesh is not available here (no client, a stopped one) or the answer is not the route's. */
        fun decode(text: String?): MeshInfo? {
            val o = Json.obj(text) ?: return null
            if (o.bool("available") != true) return null
            return MeshInfo(o.obj("self")?.let { MeshNode.from(it) }, Json.lossy(o.arr("nodes"), MeshNode))
        }
    }
}

// How a peer is reached

/**
 * A package connection as `GET /api/panel/connections` lists it, with what says which way its channel
 * goes now: `via` (endpoint or fallback, while up), `fallback` (an HTTPS origin) and `mesh`.
 */
data class PeerConnection(
    val id: String,
    val remoteSpaceId: String? = null,
    val direction: String? = null,
    val enabled: Boolean? = null,
    val alias: String? = null,
    val remoteName: String? = null,
    /** The peer name it shows under here. */
    val peerName: String? = null,
    val via: String? = null,
    val fallback: String? = null,
    val meshNode: String? = null,
    val meshPath: String? = null,
) {
    /** What the panel calls the other Space (connections.ts `peerLabel`). */
    val label: String
        get() = listOf(alias, remoteName).firstNotNullOfOrNull { it?.trim()?.ifEmpty { null } } ?: (remoteSpaceId ?: id).take(8)

    companion object : JsonReader<PeerConnection> {
        override fun from(o: JSONObject): PeerConnection? {
            val mesh = o.obj("mesh")
            return PeerConnection(
                id = o.str("id") ?: return null,
                remoteSpaceId = o.str("remoteSpaceId"),
                direction = o.str("direction"),
                enabled = o.bool("enabled"),
                alias = o.str("alias"),
                remoteName = o.str("remoteName"),
                peerName = o.obj("peer")?.str("name"),
                via = o.str("via"),
                fallback = o.str("fallback"),
                meshNode = mesh?.str("node"),
                meshPath = mesh?.str("path"),
            )
        }

        fun decode(text: String?): List<PeerConnection>? = Json.obj(text)?.arr("connections")?.let { Json.lossy(it, PeerConnection) }
    }
}

/**
 * How a peer is reached, claiming only what the Space says about its connection (docs/mesh.md,
 * Packages.tsx's connection row): on its fallback origin (through the hub), or over the mesh, direct,
 * relayed, or with no live session yet.
 */
sealed class PeerReach {
    data object MeshDirect : PeerReach()
    data object MeshRelay : PeerReach()

    /** On the mesh, with no live session that says which way the next packets go. */
    data object Mesh : PeerReach()

    /** The endpoint could not be reached and the channel runs over its fallback, through the public edge. */
    data class Fallback(val host: String) : PeerReach()

    companion object {
        /**
         * The connection the peer [name] rides: the one whose peer has that name, else the one called that.
         * Null for a legacy peer, a disabled or unknown connection, or one the Space claims nothing about
         * (an incoming one, a public origin while on its endpoint).
         */
        fun of(name: String, connections: List<PeerConnection>): PeerReach? {
            val c = connections.firstOrNull { it.peerName == name } ?: connections.firstOrNull { it.label == name } ?: return null
            if (c.enabled == false) return null
            if (c.via == "fallback") {
                val host = c.fallback?.let { f -> try { URI(f).authority } catch (e: Exception) { null } } ?: c.fallback ?: return null
                return Fallback(host)
            }
            if (c.meshNode == null) return null
            return when (c.meshPath) {
                "direct" -> MeshDirect
                "relay" -> MeshRelay
                else -> Mesh
            }
        }
    }
}

// Uptime

/** `GET /api/space/uptime`: this Space's running time on this machine, across restarts. */
data class SpaceUptime(
    val currentMs: Double,
    val totalMs: Double,
    val firstStartedAt: String,
    val startedAt: String? = null,
    val restarts: Int? = null,
) {
    companion object {
        fun decode(text: String?): SpaceUptime? {
            val u = Json.obj(text)?.obj("uptime") ?: return null
            return SpaceUptime(
                currentMs = u.dbl("currentMs") ?: return null,
                totalMs = u.dbl("totalMs") ?: return null,
                firstStartedAt = u.str("firstStartedAt") ?: return null,
                startedAt = u.str("startedAt"),
                restarts = u.int("restarts"),
            )
        }
    }
}

// Runtimes and speech providers

/** The word a runtime or speech provider cell shows (`runtimeState`, `speechState`). */
enum class CellWord { ready, unreachable, notInstalled, notSignedIn, limited, probeTimedOut, unchecked, off, notFound }

/** What a cell reads: its dot, its word, and, while it rests, why ([restKind] is then the word). */
data class CellState(val tone: StatusTone, val word: CellWord, val restKind: String? = null)

private fun cellState(problem: String?, word: CellWord, restKind: String?): CellState {
    val rest = if (word == CellWord.limited) restKind else null
    // Red only for a cell something uses that cannot answer; amber while it rests; an unused one is grey.
    val tone = when {
        problem == "limited" -> StatusTone.paused
        problem != null -> StatusTone.down
        word == CellWord.ready -> StatusTone.ok
        else -> StatusTone.idle
    }
    return CellState(tone, word, rest)
}

/** One runtime on one machine (`GET /api/model/status` `machines`); [machine] "" is the Space's own. */
data class RuntimeCell(
    val machine: String,
    val runtime: String,
    val kind: String = "",
    val reachable: Boolean? = null,
    val installed: Boolean? = null,
    val signedIn: Boolean? = null,
    val detail: String? = null,
    val probeTimedOut: Boolean? = null,
    val checkedAt: String? = null,
    val limitedUntil: String? = null,
    val restKind: String? = null,
    val lastError: String? = null,
    val lastErrorKind: String? = null,
    val lastOkAt: String? = null,
    val used: Boolean = false,
    val problem: String? = null,
) {
    val id: String get() = "$machine|$runtime"

    val state: CellState
        get() {
            val word = when {
                reachable == false -> CellWord.unreachable
                installed == false -> CellWord.notInstalled
                signedIn == false -> CellWord.notSignedIn
                limitedUntil != null -> CellWord.limited
                probeTimedOut == true -> CellWord.probeTimedOut
                checkedAt != null || lastOkAt != null -> CellWord.ready
                else -> CellWord.unchecked
            }
            return cellState(problem, word, restKind)
        }

    companion object : JsonReader<RuntimeCell> {
        override fun from(o: JSONObject): RuntimeCell? {
            val runtime = o.str("runtime") ?: return null
            return RuntimeCell(
                machine = o.str("machine") ?: "",
                runtime = runtime,
                kind = o.str("kind") ?: "",
                reachable = o.bool("reachable"),
                installed = o.bool("installed"),
                signedIn = o.bool("signedIn"),
                detail = o.str("detail"),
                probeTimedOut = o.bool("probeTimedOut"),
                checkedAt = o.str("checkedAt"),
                limitedUntil = o.str("limitedUntil"),
                restKind = o.str("restKind"),
                lastError = o.str("lastError"),
                lastErrorKind = o.str("lastErrorKind"),
                lastOkAt = o.str("lastOkAt"),
                used = o.bool("used") == true,
                problem = o.str("problem"),
            )
        }
    }
}

/** A key and the list it falls back to, in the order the Space sent them. */
data class FallbackList(val key: String, val list: List<String>)

private fun fallbacks(o: JSONObject?): List<FallbackList> =
    o?.keyList()?.mapNotNull { k -> o.strings(k)?.takeIf { it.isNotEmpty() }?.let { FallbackList(k, it) } } ?: emptyList()

/** `GET /api/model/status`: every machine's runtimes, the fallback chains, what is offered to other Spaces. */
data class RuntimeStatus(
    val cells: List<RuntimeCell> = emptyList(),
    val servesPeers: List<String> = emptyList(),
    val fallback: List<FallbackList> = emptyList(),
) {
    companion object {
        fun decode(text: String?): RuntimeStatus? {
            val o = Json.obj(text) ?: return null
            return RuntimeStatus(Json.lossy(o.arr("machines"), RuntimeCell), o.strings("servesPeers") ?: emptyList(), fallbacks(o.obj("fallback")))
        }
    }
}

/** One speech provider (`GET /api/speech` `providers`). */
data class SpeechCell(
    val provider: String,
    val kind: String = "",
    val capabilities: List<String> = emptyList(),
    val selfHosted: Boolean = false,
    /** "" = this machine, a peer's name, or an API's host. */
    val where: String = "",
    val off: String? = null,
    val located: Boolean = false,
    val reachable: Boolean? = null,
    val signedIn: Boolean? = null,
    val detail: String? = null,
    val limitedUntil: String? = null,
    val restKind: String? = null,
    val lastError: String? = null,
    val lastErrorKind: String? = null,
    val lastOkAt: String? = null,
    val roles: List<String> = emptyList(),
    val used: Boolean = false,
    val problem: String? = null,
) {
    val id: String get() = provider

    val state: CellState
        get() {
            val word = when {
                off != null -> CellWord.off
                !located -> CellWord.notFound
                reachable == false -> CellWord.unreachable
                signedIn == false -> CellWord.notSignedIn
                limitedUntil != null -> CellWord.limited
                else -> CellWord.ready
            }
            return cellState(problem, word, restKind)
        }

    companion object : JsonReader<SpeechCell> {
        override fun from(o: JSONObject): SpeechCell? {
            val provider = o.str("provider") ?: return null
            return SpeechCell(
                provider = provider,
                kind = o.str("kind") ?: "",
                capabilities = o.strings("capabilities") ?: emptyList(),
                selfHosted = o.bool("selfHosted") == true,
                where = o.str("where") ?: "",
                off = o.str("off"),
                located = o.bool("located") == true,
                reachable = o.bool("reachable"),
                signedIn = o.bool("signedIn"),
                detail = o.str("detail"),
                limitedUntil = o.str("limitedUntil"),
                restKind = o.str("restKind"),
                lastError = o.str("lastError"),
                lastErrorKind = o.str("lastErrorKind"),
                lastOkAt = o.str("lastOkAt"),
                roles = o.strings("roles") ?: emptyList(),
                used = o.bool("used") == true,
                problem = o.str("problem"),
            )
        }
    }
}

/** `GET /api/speech`: the providers, the choices, and the last 24 hours. */
data class SpeechStatus(
    val configError: String? = null,
    val warnings: List<String> = emptyList(),
    /** asr, tts, live → provider, those set only. */
    val defaults: List<Pair<String, String>> = emptyList(),
    val fallback: List<FallbackList> = emptyList(),
    val providers: List<SpeechCell> = emptyList(),
    val usage: Usage = Usage(),
) {
    data class Usage(val calls: Long = 0, val audioSeconds: Double = 0.0, val chars: Long = 0, val costUsd: Double = 0.0, val unpriced: Long = 0)

    /** The group shows when there is a provider or a configuration that does not load. */
    val shown: Boolean get() = providers.isNotEmpty() || configError != null

    companion object {
        private val ROLES = listOf("asr", "tts", "live")

        fun decode(text: String?): SpeechStatus? {
            val o = Json.obj(text) ?: return null
            val defaults = o.obj("default")
            val usage = o.obj("usage24h")
            val fallback = o.obj("fallback")
            return SpeechStatus(
                configError = o.str("configError"),
                warnings = o.strings("warnings") ?: emptyList(),
                defaults = ROLES.mapNotNull { r -> defaults?.str(r)?.let { r to it } },
                fallback = ROLES.mapNotNull { r -> fallback?.strings(r)?.takeIf { it.isNotEmpty() }?.let { FallbackList(r, it) } },
                providers = Json.lossy(o.arr("providers"), SpeechCell),
                usage = Usage(
                    calls = usage?.long("calls") ?: 0,
                    audioSeconds = usage?.dbl("audioSeconds") ?: 0.0,
                    chars = usage?.long("chars") ?: 0,
                    costUsd = usage?.dbl("costUsd") ?: 0.0,
                    unpriced = usage?.long("unpriced") ?: 0,
                ),
            )
        }
    }
}

// The whole

/** What the Status section reads beside services and backups; null where a route did not answer. */
data class StatusReport(
    val mesh: MeshInfo? = null,
    val connections: List<PeerConnection> = emptyList(),
    val uptime: SpaceUptime? = null,
    val runtimes: RuntimeStatus? = null,
    val speech: SpeechStatus? = null,
) {
    fun reach(peer: String): PeerReach? = PeerReach.of(peer, connections)

    companion object {
        /**
         * Problems the summary counts, as the panel does: a service that runs and does not answer, a peer
         * that is not up, a runtime or speech provider something uses that cannot answer, a speech
         * configuration that does not load, a backup that went stale.
         */
        fun problems(settings: SpaceSettings?, peersDown: Int, report: StatusReport?): Int {
            var n = peersDown
            settings?.let { s ->
                n += s.services.count { it.status == "active" && it.health == "down" }
                n += s.backups.count { it.stale == true && it.retired != true }
            }
            report?.runtimes?.let { r -> n += r.cells.count { it.problem != null } }
            report?.speech?.let { sp -> n += sp.providers.count { it.problem != null } + if (sp.configError != null) 1 else 0 }
            return n
        }
    }
}

// Service control

/** What a service row may do now (docs/supervision.md): `POST /api/apps/:app/service {action}`. */
enum class ServiceAction { start, stop, restart }

object ServiceControl {
    fun path(app: String): String = "/api/apps/${SpacePath.escape(app)}/service"

    /**
     * The actions a row offers: only a unit the Space itself runs (not the operator's, not a peer's), of
     * an app that is active, and only what can do something now: no Start on a service that answers, no
     * Stop on one that is down.
     */
    fun actions(s: SpaceService): List<ServiceAction> {
        if (s.peer != null || s.supervisor != "space" || s.status != "active") return emptyList()
        return ServiceAction.entries.filter { a ->
            when (a) {
                ServiceAction.start -> s.health != "ok"
                ServiceAction.stop -> s.health != "down"
                ServiceAction.restart -> true
            }
        }
    }
}

/** How lengths of time read in the Status section (the panel's `fmtDuration`, `time.*`). */
object StatusWords {
    fun duration(ms: Double, lang: String = Lang.current): String {
        val zh = lang == "zh"
        if (!ms.isFinite()) return "–"
        if (ms < 1000) return "${Math.max(0L, Nums.long(roundHalfAway(ms), 0))}${if (zh) " 毫秒" else " ms"}"
        val s = Nums.long(roundHalfAway(ms / 1000), 0)
        if (s < 60) return if (zh) "$s 秒" else "${s}s"
        val m = s / 60
        if (m < 60) return when {
            s % 60 == 0L -> if (zh) "$m 分" else "${m}m"
            else -> if (zh) "$m 分 ${s % 60} 秒" else "${m}m ${s % 60}s"
        }
        val h = m / 60
        if (h < 24) return when {
            m % 60 == 0L -> if (zh) "$h 小时" else "${h}h"
            else -> if (zh) "$h 小时 ${m % 60} 分" else "${h}h ${m % 60}m"
        }
        val d = h / 24
        return when {
            h % 24 == 0L -> if (zh) "$d 天" else "${d}d"
            else -> if (zh) "$d 天 ${h % 24} 小时" else "${d}d ${h % 24}h"
        }
    }

    /** `asr → whisper; tts → qwen`, as the panel joins a list of choices. */
    fun pairs(list: List<Pair<String, String>>): String = list.joinToString("; ") { (k, v) -> "$k → $v" }

    fun fallbacks(list: List<FallbackList>): String = list.joinToString("; ") { "${it.key} → ${it.list.joinToString(", ")}" }
}
