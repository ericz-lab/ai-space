package dev.aispace.android.core

import org.json.JSONObject
import kotlin.math.abs
import kotlin.math.floor
import kotlin.math.max
import kotlin.math.min

/*
 * What a widget card does when it is touched (docs/app-spec.md#views-copy-and-actions): the
 * payload's views, copy text and write-back actions as the Space sends them, and the pure rules of
 * the web panel's src/web/widgets/widget-rules.ts and widget-interact.ts (the spark's nearest point, paging,
 * the swipe, what changed between two payloads, the chosen view per widget). The iPhone's
 * WidgetInteract.swift is the same port. A field this version cannot read is dropped, never fatal.
 */

/** A write-back control: on a block a `check` or a `button`, on the card an `input` or a `button`. */
data class WidgetAction(
    val id: String,
    val kind: Kind,
    val label: BlockText,
    val placeholder: BlockText? = null,
    val confirm: BlockText? = null,
    /** A `check` that is ticked: the same action again unticks it. */
    val done: Boolean = false,
) {
    enum class Kind {
        check, button, input;

        /** The kinds a block may carry; the card's footer takes `input` and `button`. */
        val onBlock: Boolean get() = this == check || this == button
        val onCard: Boolean get() = this == input || this == button
    }

    companion object : JsonReader<WidgetAction> {
        const val MAX_COPY = 8000
        /** The longest text an `input` sends (src/space/panel/blocks.ts `MAX_ACTION_VALUE`). */
        const val MAX_VALUE = 2000
        const val MAX_CARD_ACTIONS = 3
        const val MAX_VIEWS = 4
        private val ID = Regex("^[A-Za-z0-9._:-]{1,128}$")

        /** 1 to 128 of `[A-Za-z0-9._:-]`, as the Space checks it. */
        fun isId(s: String): Boolean = ID.matches(s)

        override fun from(o: JSONObject): WidgetAction? {
            val id = o.str("id")?.takeIf { isId(it) } ?: return null
            // An unknown kind drops the action.
            val kind = Kind.entries.firstOrNull { it.name == o.opt("kind") } ?: return null
            val label = BlockText.read(o, "label") ?: return null
            return WidgetAction(id, kind, label, if (kind == Kind.input) BlockText.read(o, "placeholder") else null, BlockText.read(o, "confirm"), kind == Kind.check && o.bool("done") == true)
        }
    }
}

/** One view of a card: a read-only switch between sets of blocks. */
data class WidgetViewDef(val id: String, val label: BlockText, val blocks: List<WidgetBlock>) {
    companion object : JsonReader<WidgetViewDef> {
        private val ID = Regex("^[a-z0-9][a-z0-9_-]{0,31}$")

        /** `^[a-z0-9][a-z0-9_-]{0,31}$` */
        fun isId(s: String): Boolean = ID.matches(s)

        override fun from(o: JSONObject): WidgetViewDef? {
            val id = o.str("id")?.takeIf { isId(it) } ?: return null
            val label = BlockText.read(o, "label") ?: return null
            val blocks = Json.lossy(o.arr("blocks"), WidgetBlock).take(12)
            return if (blocks.isEmpty()) null else WidgetViewDef(id, label, blocks)
        }
    }
}

/** The Space's answer to `POST /api/widgets/:app/:name/action` or `/refresh`. */
sealed class WidgetAnswer {
    data class Ok(val widget: CatalogWidget, val message: BlockText?) : WidgetAnswer()
    data class Failed(val error: String) : WidgetAnswer()

    companion object {
        /** `{ ok: true, widget, message? }`, else the error the Space or the app gave, else the HTTP status. */
        fun decode(status: Int, body: String?): WidgetAnswer {
            val o = Json.obj(body)
            val widget = o?.obj("widget")?.let { CatalogWidget.from(it) }
            if (o != null && o.bool("ok") == true && widget != null) return Ok(widget, BlockText.read(o, "message"))
            val error = o?.str("error")
            return Failed(if (!error.isNullOrEmpty()) error else "HTTP $status")
        }
    }
}

/** How a block's value changed between two payloads. */
enum class BlockChange { up, down, text }

object WidgetInteract {
    /**
     * Whether [widget], as it is now, still offers [action]: a card read again while its confirm was
     * asked may no longer declare it (or be failing), and then nothing is sent.
     */
    fun stillOffered(widget: CatalogWidget, action: WidgetAction): Boolean =
        widget.ok != false && action.id in widget.declaredActions

    /** The point of a spark under the finger: each point owns a slot of equal width, as it is drawn. */
    fun nearestIndex(x: Double, width: Double, n: Int): Int {
        if (n <= 0 || width <= 0) return -1
        // The chart is at least two slots wide (one point alone sits in the first slot).
        val slots = max(n, 2)
        return max(0, min(n - 1, floor(x / width * slots).toInt()))
    }

    /** Rows split into pages of `per`; a single page when they fit. */
    fun <T> pages(rows: List<T>, per: Int): List<List<T>> =
        if (per <= 0 || rows.size <= per) listOf(rows) else rows.chunked(per)

    /** The page to show after a horizontal swipe of `dx` (`dy` vertical), or the same page. */
    fun swipePage(page: Int, pages: Int, dx: Double, dy: Double): Int {
        if (abs(dx) < 40 || abs(dx) < abs(dy) * 1.5) return page
        return max(0, min(pages - 1, page + if (dx < 0) 1 else -1))
    }

    /** The page a step forward or back moves to (an accessibility action, an arrow key), within bounds. */
    fun step(page: Int, pages: Int, forward: Boolean): Int = max(0, min(pages - 1, page + if (forward) 1 else -1))

    private sealed class Measure {
        data class Number(val v: Double) : Measure()
        data object Missing : Measure()
        data class Text(val t: BlockText) : Measure()
    }

    /** The value a block's change is measured on: a number, else its text (status), else nothing. */
    private fun measure(b: WidgetBlock): Measure? = when (b.type) {
        WidgetBlock.Kind.metric, WidgetBlock.Kind.progress, WidgetBlock.Kind.gauge -> b.value?.let { Measure.Number(it) } ?: Measure.Missing
        WidgetBlock.Kind.trend -> b.points?.lastOrNull { it.v != null }?.v?.let { Measure.Number(it) } ?: Measure.Missing
        WidgetBlock.Kind.status -> b.statusText?.let { Measure.Text(it) } ?: Measure.Missing
        WidgetBlock.Kind.tanks -> null
    }

    /**
     * How each block of `next` changed from the block at the same place in `prev`, when both have the
     * same type and label (the same thing measured): up or down for a number, `text` for anything else.
     */
    fun blockChanges(prev: List<WidgetBlock>?, next: List<WidgetBlock>): List<BlockChange?> = next.mapIndexed { i, b ->
        val a = prev?.getOrNull(i) ?: return@mapIndexed null
        if (a.type != b.type || a.label != b.label) return@mapIndexed null
        val x = measure(a) ?: return@mapIndexed null
        val y = measure(b) ?: return@mapIndexed null
        if (x == y) return@mapIndexed null
        if (x is Measure.Number && y is Measure.Number) (if (y.v > x.v) BlockChange.up else BlockChange.down) else BlockChange.text
    }

    private val MIDNIGHT = Regex("T00:00(:00(\\.0+)?)?(Z|[+-]00:?00)?$")

    /** Whether a point's time is finer than a day (then its readout shows the time too). */
    fun isTimed(t: String): Boolean = t.length > 10 && !MIDNIGHT.containsMatchIn(t)
}

/**
 * The view the reader last chose on each widget, on this device (the web keeps it in the browser's
 * `panel-widget-views`): a map from widget id to view id, kept as one JSON object.
 */
class WidgetViewChoice(private val read: () -> String?, private val write: (String) -> Unit) {
    private fun all(): JSONObject = Json.obj(read()) ?: JSONObject()

    /** The view chosen last on this widget, when it still has it; else its first. */
    fun load(widget: String, ids: List<String>): String? {
        val saved = all().str(widget)
        return if (saved != null && saved in ids) saved else ids.firstOrNull()
    }

    fun save(widget: String, view: String) = write(all().put(widget, view).toString())

    companion object {
        const val KEY = "panel-widget-views"
    }
}
