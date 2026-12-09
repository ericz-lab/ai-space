package dev.aispace.android.core

import org.json.JSONObject
import java.text.Normalizer
import java.text.NumberFormat
import java.util.Locale

/*
 * The App Store (docs/app-catalog.md#the-app-store), as the web panel's src/web/AppCatalog.tsx and
 * Store.tsx read the catalog: the answer's shapes, what each tab lists, what an app's state offers,
 * download counts and progress in words, and the add-app dialog's rules (src/web/AppForms.tsx).
 * Pure Kotlin, so all of it is tested on the JVM.
 */

/** A text in English with its Chinese when the catalog has one (`{ en, zh? }`). */
data class StoreText(val en: String, val zh: String? = null) {
    /** The text in [lang]: Chinese when asked for and present, else English (AppCatalog.tsx `loc`). */
    fun pick(lang: String = Lang.current): String = if (lang == "zh" && !zh.isNullOrEmpty()) zh else en

    companion object : JsonReader<StoreText> {
        override fun from(o: JSONObject): StoreText? {
            return StoreText(o.str("en") ?: return null, o.str("zh"))
        }
    }
}

/** One catalog app as `GET /api/app-catalog` lists it. */
data class StoreApp(
    val name: String,
    val title: StoreText,
    val description: StoreText,
    val icon: String? = null,
    val repo: String = "",
    val license: String = "",
    val recommended: Boolean = false,
    val needs: List<String> = emptyList(),
    val online: List<StoreText> = emptyList(),
    val publisher: Publisher,
    /** Downloads from the default store since its counter started; null when 0 or unknown. */
    val downloads: Long? = null,
    val latest: Release? = null,
    val installed: Installed? = null,
    /** available, installed, update, unreleased or legacy. */
    val state: String,
) {
    data class Publisher(val id: String, val name: String, val keyId: String, val url: String? = null, val trusted: Boolean = false) {
        companion object : JsonReader<Publisher> {
            override fun from(o: JSONObject): Publisher? {
                return Publisher(
                    o.str("id") ?: "", o.str("name") ?: return null, o.str("keyId") ?: "", o.str("url"), o.bool("trusted") == true,
                )
            }
        }
    }

    data class Release(val version: String, val tag: String, val sourcePackage: Boolean) {
        companion object : JsonReader<Release> {
            override fun from(o: JSONObject): Release? {
                return Release(o.str("version") ?: return null, o.str("tag") ?: "", o.bool("sourcePackage") == true)
            }
        }
    }

    /** What is on this Space: the version, how it came (package, source, local), and its source copy. */
    data class Installed(val version: String, val origin: String, val ref: String? = null, val dev: Boolean = false, val source: String? = null) {
        companion object : JsonReader<Installed> {
            override fun from(o: JSONObject): Installed? {
                return Installed(
                    o.str("version") ?: return null, o.str("origin") ?: "local", o.str("ref"), o.bool("dev") == true, o.str("source"),
                )
            }
        }
    }

    fun displayTitle(lang: String = Lang.current): String = title.pick(lang)

    companion object : JsonReader<StoreApp> {
        override fun from(o: JSONObject): StoreApp? {
            return StoreApp(
                name = o.str("name") ?: return null,
                title = o.obj("title")?.let { StoreText.from(it) } ?: StoreText(o.str("name")!!),
                description = o.obj("description")?.let { StoreText.from(it) } ?: StoreText(""),
                icon = o.str("icon"),
                repo = o.str("repo") ?: "",
                license = o.str("license") ?: "",
                recommended = o.bool("recommended") == true,
                needs = o.strings("needs") ?: emptyList(),
                online = Json.lossy(o.arr("online"), StoreText),
                publisher = o.obj("publisher")?.let { Publisher.from(it) } ?: return null,
                downloads = o.long("downloads")?.takeIf { it > 0 },
                latest = o.obj("latest")?.let { Release.from(it) },
                installed = o.obj("installed")?.let { Installed.from(it) },
                state = o.str("state") ?: return null,
            )
        }
    }
}

/** One catalog the Space reads, and whether this copy is current. */
data class StoreSource(val url: String, val ok: Boolean, val stale: Boolean = false, val error: String? = null, val fetchedAt: String? = null, val apps: Int = 0) {
    companion object : JsonReader<StoreSource> {
        override fun from(o: JSONObject): StoreSource? {
            return StoreSource(
                o.str("url") ?: return null, o.bool("ok") == true, o.bool("stale") == true, o.str("error"), o.str("fetchedAt"), o.int("apps") ?: 0,
            )
        }
    }
}

/** `GET /api/app-catalog`: the catalogs, their apps, and whether this machine has git (for source installs). */
data class StoreView(val sources: List<StoreSource>, val apps: List<StoreApp>, val git: Boolean) {
    val updates: List<StoreApp> get() = apps.filter { it.state == "update" }

    /** The catalogs that could not be read now (a last copy shown, or nothing). */
    val broken: List<StoreSource> get() = sources.filter { !it.ok }

    /** When the oldest catalog shown was read. */
    val readAt: String? get() = sources.mapNotNull { it.fetchedAt }.minOrNull()

    fun app(name: String): StoreApp? = apps.firstOrNull { it.name == name }

    companion object : JsonReader<StoreView> {
        override fun from(o: JSONObject): StoreView? {
            if (o.bool("ok") == false) return null
            return StoreView(Json.lossy(o.arr("sources"), StoreSource), Json.lossy(o.arr("apps"), StoreApp), o.bool("git") == true)
        }
    }
}

/** Where an install or upgrade in flight is (`GET /api/app-catalog/progress`). */
data class StoreProgress(val app: String, val kind: String, val stage: String, val received: Long? = null, val total: Long? = null) {
    /** How far a download is, 0 to 100; null while the step has no measure. */
    val percent: Int?
        get() {
            val total = total ?: return null
            if (stage != "download" || total <= 0) return null
            return Nums.int((received ?: 0) * 100.0 / total, 0).coerceIn(0, 100)
        }

    companion object : JsonReader<StoreProgress> {
        override fun from(o: JSONObject): StoreProgress? {
            return StoreProgress(
                o.str("app") ?: return null, o.str("kind") ?: "install", o.str("stage") ?: return null, o.long("received"), o.long("total"),
            )
        }

        /** The step of [app] in the answer, or null. */
        fun of(answer: String, app: String): StoreProgress? =
            Json.obj(answer)?.arr("progress")?.let { Json.lossy(it, StoreProgress) }?.firstOrNull { it.app == app }
    }
}

/** A refusal of a change: `{ ok: false, error, code, publisher? }` (docs/app-catalog.md#api). */
data class StoreRefusal(val error: String, val code: String? = null, val publisher: StoreApp.Publisher? = null) {
    companion object {
        /** The refusal in an answer, or null when the answer says the change went through. */
        fun of(status: Int, body: String): StoreRefusal? {
            val o = Json.obj(body)
            if (status in 200..299 && o?.bool("ok") != false) return null
            return StoreRefusal(
                error = o?.str("error") ?: SpaceApi.reason(status),
                code = o?.str("code"),
                publisher = o?.obj("publisher")?.let { StoreApp.Publisher.from(it) },
            )
        }
    }
}

/** How a change is asked for: from a package or source, with or without the source copy, over changed source. */
data class StoreRequest(
    val from: String? = null,
    val withSource: Boolean? = null,
    val replaceSource: Boolean = false,
    val trust: Boolean = false,
) {
    fun json(): JSONObject = JSONObject().apply {
        from?.let { put("from", it) }
        withSource?.let { put("withSource", it) }
        if (replaceSource) put("replaceSource", true)
        if (trust) put("trust", true)
    }
}

enum class StoreTab { Discover, Installed, Updates }

/** The one button of a card: what the app's state asks for. */
enum class StoreButton { Install, Update, Open, Installed, FromSource, Legacy, Unreleased }

/** Every change the details page offers for one app (Store.tsx `Detail`). */
data class StoreChoices(
    val install: Boolean,
    /** The tick "with source you can change", when the release has a source package. */
    val withSourceChoice: Boolean,
    val update: Boolean,
    /** Update over source the owner changed (`replaceSource`). */
    val replaceUpdate: Boolean,
    val fromSource: Boolean,
    val rebuild: Boolean,
    val remove: Boolean,
    val legacy: Boolean,
)

object StoreRules {
    /**
     * Whether a change's answer was lost on the way rather than given: an answer that is not the
     * Space's own JSON (a proxy's 502 or 524 after its own time limit), with the Space perhaps still
     * at the change. Read [progress] and judge by the catalog then ([landed]).
     */
    fun answerLost(status: Int, body: String): Boolean = status >= 500 && Json.obj(body)?.has("ok") != true

    /** After a change whose answer was lost: whether the catalog shows it done. */
    fun landed(app: StoreApp?, kind: String): Boolean = when {
        app?.installed == null -> false
        kind == "install" -> true
        else -> app.state != "update"
    }

    /** The home screen's first-use card is hidden once dismissed, per Space, as the browser keeps it. */
    const val WELCOME_KEY = "catalog-welcome-dismissed"

    /** Recommended apps first, otherwise the catalog's order. */
    fun discoverOrder(apps: List<StoreApp>): List<StoreApp> = apps.withIndex()
        .sortedWith(compareByDescending<IndexedValue<StoreApp>> { it.value.recommended }.thenBy { it.index })
        .map { it.value }

    /** Every word of the query somewhere in the texts, case aside (src/web/screens.ts `matches`). */
    fun matches(query: String, vararg text: String?): Boolean {
        val hay = text.filterNotNull().filter { it.isNotEmpty() }.joinToString(" ").lowercase(Locale.ROOT)
        return query.lowercase(Locale.ROOT).split(Regex("\\s+")).filter { it.isNotEmpty() }.all { hay.contains(it) }
    }

    /** What a tab lists, narrowed by the search: the name, titles, descriptions and publisher. */
    fun tabApps(apps: List<StoreApp>, tab: StoreTab, query: String = ""): List<StoreApp> {
        val list = when (tab) {
            StoreTab.Discover -> discoverOrder(apps)
            StoreTab.Installed -> apps.filter { it.installed != null }
            StoreTab.Updates -> apps.filter { it.state == "update" }
        }
        if (query.isBlank()) return list
        return list.filter { a -> matches(query, a.name, a.title.en, a.title.zh, a.description.en, a.description.zh, a.publisher.name) }
    }

    /** Batch Install is offered on Discover while some app can be installed. */
    fun canBatch(apps: List<StoreApp>): Boolean = apps.any { it.state == "available" }

    /** A card's one button; [canOpen] when the panel lists the installed app here. */
    fun button(a: StoreApp, git: Boolean, canOpen: Boolean): StoreButton = when (a.state) {
        "available" -> StoreButton.Install
        "update" -> StoreButton.Update
        "installed" -> if (canOpen) StoreButton.Open else StoreButton.Installed
        "unreleased" -> if (git) StoreButton.FromSource else StoreButton.Unreleased
        "legacy" -> StoreButton.Legacy
        else -> StoreButton.Unreleased
    }

    fun choices(a: StoreApp, git: Boolean): StoreChoices {
        val i = a.installed
        val canInstall = a.state == "available"
        return StoreChoices(
            install = canInstall,
            withSourceChoice = canInstall && a.latest?.sourcePackage == true,
            update = a.state == "update" && a.latest != null,
            replaceUpdate = a.state == "update" && i?.source == "modified",
            fromSource = git && (canInstall || a.state == "unreleased" || (i != null && i.origin != "source")),
            rebuild = i?.source != null,
            remove = i != null,
            legacy = a.state == "legacy",
        )
    }

    /**
     * How many catalog apps a Space with none of them could install: the first-use card shows when
     * there are some. A Space with any catalog app, or an old deployment of one, has chosen already.
     */
    fun welcomeOffers(view: StoreView?): Int {
        if (view == null || view.apps.any { it.installed != null || it.state == "legacy" }) return 0
        return view.apps.count { it.state == "available" }
    }

    /**
     * A download count's number as the store shows it: whole below 10,000 in the reader's grouping,
     * then short with one decimal at most (1.2万, 12.3K); null for none. "1 download" has its own words.
     */
    fun downloads(n: Long?, lang: String = Lang.current): String? {
        if (n == null || n < 1) return null
        if (n < 10_000) return NumberFormat.getIntegerInstance(if (lang == "zh") Locale.CHINA else Locale.US).format(n)
        val steps = if (lang == "zh") listOf(100_000_000.0 to "亿", 10_000.0 to "万") else listOf(1e9 to "B", 1e6 to "M", 1e3 to "K")
        val (scale, unit) = steps.first { n >= it.first }
        val v = Math.round(n / scale * 10) / 10.0
        val text = if (v == Math.floor(v)) v.toLong().toString() else v.toString()
        return text + unit
    }

    /** Bytes as megabytes: one decimal below 10 MB (Store.tsx `mb`). */
    fun mb(n: Long): String = if (n < 10_485_760) String.format(Locale.ROOT, "%.1f MB", n / 1_048_576.0) else "${Math.round(n / 1_048_576.0)} MB"

    /** A key's short form, as the store shows it: its first 16 characters. */
    fun shortKey(keyId: String): String = keyId.take(16)

    /** The path of a change: `/api/app-catalog/<app>/install` or `/upgrade`. */
    fun changePath(app: String, kind: String): String = "/api/app-catalog/${SpacePath.escape(app)}/$kind"
}

/** A new app made by Studio (`POST /api/studio/apps`): what the dialog asks the assistant to build next. */
data class CreatedApp(val app: String, val version: String, val dir: String, val description: String)

/** The add-app dialog's rules (src/web/AppForms.tsx): a new app's name, and a link app's address. */
object AppForms {
    private val nameRule = Regex("^[a-z0-9][a-z0-9._-]{0,63}$")

    fun validName(name: String): Boolean = nameRule.matches(name.trim())

    /** A name made from the title the person types, until they type a name themselves. */
    fun slug(title: String): String = Normalizer.normalize(title.lowercase(Locale.ROOT), Normalizer.Form.NFKD)
        .replace(Regex("[^a-z0-9]+"), "-")
        .trim('-')
        .take(64)

    fun validLink(link: String): Boolean = Regex("^https?://").containsMatchIn(link.trim())

    /** `POST /api/studio/apps`'s body. */
    fun createBody(name: String, title: String, description: String): JSONObject = JSONObject()
        .put("name", name.trim())
        .apply { title.trim().takeIf { it.isNotEmpty() }?.let { put("title", it) } }
        .put("description", description.trim())

    /** The answer of `POST /api/studio/apps`, with what was asked for. */
    fun created(answer: String, description: String): CreatedApp? {
        val o = Json.obj(answer) ?: return null
        val build = o.obj("build") ?: return null
        return CreatedApp(build.str("app") ?: return null, build.str("version") ?: "", o.str("dir") ?: "", description.trim())
    }

    /** The id of the link app `POST /api/apps` made, to pin it. */
    fun linkedApp(answer: String): String? = Json.obj(answer)?.obj("app")?.let { it.str("id") ?: it.str("name") }

    /**
     * Where an uninstall goes: the hub's route for a peer's app, the panel's for this Space's
     * (AppForms.tsx `UninstallForm`).
     */
    fun uninstallPath(name: String, peer: String?): String =
        if (peer != null) "/api/peers/${SpacePath.escape(peer)}/apps/${SpacePath.escape(name)}" else "/api/apps/${SpacePath.escape(name)}"

    /**
     * A package app is not uninstalled by `/api/apps`: the Space answers 409 and names the package
     * lifecycle, whose route takes it (the App Store's Uninstall).
     */
    fun isPackageRefusal(code: Int, message: String): Boolean = code == 409 && message.contains("package lifecycle")

    fun packagePath(name: String): String = "/api/panel/packages/apps/${SpacePath.escape(name)}"
}
