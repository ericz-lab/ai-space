package dev.aispace.android.widget

import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Paint
import android.graphics.Path
import android.graphics.PorterDuff
import android.graphics.PorterDuffXfermode
import android.graphics.RectF
import android.widget.RemoteViews
import dev.aispace.android.R
import dev.aispace.android.core.BlockTone
import dev.aispace.android.core.WidgetBlock
import kotlin.math.abs
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt

/** The colours a drawing is made of; each is a layer of its own (`res/layout/widget_chart.xml`). */
internal enum class Ink(val view: Int, val color: Int, val dot: Int) {
    track(R.id.widget_ink_track, R.color.widget_track, R.drawable.widget_dot_secondary),
    accent(R.id.widget_ink_accent, R.color.widget_accent, R.drawable.widget_dot_accent),
    positive(R.id.widget_ink_positive, R.color.widget_positive, R.drawable.widget_dot_positive),
    negative(R.id.widget_ink_negative, R.color.widget_negative, R.drawable.widget_dot_negative),
    warning(R.id.widget_ink_warning, R.color.widget_warning, R.drawable.widget_dot_warning),
    text(R.id.widget_ink_text, R.color.widget_text, R.drawable.widget_dot_secondary);

    companion object {
        /** A tone's; null for a neutral one or none. */
        fun of(tone: BlockTone?): Ink? = when (tone) {
            BlockTone.positive -> positive
            BlockTone.negative -> negative
            BlockTone.warning -> warning
            BlockTone.neutral, null -> null
        }
    }
}

/**
 * The drawings of blocks as pictures of one byte a pixel, without colour: the view colours them, so the phone may turn
 * dark without the app. The widgets of the panel are the model (src/web/widgets/WidgetBlocks.tsx).
 */
internal class WidgetCharts(private val density: Float) {
    private inner class Layers(width: Float, height: Float) {
        val w = max(1, (width * density).roundToInt())
        val h = max(1, (height * density).roundToInt())
        private val made = HashMap<Ink, Bitmap>()

        fun on(ink: Ink): Canvas = Canvas(made.getOrPut(ink) {
            Bitmap.createBitmap(w, h, Bitmap.Config.ALPHA_8).also { it.density = (density * 160).roundToInt() }
        })

        /** Takes a circle out of every layer there is. */
        fun cut(x: Float, y: Float, r: Float) = made.values.forEach { Canvas(it).drawCircle(x, y, r, clear) }

        fun putIn(views: RemoteViews) = made.forEach { (ink, picture) ->
            views.setImageViewBitmap(ink.view, picture)
            views.setViewVisibility(ink.view, android.view.View.VISIBLE)
        }
    }

    private val clear = Paint(Paint.ANTI_ALIAS_FLAG).apply { xfermode = PorterDuffXfermode(PorterDuff.Mode.CLEAR) }
    private fun dp(v: Float) = v * density
    private fun fill(alpha: Float = 1f) = Paint(Paint.ANTI_ALIAS_FLAG).apply { this.alpha = (alpha * 255).roundToInt() }
    private fun stroke(width: Float, alpha: Float = 1f) = fill(alpha).apply {
        style = Paint.Style.STROKE
        strokeWidth = dp(width)
        strokeCap = Paint.Cap.ROUND
        strokeJoin = Paint.Join.ROUND
    }

    /** Draws a trend, a progress or a gauge into [views]; false when there is nothing to draw. */
    fun chart(block: WidgetBlock, views: RemoteViews, width: Float, height: Float): Boolean {
        val l = when (block.type) {
            WidgetBlock.Kind.trend -> trend(block, width, height)
            WidgetBlock.Kind.progress -> progress(block, width, height)
            WidgetBlock.Kind.gauge -> gauge(block, width, height)
            else -> null
        } ?: return false
        l.putIn(views)
        return true
    }

    /** A line broken where a point is missing, or bars from zero; the latest at full strength. */
    private fun trend(block: WidgetBlock, width: Float, height: Float): Layers? {
        val points = block.points.orEmpty()
        val values = points.mapNotNull { it.v }
        if (values.isEmpty()) return null
        val l = Layers(width, height)
        val isBar = block.style == "bar"
        val isSigned = block.signed == true
        val fromZero = isSigned || isBar
        val lo = if (fromZero) min(0.0, values.min()) else values.min()
        val hi = if (fromZero) max(0.0, values.max()) else values.max()
        val span = if (hi - lo == 0.0) 1.0 else hi - lo
        val edge = dp(2f)
        val step = l.w.toFloat() / max(points.size, 2)
        fun y(v: Double): Float = l.h - edge - ((v - lo) / span).toFloat() * (l.h - 2 * edge)
        val latest = points.indexOfLast { it.v != null }
        if (isBar) {
            val zero = y(0.0)
            val corner = min(step * 0.12f, dp(3f))
            points.forEachIndexed { i, p ->
                val v = p.v ?: return@forEachIndexed
                val ink = if (!isSigned) Ink.accent else if (v >= 0) Ink.positive else Ink.negative
                val top = y(v)
                val from = min(top, zero)
                val bar = RectF(i * step + step * 0.15f, from, i * step + step * 0.85f, from + max(abs(top - zero), dp(1f)))
                l.on(ink).drawRoundRect(bar, corner, corner, fill(if (i == latest) 1f else 0.55f))
            }
            if (lo < 0) l.on(Ink.track).drawRect(0f, zero, l.w.toFloat(), zero + dp(1f), fill())
            return l
        }
        val line = Path()
        val area = Path()
        val run = ArrayList<Pair<Float, Float>>()
        fun close() {
            if (run.size > 1) {
                area.moveTo(run.first().first, l.h.toFloat())
                run.forEach { area.lineTo(it.first, it.second) }
                area.lineTo(run.last().first, l.h.toFloat())
                area.close()
            }
            run.clear()
        }
        // The first and the last point stand at the edges: the line takes the whole width.
        val reach = (l.w - dp(6f)) / max(points.size - 1, 1)
        points.forEachIndexed { i, p ->
            val v = p.v ?: return@forEachIndexed close()
            val at = dp(3f) + i * reach to y(v)
            if (run.isEmpty()) line.moveTo(at.first, at.second) else line.lineTo(at.first, at.second)
            run.add(at)
            // A point between two missing ones has no line to be seen by.
            val isAlone = points.getOrNull(i - 1)?.v == null && points.getOrNull(i + 1)?.v == null
            if (isAlone || i == latest) l.on(Ink.accent).drawCircle(at.first, at.second, dp(2.5f), fill())
        }
        close()
        val canvas = l.on(Ink.accent)
        canvas.drawPath(area, fill(0.13f))
        canvas.drawPath(line, stroke(2f))
        return l
    }

    private fun progress(block: WidgetBlock, width: Float, height: Float): Layers {
        val l = Layers(width, height)
        val bar = dp(6f)
        val top = (l.h - bar) / 2
        l.on(Ink.track).drawRoundRect(RectF(0f, top, l.w.toFloat(), top + bar), bar / 2, bar / 2, fill())
        val to = l.w * block.fraction.toFloat()
        if (to > 0) l.on(Ink.of(block.tone) ?: Ink.accent).drawRoundRect(RectF(0f, top, max(to, bar), top + bar), bar / 2, bar / 2, fill())
        return l
    }

    private fun gauge(block: WidgetBlock, width: Float, height: Float): Layers {
        val l = Layers(width, height)
        val bar = dp(6f)
        val top = (l.h - bar) / 2
        val capsule = Path().apply { addRoundRect(RectF(0f, top, l.w.toFloat(), top + bar), bar / 2, bar / 2, Path.Direction.CW) }
        var from = block.min ?: 0.0
        val zones = block.zones.orEmpty()
        if (zones.isEmpty()) l.on(Ink.track).drawPath(capsule, fill())
        for (z in zones) {
            val start = l.w * block.position(from).toFloat()
            val end = l.w * block.position(min(z.to, block.max ?: 100.0)).toFloat()
            from = z.to
            if (end <= start) continue
            l.on(Ink.of(z.tone) ?: Ink.track).apply {
                save()
                clipRect(start, 0f, end, l.h.toFloat())
                drawPath(capsule, fill())
                restore()
            }
        }
        val value = block.value ?: return l
        val r = dp(5.5f)
        val x = (l.w * block.position(value).toFloat()).coerceIn(r, l.w - r)
        l.cut(x, l.h / 2f, r + dp(2.5f))
        l.on(Ink.text).drawCircle(x, l.h / 2f, r, fill())
        return l
    }

    /** One cylinder filled to its share, in the panel's units: a box of 64 × 84. */
    fun tank(tank: WidgetBlock.Tank, views: RemoteViews, height: Float) {
        val l = Layers(height * 64 / 84, height)
        val s = l.h / 84f
        val left = 8f * s
        val right = 56f * s
        val rim = 12f * s
        val foot = 72f * s
        val ry = 6f * s
        fun side(inset: Float, y: Float) = Path().apply {
            moveTo(left + inset, y)
            lineTo(left + inset, foot)
            arcTo(RectF(left + inset, foot - ry, right - inset, foot + ry), 180f, -180f)
            lineTo(right - inset, y)
            arcTo(RectF(left + inset, y - ry, right - inset, y + ry), 0f, 180f)
            close()
        }
        val glass = l.on(Ink.text)
        glass.drawPath(side(0f, rim), fill(0.08f))
        if (tank.value != null && tank.level > 0.002) {
            val ink = Ink.of(tank.tone) ?: Ink.accent
            val y = foot - min(1.0, tank.level).toFloat() * (foot - rim)
            val inset = 1.5f * s
            l.on(ink).apply {
                drawPath(side(inset, y), fill(0.9f))
                drawOval(RectF(left + inset, y - ry + inset / 2, right - inset, y + ry - inset / 2), fill())
                // Past its limit: it spills over the rim.
                if (tank.level > 1) drawRoundRect(RectF(20f * s, rim, 27f * s, rim + 24f * s), 3f * s, 3f * s, fill())
            }
        }
        val line = stroke(1f, 0.35f)
        glass.drawPath(side(0f, rim), line)
        glass.drawOval(RectF(left, rim - ry, right, rim + ry), line)
        l.putIn(views)
    }
}
