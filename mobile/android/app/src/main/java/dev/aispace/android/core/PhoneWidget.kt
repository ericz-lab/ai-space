package dev.aispace.android.core

import org.json.JSONObject
import java.net.URI
import java.time.Duration
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.UUID

/*
 * The Space's `items` widgets on the phone's home screen, without any Android: what is kept of each, what
 * one shows and when it says how old that is, which action a tap sends, and where a tap leads. The views
 * are in `widget/`, the requests in `live/PhoneWidgets.kt`.
 */

/** Which widget of which saved Space a widget on the home screen shows. */
data class WidgetPlacement(val space: UUID, val widget: String)

/** A widget as the Space last sent it, and when that was. */
data class KeptWidget(val json: String, val readAt: Instant) {
    val widget: CatalogWidget? by lazy { Json.obj(json)?.let { CatalogWidget.from(it) } }
}

/** An action tapped on the home screen, until its outcome is known. [done]: what a check becomes by it. */
data class WidgetTick(val widget: String, val action: String, val done: Boolean, val at: Instant, val sent: Boolean = false)

/** A line under a widget's content after an action: the app's word, or that it did not work. */
data class WidgetNote(val failed: Boolean, val text: String)

/** What is known of one Space's widgets that stand on the home screen; kept as one file, without any credential. */
data class SpaceWidgets(
    val access: Access = Access.Open,
    val kept: Map<String, KeptWidget> = emptyMap(),
    /** Asked for, and the Space has no such widget (any more). */
    val gone: Set<String> = emptySet(),
    /** What the app behind a widget said instead of its content, last time. */
    val errors: Map<String, String> = emptyMap(),
    val ticks: List<WidgetTick> = emptyList(),
    val notes: Map<String, WidgetNote> = emptyMap(),
    /** The Space was asked and nobody answered. */
    val isAway: Boolean = false,
) {
    enum class Access { Open, SignIn, Unpaired }

    /**
     * The Space's answer to `GET /api/widgets`, of which only the widgets in [placed] are kept; null when it is
     * not one. An app that fails for now leaves what it sent before in place.
     */
    fun read(body: String, placed: Set<String>, now: Instant): SpaceWidgets? {
        val rows = rows(body) ?: return null
        val kept = HashMap<String, KeptWidget>()
        val gone = HashSet<String>()
        val errors = HashMap<String, String>()
        for (id in placed) {
            val row = rows[id]
            when {
                row == null -> gone.add(id)
                row.bool("ok") == false -> {
                    errors[id] = row.str("error").orEmpty()
                    this.kept[id]?.let { kept[id] = it }
                }
                else -> kept[id] = KeptWidget(row.toString(), now)
            }
        }
        return SpaceWidgets(Access.Open, kept, gone, errors, ticks.filter { it.widget in kept }, emptyMap())
    }

    /** Nobody answered: what was there stays, with its age. */
    fun away(): SpaceWidgets = copy(isAway = true)

    /** The Space lets nobody in without a sign-in, or a new code: what it showed goes. */
    fun shut(access: Access): SpaceWidgets = SpaceWidgets(access)

    /** What only [placed] needs. */
    fun only(placed: Set<String>): SpaceWidgets = copy(
        kept = kept.filterKeys { it in placed }, gone = gone.filter { it in placed }.toSet(), errors = errors.filterKeys { it in placed },
        ticks = ticks.filter { it.widget in placed }, notes = notes.filterKeys { it in placed },
    )

    /**
     * A tap on a control, or null when nothing may be sent: the widget as it is now no longer offers the action,
     * the same one is on its way, or it asks a question first, which only the app can.
     */
    fun tap(widget: String, action: String, now: Instant): SpaceWidgets? {
        if (access != Access.Open) return null
        val w = kept[widget]?.widget ?: return null
        val a = action(w, action) ?: return null
        if (!sendsFromHome(w, a) || !WidgetInteract.stillOffered(w, a)) return null
        if (ticks.any { it.widget == widget && it.action == action }) return null
        return copy(ticks = ticks + WidgetTick(widget, action, !a.done, now), notes = notes - widget)
    }

    /** The oldest action not sent yet, marked as sent: it is kept so before it goes, so that it never goes twice. */
    fun next(): Pair<SpaceWidgets, WidgetTick>? {
        val t = ticks.firstOrNull { !it.sent } ?: return null
        val sent = t.copy(sent = true)
        return copy(ticks = ticks.map { if (it == t) sent else it }) to sent
    }

    /**
     * The action arrived: the widget as the Space read it again, with the app's [message] when it said one. Nothing
     * changes for a [tick] that is not waited for any more: the person signed out, or took the widget away.
     */
    fun done(tick: WidgetTick, fresh: String?, message: String?, now: Instant): SpaceWidgets = if (tick !in ticks) this else copy(
        kept = if (fresh != null && tick.widget in kept) kept + (tick.widget to KeptWidget(fresh, now)) else kept,
        ticks = ticks - tick,
        notes = if (message.isNullOrEmpty()) notes else notes + (tick.widget to WidgetNote(false, message)),
        isAway = false,
    )

    /** It did not: the control goes back to what it was, and [why] says so. */
    fun failed(tick: WidgetTick, why: String): SpaceWidgets =
        if (tick !in ticks) this else copy(ticks = ticks - tick, notes = notes + (tick.widget to WidgetNote(true, why)))

    /** Whether what the Space shows now is what [tick] was to do, for one whose answer never came. */
    fun shows(tick: WidgetTick): Boolean {
        val w = kept[tick.widget]?.widget ?: return false
        return action(w, tick.action) == null || isSo(w, tick)
    }

    fun toJson(): JSONObject = JSONObject()
        .put("access", access.name)
        .put("away", isAway)
        .put("kept", JSONObject().also { o -> kept.forEach { (id, k) -> o.put(id, JSONObject().put("json", k.json).put("readAt", k.readAt.toEpochMilli())) } })
        .put("gone", org.json.JSONArray(gone.toList()))
        .put("errors", JSONObject().also { o -> errors.forEach { (id, e) -> o.put(id, e) } })
        .put("ticks", org.json.JSONArray().also { a ->
            ticks.forEach { a.put(JSONObject().put("widget", it.widget).put("action", it.action).put("done", it.done).put("at", it.at.toEpochMilli()).put("sent", it.sent)) }
        })
        .put("notes", JSONObject().also { o -> notes.forEach { (id, n) -> o.put(id, JSONObject().put("failed", n.failed).put("text", n.text)) } })

    companion object {
        const val PATH = "/api/widgets"

        /** An action tapped longer ago than this is not sent any more: whoever tapped it has looked and gone. */
        val ACTION_ENDS: Duration = Duration.ofSeconds(60)

        /** Whether a control acts from the home screen. Any other opens the app, which can ask and take a text. */
        fun sendsFromHome(widget: CatalogWidget, action: WidgetAction): Boolean =
            widget.peer == null && action.confirm == null && action.kind.onBlock

        /** How long a check is taken to be as it was last read. */
        val CHECK_HOLDS: Duration = Duration.ofSeconds(10)

        /** Whether [widget] already has the check of [tick] as it was to become. Sent now, the action would undo that. */
        fun isSo(widget: CatalogWidget, tick: WidgetTick): Boolean =
            action(widget, tick.action)?.let { it.kind == WidgetAction.Kind.check && it.done == tick.done } == true

        private fun action(widget: CatalogWidget, id: String): WidgetAction? =
            WidgetFace.blocks(widget).firstNotNullOfOrNull { b -> b.action?.takeIf { it.id == id } }

        /** The widgets of an answer to [PATH] as they came, by id, in its order; null when it is not the Space's. */
        fun rows(body: String): Map<String, JSONObject>? {
            val o = Json.obj(body) ?: return null
            val list = o.arr("widgets") ?: return null
            if (o.bool("ok") == false) return null
            val out = LinkedHashMap<String, JSONObject>()
            for (i in 0 until list.length()) {
                val row = list.opt(i) as? JSONObject ?: continue
                row.str("id")?.let { out[it] = row }
            }
            return out
        }

        /** What [toJson] wrote; an empty one for a file that cannot be read. */
        fun from(o: JSONObject): SpaceWidgets {
            fun time(at: JSONObject, key: String) = Times.fromMillis(at.dbl(key) ?: 0.0)
            val kept = HashMap<String, KeptWidget>()
            o.obj("kept")?.let { all -> for (id in all.keyList()) all.obj(id)?.let { k -> k.str("json")?.let { kept[id] = KeptWidget(it, time(k, "readAt")) } } }
            val errors = HashMap<String, String>()
            o.obj("errors")?.let { all -> for (id in all.keyList()) all.str(id)?.let { errors[id] = it } }
            val notes = HashMap<String, WidgetNote>()
            o.obj("notes")?.let { all -> for (id in all.keyList()) all.obj(id)?.let { n -> notes[id] = WidgetNote(n.bool("failed") ?: false, n.str("text").orEmpty()) } }
            val gone = o.arr("gone")?.let { a -> (0 until a.length()).mapNotNull { a.opt(it) as? String }.toSet() } ?: emptySet()
            val ticks = Json.lossy(o.arr("ticks")) { t ->
                WidgetTick(t.str("widget") ?: return@lossy null, t.str("action") ?: return@lossy null, t.bool("done") ?: true, time(t, "at"), t.bool("sent") ?: true)
            }
            return SpaceWidgets(Access.entries.firstOrNull { it.name == o.str("access") } ?: Access.Open, kept, gone, errors, ticks, notes, o.bool("away") ?: false)
        }
    }
}

/** What a widget on the home screen shows: its content, or one plain sentence. */
sealed class WidgetFace {
    /** Nothing was chosen for it yet. */
    data object Choose : WidgetFace()
    data object Loading : WidgetFace()
    data object SignIn : WidgetFace()
    data object Unpaired : WidgetFace()
    data object SpaceRemoved : WidgetFace()
    data object Gone : WidgetFace()
    /** Nobody answers, and there is nothing from before. */
    data object Away : WidgetFace()
    /** The app behind it failed, in its own words, and there is nothing from before. */
    data class Failed(val error: String) : WidgetFace()
    data class Shown(
        val widget: CatalogWidget,
        /** When the content is from, once it is old. */
        val age: Age?,
        /** Each check as it is drawn while its action is on its way, by action id. */
        val pending: Map<String, Boolean>,
        val note: WidgetNote?,
    ) : WidgetFace()

    /** Old content; [at] is null when nobody knows from when (a connected Space that sent no time). */
    data class Age(val at: Instant?)

    companion object {
        /** Content without a limit of its own is old an hour after it was last read. */
        val OLD_AFTER: Duration = Duration.ofHours(1)

        fun of(placement: WidgetPlacement?, isSaved: Boolean, known: SpaceWidgets?, now: Instant): WidgetFace {
            if (placement == null) return Choose
            if (!isSaved) return SpaceRemoved
            if (known == null) return Loading
            when (known.access) {
                SpaceWidgets.Access.SignIn -> return SignIn
                SpaceWidgets.Access.Unpaired -> return Unpaired
                SpaceWidgets.Access.Open -> {}
            }
            val id = placement.widget
            if (id in known.gone) return Gone
            val kept = known.kept[id]
            val widget = kept?.widget
            if (widget == null) {
                known.errors[id]?.let { return Failed(it) }
                return if (known.isAway) Away else Loading
            }
            return Shown(widget, age(widget, kept.readAt, now), known.ticks.filter { it.widget == id }.associate { it.action to it.done }, known.notes[id])
        }

        /** When a content says how old it is: past the limit it came with, else an hour after it was read. */
        fun age(widget: CatalogWidget, readAt: Instant, now: Instant): Age? {
            val asOf = widget.asOf?.let { Times.parse(it) }
            val limit = widget.staleAfterMs
            return when {
                // The machine it lives on does not answer the Space.
                widget.stale == true -> Age(asOf)
                asOf != null && limit != null -> Age(asOf).takeIf { Duration.between(asOf, now).toMillis() > limit }
                Duration.between(readAt, now) > OLD_AFTER -> Age(asOf ?: readAt)
                else -> null
            }
        }

        /** What is drawn of a widget: the blocks of its first view, else its blocks; empty means its list. */
        fun blocks(widget: CatalogWidget): List<WidgetBlock> = widget.cardViews?.first()?.blocks ?: widget.blocks.orEmpty()

        /** Whether a widget can stand on the home screen; a page the app draws itself cannot. */
        fun fits(widget: CatalogWidget): Boolean = widget.kind == null || widget.kind == "items"
    }
}

/** Where a tap leads. Nothing a widget carries opens another scheme than this app's own links and the web's. */
object WidgetLinks {
    /** The link of a tap on the widget itself: its conversation, its place in the shell, or its app. */
    fun tap(widget: CatalogWidget): String {
        val scheme = DeepLink.scheme
        fun known(link: String) = link.takeIf { DeepLink.parse(it) != null }
        widget.conversation?.let { known("$scheme://talk?id=${Urls.encodeQueryValue(it)}") }?.let { return it }
        if (widget.app != "space") return "$scheme://open?app=${Urls.encodeQueryValue(if (widget.peer != null) "${widget.peer}/${widget.app}" else widget.app)}"
        return widget.link?.let { known("$scheme://open?place=${Urls.encodeQueryValue(it)}") } ?: "$scheme://show"
    }

    /** A row's own address, resolved against the Space: http or https only. */
    fun row(url: String?, space: URI): URI? {
        if (url.isNullOrEmpty()) return null
        val to = Urls.resolve(space, url) ?: return null
        return to.takeIf { Urls.scheme(it) in WEB && !Urls.host(it).isNullOrEmpty() && it.rawUserInfo == null }
    }

    private val WEB = setOf("http", "https")

    /**
     * The widget `aispace://widget?id=…` asks to put on the home screen. Not one of the [DeepLink]s: only a tap on the
     * Space's own page leads there, and no other app or site.
     */
    fun adding(url: URI): String? {
        if (Urls.scheme(url) != DeepLink.scheme || Urls.host(url) != "widget") return null
        val id = Urls.queryItems(url.rawQuery).firstOrNull { it.first == "id" }?.second ?: return null
        return id.takeIf { it.isNotEmpty() && it.length <= 400 && it.none { c -> c.isISOControl() } }
    }

    /** Tells the shell's page that this app can (`data-client-widgets`, beside `data-client-mic`). */
    const val script = "document.documentElement.setAttribute('data-client-widgets','1')"
}

/**
 * A time as a widget writes it. Never "5m ago": a widget is drawn now and looked at later, and nobody draws it
 * again in between.
 */
object WidgetClock {
    fun string(at: Instant, now: Instant, zone: ZoneId = ZoneId.systemDefault(), lang: String = Lang.current, is24Hour: Boolean = true): String {
        val t = at.atZone(zone)
        val n = now.atZone(zone)
        val zh = lang == "zh"
        val clock = if (is24Hour) "HH:mm" else if (zh) "ah:mm" else "h:mm a"
        val day = if (zh) "M月d日" else "MMM d"
        val pattern = when {
            t.toLocalDate() == n.toLocalDate() -> clock
            t.year == n.year -> "$day $clock"
            else -> if (zh) "yyyy年M月d日" else "MMM d, yyyy"
        }
        return DateTimeFormatter.ofPattern(pattern, BlockFormat.locale(lang)).format(t)
    }
}
