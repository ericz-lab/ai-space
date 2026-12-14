package dev.aispace.android.core

import org.json.JSONObject
import java.time.Duration
import java.time.Instant
import kotlin.math.abs
import kotlin.math.ceil
import kotlin.math.floor
import kotlin.math.max
import kotlin.math.min

/*
 * The widget area's layout without any view (docs/panel.md#resize-a-widget), ported from the web
 * panel's src/web/widgets/widget-layout.ts with the same constants and rules (the iPhone's
 * WidgetLayout.swift is the same port), so every client places the same cards in the same boxes: a
 * flow of cards with a fixed gap, wrapped into rows. Each card has a frame `{ w, h }`: `w` a fraction
 * of the area's width, `h` a height. A card `w` wide is `w * (W + gap) - gap` in an area `W` wide, so
 * fractions that sum to 1 fill a row exactly with the gap between the cards at any width. Every card
 * of a row takes the row's height, the largest `h` in it, and rows are the gap apart.
 */

/** A card's frame: `w` a fraction of the area's width, `h` a height. */
data class WidgetFrame(val w: Double, val h: Double) {
    fun json(): JSONObject = JSONObject().put("w", w).put("h", h)

    companion object : JsonReader<WidgetFrame> {
        /** A stored frame as the Space sends it; anything but two positive finite numbers is no frame. */
        override fun from(o: JSONObject): WidgetFrame? {
            val w = o.dbl("w") ?: return null
            val h = o.dbl("h") ?: return null
            return if (w.isFinite() && h.isFinite() && w > 0 && h > 0) WidgetFrame(w, h) else null
        }
    }
}

/** Where a row that does not fill the area puts its free space (`widgetAlign` of the panel layout). */
enum class WidgetAlign { start, center }

/** A card's box in the area, and the row it is on. */
data class WidgetBox(val x: Double, val y: Double, val width: Double, val height: Double, val row: Int)

/** Every card's box, the rows as card indices, and the area's height. */
data class WidgetPlaced(val boxes: List<WidgetBox>, val rows: List<List<Int>>, val height: Double)

/** A card as the layout stores it: its id, its classic size, its frame when it has one. */
data class LayoutCard(val id: String, val size: String, val frame: WidgetFrame? = null)

/**
 * A write to the layout: frames by widget id (a null frame removes one), sizes alongside, the
 * alignment. `PUT /api/panel/layout` takes its [json].
 */
data class LayoutWrite(
    val frames: Map<String, WidgetFrame?>? = null,
    val sizes: Map<String, String>? = null,
    val widgetAlign: WidgetAlign? = null,
) {
    fun json(): JSONObject {
        val o = JSONObject()
        frames?.let { f -> o.put("frames", JSONObject().also { j -> f.forEach { (id, fr) -> j.put(id, fr?.json() ?: JSONObject.NULL) } }) }
        sizes?.let { o.put("sizes", JSONObject(it)) }
        widgetAlign?.let { o.put("widgetAlign", it.name) }
        return o
    }
}

/** What a drag of card `i`'s edge starts from: the frames and the placement at the press. */
data class ResizeStart(
    val frames: List<WidgetFrame>,
    val W: Double,
    val align: WidgetAlign,
    val i: Int,
    val edge: WidgetLayout.Edge,
    val box: WidgetBox,
    /** The left edge of the card's row. */
    val off: Double,
    val last: Boolean,
    /** The width the card's row takes. */
    val used: Double,
    val relEdges: List<Double>,
    val absEdges: List<Double>,
    val heights: List<Double>,
)

object WidgetLayout {
    const val GAP = 20.0
    const val MIN_W = 200.0
    const val MIN_H = 140.0
    const val MAX_H = 900.0
    /** The smallest fraction the server keeps (src/space/panel/layout.ts). */
    const val MIN_FRAC = 0.1
    /** Below this width the area is one column of cards sized by their content (the web's 700px breakpoint). */
    const val ONE_COLUMN_BELOW = 700.0
    /** The old grid's column and the height a card without a frame gets per row. */
    const val OLD_COLUMN = 320.0
    const val ROW_H = 300.0
    /** How close an edge has to come to a candidate to snap to it. */
    const val SNAP_PX = 8.0
    /** The equal divisions of the area an edge snaps to. */
    val DIVISIONS = listOf(1.0 / 4, 1.0 / 3, 1.0 / 2, 2.0 / 3, 3.0 / 4, 1.0)
    /** Row sums may exceed 1 by this much (stored fractions are rounded) and still fit. */
    private const val EPS = 1e-4
    /** The size class thresholds and the band around them that keeps a dragged card from flickering. */
    const val WIDE_AT = 560.0
    const val TALL_AT = 480.0
    const val HYSTERESIS = 16.0
    /** The reference area the nearest classic size is judged in. */
    private const val REFERENCE_W = 1100.0

    /** Which of a card's handles: the right edge, the bottom edge, or the corner (both). */
    enum class Edge { x, y, xy }

    /** The snap lines to draw while an edge is dragged, in the area's coordinates. */
    data class Guides(val x: List<Double>, val y: List<Double>)

    /** JavaScript's `Math.round`: halves go up. */
    fun jsRound(v: Double): Double = floor(v + 0.5)
    private fun clamp(v: Double, lo: Double, hi: Double) = min(hi, max(lo, v))

    fun pxOf(w: Double, W: Double): Double = w * (W + GAP) - GAP
    fun fracOf(px: Double, W: Double): Double = (px + GAP) / (W + GAP)

    /** The smallest fraction a card can be in an area `W` wide: 200, or the whole area when it is narrower. */
    fun minFrac(W: Double): Double = if (W <= MIN_W) 1.0 else min(1.0, max(MIN_FRAC, fracOf(MIN_W, W)))
    fun clampH(h: Double): Double = min(MAX_H, max(MIN_H, jsRound(if (h.isFinite()) h else ROW_H)))

    /** The number of 320+ columns the old grid had in an area `W` wide. */
    fun oldColumns(W: Double): Int = max(1, floor((W + GAP) / (OLD_COLUMN + GAP)).toInt())

    /** A classic size's columns and rows; anything else is 1x1. */
    fun spanOf(size: String?): Pair<Int, Int> {
        val m = Regex("^([12])x([12])$").find(size ?: "") ?: return 1 to 1
        return m.groupValues[1].toInt() to m.groupValues[2].toInt()
    }

    /** The frame of a card without one: its size's columns of the old grid at this width, and its rows' height. */
    fun defaultFrame(size: String?, W: Double): WidgetFrame {
        val n = oldColumns(W)
        val (cols, rows) = spanOf(size)
        return WidgetFrame(min(cols, n).toDouble() / n, if (rows == 1) ROW_H else 2 * ROW_H + GAP)
    }

    /** A frame as drawn in an area `W` wide: at least the minimum width, the height within its bounds. */
    fun effective(f: WidgetFrame, W: Double): WidgetFrame =
        WidgetFrame(clamp(if (f.w.isFinite()) f.w else 1.0, minFrac(W), 1.0), clampH(f.h))

    /** The frames of an area's cards as drawn: the stored frame, else the default from the size. */
    fun resolveFrames(cards: List<Pair<String?, WidgetFrame?>>, W: Double): List<WidgetFrame> =
        cards.map { (size, frame) -> effective(frame ?: defaultFrame(size, W), W) }

    /** Rows of card indices: a card goes on the current row while the row's fractions stay at most 1. */
    fun breakRows(ws: List<Double>): List<List<Int>> {
        val rows = ArrayList<List<Int>>()
        var cur = ArrayList<Int>()
        var used = 0.0
        ws.forEachIndexed { i, w ->
            if (cur.isNotEmpty() && used + w > 1 + EPS) {
                rows.add(cur)
                cur = ArrayList()
                used = 0.0
            }
            cur.add(i)
            used += w
        }
        if (cur.isNotEmpty()) rows.add(cur)
        return rows
    }

    /** The width a row's cards take, gaps between them included. */
    fun rowWidth(frames: List<WidgetFrame>, row: List<Int>, W: Double): Double =
        min(W, row.sumOf { frames[it].w } * (W + GAP) - GAP)

    /** Where every card goes; `frames` are as drawn ([effective]). */
    fun place(frames: List<WidgetFrame>, W: Double, align: WidgetAlign = WidgetAlign.start): WidgetPlaced {
        val rows = breakRows(frames.map { it.w })
        val boxes = arrayOfNulls<WidgetBox>(frames.size)
        var y = 0.0
        rows.forEachIndexed { r, row ->
            val height = row.maxOf { frames[it].h }
            var x = if (align == WidgetAlign.center) max(0.0, (W - rowWidth(frames, row, W)) / 2) else 0.0
            for (i in row) {
                val width = min(W, pxOf(frames[i].w, W))
                boxes[i] = WidgetBox(x, y, width, height, r)
                x += width + GAP
            }
            y += height + GAP
        }
        return WidgetPlaced(boxes.map { it!! }, rows, max(0.0, y - GAP))
    }

    private fun rowOf(frames: List<WidgetFrame>, i: Int): List<Int> = breakRows(frames.map { it.w }).first { i in it }

    /**
     * Card `i` set to `px` wide. The default moves the boundary with the next card of its row, which
     * takes or gives the difference (both stay above the minimum); the last card of a row grows into
     * the row's free space and no further. `reflow` (Shift) changes this card only and lets the cards
     * after it wrap.
     */
    fun setWidth(frames: List<WidgetFrame>, W: Double, i: Int, px: Double, reflow: Boolean = false): List<WidgetFrame> {
        val out = frames.toMutableList()
        val lo = minFrac(W)
        val want = fracOf(px, W)
        if (reflow) {
            out[i] = out[i].copy(w = clamp(want, lo, 1.0))
            return out
        }
        val row = rowOf(frames, i)
        val next = row.getOrNull(row.indexOf(i) + 1)
        if (next != null) {
            val pair = frames[i].w + frames[next].w
            val mine = clamp(want, lo, max(lo, pair - lo))
            out[i] = out[i].copy(w = mine)
            out[next] = out[next].copy(w = pair - mine)
            return out
        }
        val free = max(0.0, 1 - row.sumOf { frames[it].w })
        out[i] = out[i].copy(w = clamp(want, lo, max(lo, frames[i].w + free)))
        return out
    }

    /** Every card in card `i`'s row set to `h` tall. */
    fun setRowHeight(frames: List<WidgetFrame>, i: Int, h: Double): List<WidgetFrame> {
        val row = rowOf(frames, i)
        return frames.mapIndexed { j, f -> if (j in row) f.copy(h = clampH(h)) else f }
    }

    /** The nearest candidate within `within` of `value`, or null. */
    fun snapTo(value: Double, candidates: List<Double>, within: Double = SNAP_PX): Double? {
        var best: Double? = null
        for (c in candidates) if (abs(c - value) <= within && (best == null || abs(c - value) < abs(best - value))) best = c
        return best
    }

    /**
     * Where card `i`'s right edge may snap, measured from its row's left edge: the area's equal
     * divisions, and the edges of the cards in other rows (a right edge, and a left edge less the gap,
     * so the card after this one lines up with it). In a centred area the other rows' edges are taken
     * relative to this row's offset at the start of the drag.
     */
    fun edgeCandidates(placed: WidgetPlaced, W: Double, i: Int): List<Double> {
        val me = placed.boxes[i]
        val off = placed.boxes[placed.rows[me.row][0]].x
        val out = DIVISIONS.map { pxOf(it, W) }.toMutableList()
        placed.boxes.forEachIndexed { j, b ->
            if (b.row == me.row || j == i) return@forEachIndexed
            out.add(b.x + b.width - off)
            out.add(b.x - GAP - off)
        }
        return out.filter { it > 0 && it <= W + 0.5 }
    }

    /** The heights of the rows other than card `i`'s, which its row's height may snap to. */
    fun heightCandidates(placed: WidgetPlaced, i: Int): List<Double> {
        val me = placed.boxes[i].row
        return placed.rows.filterIndexed { r, _ -> r != me }.map { placed.boxes[it[0]].height }.distinct()
    }

    fun startResize(frames: List<WidgetFrame>, W: Double, align: WidgetAlign, i: Int, edge: Edge): ResizeStart {
        val placed = place(frames, W, align)
        val box = placed.boxes[i]
        val row = placed.rows[box.row]
        return ResizeStart(
            frames, W, align, i, edge, box,
            off = placed.boxes[row[0]].x,
            last = row.last() == i,
            used = rowWidth(frames, row, W),
            relEdges = edgeCandidates(placed, W, i),
            absEdges = placed.boxes.withIndex().flatMap { (j, b) -> if (b.row == box.row || j == i) emptyList() else listOf(b.x + b.width, b.x - GAP) },
            heights = heightCandidates(placed, i),
        )
    }

    /**
     * The frames and snap lines after the pointer moved `dx`, `dy` from the press. The width goes
     * through [setWidth] (the boundary with the next card, or the row's free space; `reflow` changes
     * this card only), the height sets the row's; both snap unless `free` is held.
     */
    fun resizeTo(s: ResizeStart, dx: Double, dy: Double, reflow: Boolean = false, free: Boolean = false): Pair<List<WidgetFrame>, Guides> {
        val b0 = s.box
        var f = s.frames
        var snappedX = false
        var snappedH: Double? = null
        if (s.edge != Edge.y) {
            var want: Double
            if ((s.last || reflow) && s.align == WidgetAlign.center) {
                // A centred row whose width changes keeps its middle: its right end moves half as far as
                // the card grows, so the card grows twice the pointer's travel and snaps on the area's lines.
                want = b0.width + 2 * dx
                if (!free) {
                    val used = s.used + 2 * dx
                    val options = s.absEdges.map { 2 * it - s.W } + DIVISIONS.map { pxOf(it, s.W) }
                    snapTo(used, options, 2 * SNAP_PX)?.let {
                        want = b0.width + (it - s.used)
                        snappedX = true
                    }
                }
            } else {
                want = b0.width + dx
                if (!free) {
                    val left = b0.x - s.off
                    snapTo(left + want, s.relEdges)?.let {
                        want = it - left
                        snappedX = true
                    }
                }
            }
            f = setWidth(f, s.W, s.i, want, reflow)
        }
        if (s.edge != Edge.x) {
            var h = b0.height + dy
            if (!free) {
                snapTo(h, s.heights)?.let {
                    h = it
                    snappedH = it
                }
            }
            f = setRowHeight(f, s.i, h)
        }
        val p = place(f, s.W, s.align)
        val b = p.boxes[s.i]
        val gx = ArrayList<Double>()
        val gy = ArrayList<Double>()
        if (snappedX) gx.add(b.x + b.width)
        snappedH?.let { sh ->
            gy.add(b.y + b.height)
            for (r in p.rows) {
                val rb = p.boxes[r[0]]
                if (rb.row != b.row && rb.height == sh) gy.add(rb.y + rb.height)
            }
        }
        return f to Guides(gx, gy)
    }

    /** A handle moved from the keyboard: card `i`'s width by `dx` (through [setWidth]), its row's height by `dy`. */
    fun nudge(frames: List<WidgetFrame>, W: Double, align: WidgetAlign, i: Int, dx: Double, dy: Double): List<WidgetFrame> {
        val b = place(frames, W, align).boxes[i]
        var f = frames
        if (dx != 0.0) f = setWidth(f, W, i, b.width + dx)
        if (dy != 0.0) f = setRowHeight(f, i, b.height + dy)
        return f
    }

    enum class Key { left, right, up, down }

    /** The arrow key's step on a handle of `edge`: 8, 1 when fine; zero for a key the handle does not take. */
    fun keyStep(edge: Edge, key: Key, fine: Boolean): Pair<Double, Double> {
        val step = if (fine) 1.0 else 8.0
        if (edge != Edge.y && (key == Key.left || key == Key.right)) return (if (key == Key.right) step else -step) to 0.0
        if (edge != Edge.x && (key == Key.up || key == Key.down)) return 0.0 to (if (key == Key.down) step else -step)
        return 0.0 to 0.0
    }

    /**
     * Align: in every row each boundary moves to the nearest twelfth of the area (every card kept above
     * the minimum), and rows whose heights are within 24 of each other take the tallest of them.
     */
    fun alignTwelfths(frames: List<WidgetFrame>, W: Double): List<WidgetFrame> {
        val out = frames.toMutableList()
        val lo = minFrac(W)
        val rows = breakRows(frames.map { it.w })
        for (row in rows) {
            var prev = 0.0
            var cum = 0.0
            row.forEachIndexed { k, i ->
                cum += frames[i].w
                val rest = row.size - 1 - k
                val lower = prev + lo
                val upper = max(lower, 1 - rest * lo)
                var c = jsRound(cum * 12) / 12
                if (c < lower - 1e-9) c = ceil(lower * 12 - 1e-9) / 12
                if (c > upper + 1e-9) c = floor(upper * 12 + 1e-9) / 12
                c = clamp(c, lower, upper)
                out[i] = out[i].copy(w = c - prev)
                prev = c
            }
        }
        val heights = rows.map { row -> row.maxOf { frames[it].h } }
        val order = heights.withIndex().sortedByDescending { it.value }
        var top = Double.POSITIVE_INFINITY
        for ((r, h) in order) {
            if (top - h > 24) top = h
            for (i in rows[r]) out[i] = out[i].copy(h = top)
        }
        return out
    }

    /** Split evenly: the cards of every row get equal widths that fill it, every row the median height. */
    fun splitEvenly(frames: List<WidgetFrame>): List<WidgetFrame> {
        if (frames.isEmpty()) return frames
        val out = frames.toMutableList()
        val rows = breakRows(frames.map { it.w })
        val heights = rows.map { row -> row.maxOf { frames[it].h } }.sorted()
        val mid = heights.size shr 1
        val median = if (heights.size % 2 == 1) heights[mid] else jsRound((heights[mid - 1] + heights[mid]) / 2)
        for (row in rows) for (i in row) out[i] = WidgetFrame(1.0 / row.size, median)
        return out
    }

    /** A frame as stored: rounded, within the server's bounds. */
    fun tidy(f: WidgetFrame): WidgetFrame = WidgetFrame(jsRound(clamp(f.w, MIN_FRAC, 1.0) * 1e6) / 1e6, clampH(f.h))

    fun sameFrame(a: WidgetFrame?, b: WidgetFrame?): Boolean =
        a != null && b != null && abs(a.w - b.w) < 1e-6 && abs(a.h - b.h) < 0.5

    /** The classic size closest to a frame, for clients that only know `sizes`: judged in a 1100 area. */
    fun nearestSize(f: WidgetFrame): String {
        val cols = if (pxOf(f.w, REFERENCE_W) >= WIDE_AT) 2 else 1
        val rows = if (f.h >= TALL_AT) 2 else 1
        return "${cols}x$rows"
    }

    /**
     * The size class a card's inner layout follows (`1x1`, `2x1`, `1x2`, `2x2`), from its drawn box:
     * wide at 560, tall at 480. Once wide or tall it stays so until 16 below, so a dragged edge near a
     * threshold does not flip the layout back and forth.
     */
    fun sizeClass(prev: String?, width: Double, height: Double): String {
        val (pc, pr) = if (prev != null) spanOf(prev) else 0 to 0
        val wide = if (pc == 2) width >= WIDE_AT - HYSTERESIS else width >= WIDE_AT
        val tall = if (pr == 2) height >= TALL_AT - HYSTERESIS else height >= TALL_AT
        return "${if (wide) 2 else 1}x${if (tall) 2 else 1}"
    }

    /**
     * The write that takes an area from `before` to `after` (frames as drawn), with the one that undoes
     * it. Only the cards whose frame changed are written; each also gets its nearest classic size.
     */
    fun framesWrite(cards: List<LayoutCard>, before: List<WidgetFrame>, after: List<WidgetFrame>): Pair<LayoutWrite, LayoutWrite>? {
        val wf = LinkedHashMap<String, WidgetFrame?>()
        val ws = LinkedHashMap<String, String>()
        val uf = LinkedHashMap<String, WidgetFrame?>()
        val us = LinkedHashMap<String, String>()
        cards.forEachIndexed { i, c ->
            if (i >= before.size || i >= after.size || sameFrame(before[i], after[i])) return@forEachIndexed
            val f = tidy(after[i])
            wf[c.id] = f
            ws[c.id] = nearestSize(f)
            uf[c.id] = c.frame
            us[c.id] = c.size
        }
        if (wf.isEmpty()) return null
        return LayoutWrite(wf, ws) to LayoutWrite(uf, us)
    }

    /**
     * A layout write applied to a list of cards (frames and sizes), as the server stores it: a size
     * written without a frame for the same widget drops its frame (a client that only knows sizes).
     */
    fun applyWrite(cards: List<LayoutCard>, write: LayoutWrite): List<LayoutCard> = cards.map { c ->
        val framed = write.frames?.containsKey(c.id) == true
        val size = write.sizes?.get(c.id)
        if (!framed && size == null) c else LayoutCard(c.id, size ?: c.size, if (framed) write.frames!![c.id] else null)
    }

    /**
     * How many compact rows a card of a fixed height shows per page: the most rows such that every
     * page (its rows laid out in `cols` columns, a grid row as tall as its tallest cell, `gap` apart)
     * fits in the `avail` under the hero; all of them when they fit at once, else with the pager's
     * `pagerH` kept free. Never fewer than one row per column.
     */
    fun rowsThatFit(avail: Double, heights: List<Double>, gap: Double, cols: Int, pagerH: Double): Int {
        val total = heights.size
        val c = max(1, cols)
        if (total == 0) return 1
        fun pageHeight(rows: List<Double>): Double {
            var h = 0.0
            var k = 0
            while (k < rows.size) {
                h += rows.subList(k, min(k + c, rows.size)).max() + (if (k > 0) gap else 0.0)
                k += c
            }
            return h
        }
        fun fits(n: Int, room: Double): Boolean {
            var k = 0
            while (k < total) {
                if (pageHeight(heights.subList(k, min(k + n, total))) > room + 0.5) return false
                k += n
            }
            return true
        }
        if (fits(total, avail)) return total
        for (n in total - 1 downTo c + 1) if (fits(n, avail - pagerH)) return n
        return c
    }

    // Before the stepless layout.

    /** Compact rows beside the hero, per card size (ROWS in WidgetBlocks.tsx), for a card sized by its content. */
    fun rows(size: String?): Int = when (size) {
        "2x1" -> 4
        "1x2" -> 6
        "2x2" -> 10
        else -> 2
    }

    /** Whether the payload is older than the app said it stays true. */
    fun isOutdated(asOf: String?, staleAfterMs: Double?, now: Instant = Instant.now()): Boolean {
        if (asOf == null || staleAfterMs == null || staleAfterMs <= 0) return false
        val date = ISO8601.parse(asOf) ?: return false
        return Duration.between(date, now).toMillis().toDouble() > staleAfterMs
    }
}
