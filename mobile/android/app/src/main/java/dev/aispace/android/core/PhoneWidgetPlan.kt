package dev.aispace.android.core

import kotlin.math.floor
import kotlin.math.max
import kotlin.math.min

/** The three sizes of a widget on the home screen, by the room it really has. */
enum class PhoneWidgetSize {
    /** The first block alone. */
    small,
    /** The first block and a few rows. */
    medium,
    /** The first block and as many rows as fit. */
    large;

    companion object {
        fun of(width: Int, height: Int): PhoneWidgetSize = when {
            width < 230 || height < 120 -> small
            height < 270 -> medium
            else -> large
        }
    }
}

/**
 * What of a widget is drawn in a room of so many dp, so that nothing is cut off. A launcher gives a widget any size,
 * and a widget cannot measure itself.
 */
data class WidgetPlan(
    val size: PhoneWidgetSize,
    /** The first block beside the rows instead of over them: a wide, medium one. */
    val isBeside: Boolean = false,
    /** Drawn large; null when everything is a row. */
    val hero: WidgetBlock? = null,
    val hasCaption: Boolean = false,
    /** The height of the first block's drawing, in dp. */
    val chart: Int = 0,
    val rows: List<WidgetBlock> = emptyList(),
    val items: List<CatalogWidget.Item> = emptyList(),
    /** Lines each item may take. */
    val itemLines: Int = 1,
    /** How many more there are than fit. */
    val more: Int = 0,
    /** The room for the first block, and for the rows, in dp. */
    val heroWidth: Int = 0,
    val rowWidth: Int = 0,
) {
    companion object {
        const val PAD = 14
        const val COLUMN_GAP = 16
        /** The first block's part of the width when it stands beside the rows. */
        const val HERO_SHARE = 0.4
        /** A Space sends at most 20 items, and 12 blocks. */
        private const val MAX_ROWS = 20

        /** The system's text size, within what a widget of a fixed size can hold. */
        fun textScale(system: Float): Float = system.coerceIn(0.9f, 1.3f)

        fun header(hasAgeLine: Boolean, k: Float): Float = 20 * k + 6 + if (hasAgeLine) 15 * k else 0f

        /** Whether the age takes a line of its own: a narrow widget has no room for it beside the title. */
        fun hasAgeLine(size: PhoneWidgetSize, width: Int): Boolean = size == PhoneWidgetSize.small && width < 230

        fun hasControl(b: WidgetBlock): Boolean = b.action != null

        /** A row's height: its line, which is tall enough for a finger when it has a control, and its drawing under it. */
        fun row(b: WidgetBlock, k: Float): Float {
            // A narrow widget gives the name of a thing to do two lines.
            val line = if (hasControl(b)) max(31 * k, 36f) else if (b.type in DRAWN) 24 * k else 26 * k
            return line + when (b.type) {
                WidgetBlock.Kind.trend -> 26f
                WidgetBlock.Kind.progress -> 16f
                WidgetBlock.Kind.gauge -> 22f
                WidgetBlock.Kind.tanks -> 36 * k + 6
                else -> 0f
            }
        }

        private val DRAWN = setOf(WidgetBlock.Kind.trend, WidgetBlock.Kind.progress, WidgetBlock.Kind.gauge, WidgetBlock.Kind.tanks)

        /** The first block's text, its button and the least of its drawing, without its caption. */
        private fun hero(b: WidgetBlock, k: Float): Float = 18 * k + when (b.type) {
            WidgetBlock.Kind.status -> 26 * k
            WidgetBlock.Kind.tanks -> 34 * k
            else -> 36 * k
        } + if (hasButton(b)) 36 else 0

        private fun hasButton(b: WidgetBlock): Boolean = b.action?.kind == WidgetAction.Kind.button

        /** A button stands in the place of the drawing, but for the tanks, which are the block's value. */
        private fun chartRange(b: WidgetBlock): IntRange = when {
            b.type == WidgetBlock.Kind.tanks -> 34..84
            hasButton(b) -> 0..0
            b.type == WidgetBlock.Kind.trend -> 24..96
            b.type == WidgetBlock.Kind.progress -> 12..12
            b.type == WidgetBlock.Kind.gauge -> 20..20
            else -> 0..0
        }

        private fun caption(b: WidgetBlock): Boolean = b.caption != null || b.type == WidgetBlock.Kind.status && b.time != null || b.type == WidgetBlock.Kind.metric && b.delta != null

        /**
         * [hasNote]: a line at the foot says how an action went. It takes the place of the one that says how many more
         * there are, so that the row just tapped does not go. [scale]: of [textScale].
         */
        fun of(widget: CatalogWidget, width: Int, height: Int, scale: Float = 1f, hasAge: Boolean = false, hasNote: Boolean = false): WidgetPlan {
            val size = PhoneWidgetSize.of(width, height)
            val k = scale
            val inner = width - 2 * PAD
            val room = height - 2 * PAD - header(hasAge && hasAgeLine(size, width), k)
            val more = 18 * k
            val note = if (hasNote) more else 0f
            val blocks = WidgetFace.blocks(widget)
            if (blocks.isEmpty()) {
                val lines = if (size == PhoneWidgetSize.small) 2 else 1
                val all = widget.items.orEmpty()
                val fit = count(all.map { if (lines == 1) 26 * k else if (isLong(it.text, inner / (14 * k))) 40 * k else 24 * k }, room, more, hasNote)
                return WidgetPlan(size, items = all.take(fit), itemLines = lines, more = all.size - fit, rowWidth = inner)
            }
            val first = blocks.first()
            // A list of things to tick has no figure to draw large: its first is a row like the others.
            if (first.action?.kind == WidgetAction.Kind.check && widget.peer == null) {
                val fit = count(blocks.map { row(it, k) }, room, more, hasNote)
                return WidgetPlan(size, rows = blocks.take(fit), more = blocks.size - fit, rowWidth = inner)
            }
            val rest = blocks.drop(1)
            val range = chartRange(first)
            if (size == PhoneWidgetSize.small || rest.isEmpty()) {
                return alone(WidgetPlan(size, hero = first, heroWidth = inner, more = if (size == PhoneWidgetSize.small) 0 else rest.size), room - note, k)
            }
            if (size == PhoneWidgetSize.medium && width >= 270) {
                val heroWidth = floor((inner - COLUMN_GAP) * HERO_SHARE).toInt()
                val fit = count(rest.map { row(it, k) }, room, more, hasNote)
                return alone(
                    WidgetPlan(size, isBeside = true, hero = first, heroWidth = heroWidth, rows = rest.take(fit), more = rest.size - fit, rowWidth = inner - COLUMN_GAP - heroWidth),
                    room - note, k,
                )
            }
            var left = room - hero(first, k) - range.first - 8
            val hasCaption = caption(first) && left - 16 * k >= row(rest.first(), k)
            if (hasCaption) left -= 16 * k
            val fit = count(rest.map { row(it, k) }, left, more, hasNote)
            left -= rest.take(fit).sumOf { row(it, k).toDouble() }.toFloat() + if (hasNote || fit < rest.size) more else 0f
            return WidgetPlan(
                size, hero = first, hasCaption = hasCaption, chart = if (range.first == 0) 0 else min(range.last.toFloat(), range.first + max(0f, left)).toInt(),
                rows = rest.take(fit), more = rest.size - fit, heroWidth = inner, rowWidth = inner,
            )
        }

        /** The first block with the whole height to itself: its caption when there is room, the rest for its drawing. */
        private fun alone(plan: WidgetPlan, room: Float, k: Float): WidgetPlan {
            val b = plan.hero ?: return plan
            val range = chartRange(b)
            var left = room - hero(b, k)
            val hasCaption = caption(b) && left - range.first >= 16 * k
            if (hasCaption) left -= 16 * k
            val chart = if (range.first == 0 || left < range.first * 0.7f) 0 else min(range.last.toFloat(), left).toInt()
            return plan.copy(hasCaption = hasCaption, chart = chart)
        }

        /** Whether a text may need more than one line of [ems]. Guessed wide, since a cut row is worse than a free line. */
        private fun isLong(text: String, ems: Float): Boolean = text.sumOf { if (it.code >= 0x2E80) 1.0 else 0.6 } > ems

        /** How many of [heights] fit in [room], keeping the line that says how many do not, or the one at the foot. At least one: an empty widget says nothing. */
        private fun count(heights: List<Float>, room: Float, more: Float, hasNote: Boolean): Int {
            if (heights.isEmpty()) return 0
            if (!hasNote && heights.size <= MAX_ROWS && heights.sum() <= room) return heights.size
            var used = more
            var n = 0
            for (h in heights.take(MAX_ROWS)) {
                if (used + h > room) break
                used += h
                n++
            }
            return max(1, n)
        }
    }
}
