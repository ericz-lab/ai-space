package dev.aispace.android.widget

import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.content.Context
import android.content.Intent
import android.graphics.Paint
import android.graphics.Typeface
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.text.TextPaint
import android.text.TextUtils
import android.text.format.DateFormat
import android.util.SizeF
import android.util.TypedValue
import android.view.View
import android.widget.RemoteViews
import dev.aispace.android.AppModel
import dev.aispace.android.MainActivity
import dev.aispace.android.R
import dev.aispace.android.core.BlockFormat
import dev.aispace.android.core.BlockTone
import dev.aispace.android.core.CatalogWidget
import dev.aispace.android.core.Connection
import dev.aispace.android.core.Lang
import dev.aispace.android.core.PhoneWidgetSize
import dev.aispace.android.core.SpaceWidgets
import dev.aispace.android.core.Times
import dev.aispace.android.core.WidgetAction
import dev.aispace.android.core.WidgetBlock
import dev.aispace.android.core.WidgetClock
import dev.aispace.android.core.WidgetFace
import dev.aispace.android.core.WidgetLinks
import dev.aispace.android.core.WidgetPlan
import dev.aispace.android.ui.shell.WidgetOpenActivity
import dev.aispace.android.ui.shell.WidgetSetupActivity
import java.time.Instant
import kotlin.math.abs
import kotlin.math.roundToInt

/**
 * One widget of the home screen as the launcher draws it, for each size the launcher may give it. Texts are made here,
 * in the app's language and a bounded text size, and measured, so that a figure shrinks before it is cut.
 *
 * Every intent names its class, carries nothing of the content but an address the row had, and cannot be changed.
 */
internal class WidgetViews(private val context: Context, private val id: Int, private val space: Connection?) {
    private val metrics = context.resources.displayMetrics
    private val lang = Lang.of(context.resources.configuration.locales[0])
    private val scale = WidgetPlan.textScale(context.resources.configuration.fontScale)
    private val now = Instant.now()

    fun views(face: WidgetFace, options: Bundle?): RemoteViews {
        val sizes = sizes(options)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            return RemoteViews(sizes.associateWith { one(face, it.width.toInt(), it.height.toInt()) })
        }
        val (portrait, landscape) = sizes.first() to sizes.last()
        return RemoteViews(one(face, landscape.width.toInt(), landscape.height.toInt()), one(face, portrait.width.toInt(), portrait.height.toInt()))
    }

    /** The launcher's own sizes; before Android 12, and from launchers that give none, its range: tall and narrow, low and wide. */
    private fun sizes(options: Bundle?): List<SizeF> {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            @Suppress("DEPRECATION")
            val given = options?.getParcelableArrayList<SizeF>(AppWidgetManager.OPTION_APPWIDGET_SIZES).orEmpty().filter { it.width > 0 && it.height > 0 }.distinct()
            if (given.isNotEmpty()) return given.take(4)
        }
        fun dp(key: String, otherwise: Int) = (options?.getInt(key) ?: 0).let { if (it > 0) it else otherwise }.toFloat()
        val minWidth = dp(AppWidgetManager.OPTION_APPWIDGET_MIN_WIDTH, 300)
        val minHeight = dp(AppWidgetManager.OPTION_APPWIDGET_MIN_HEIGHT, 130)
        val portrait = SizeF(minWidth, dp(AppWidgetManager.OPTION_APPWIDGET_MAX_HEIGHT, minHeight.toInt()))
        val landscape = SizeF(dp(AppWidgetManager.OPTION_APPWIDGET_MAX_WIDTH, minWidth.toInt()), minHeight)
        return listOf(portrait, landscape).distinct()
    }

    /** As it stands at [width] × [height] dp. */
    fun one(face: WidgetFace, width: Int, height: Int): RemoteViews = when (face) {
        is WidgetFace.Shown -> shown(face, width, height)
        is WidgetFace.Choose -> notice(R.string.home_widget_choose, setup())
        is WidgetFace.Loading -> notice(R.string.home_widget_loading, app())
        is WidgetFace.SignIn -> notice(R.string.home_widget_sign_in, app())
        is WidgetFace.Unpaired -> notice(R.string.home_widget_unpaired, app())
        is WidgetFace.SpaceRemoved -> notice(R.string.home_widget_space_removed, app())
        is WidgetFace.Gone -> notice(R.string.home_widget_gone, app())
        is WidgetFace.Away -> notice(R.string.home_widget_away, app())
        is WidgetFace.Failed -> notice(R.string.home_widget_away, app(), face.error.ifBlank { null })
    }

    private fun notice(sentence: Int, tap: PendingIntent, text: String? = null, title: String? = null): RemoteViews =
        RemoteViews(context.packageName, R.layout.widget_notice).apply {
            text(R.id.widget_title, title ?: context.getString(R.string.app_name), 13f)
            text(R.id.widget_sentence, text ?: context.getString(sentence), 15f)
            setOnClickPendingIntent(android.R.id.background, tap)
        }

    private fun shown(face: WidgetFace.Shown, width: Int, height: Int): RemoteViews {
        val w = face.widget
        val plan = WidgetPlan.of(w, width, height, scale, hasAge = face.age != null, hasNote = face.note != null)
        val tap = link(WidgetLinks.tap(w))
        if (plan.hero == null && plan.rows.isEmpty() && plan.items.isEmpty()) return notice(R.string.home_widget_empty, tap, title = w.displayTitle(lang))
        // A small widget is one target, but for what is ticked in it.
        val hasRowLinks = plan.size != PhoneWidgetSize.small
        return RemoteViews(context.packageName, if (plan.isBeside) R.layout.widget_beside else R.layout.widget_stack).apply {
            // The launcher puts this on the views it drew last time: what was added or shown then has to go.
            for (group in listOf(R.id.widget_hero, R.id.widget_rows)) removeAllViews(group)
            for (line in listOf(R.id.widget_age, R.id.widget_age_line, R.id.widget_more, R.id.widget_note)) setViewVisibility(line, View.GONE)
            setOnClickPendingIntent(android.R.id.background, tap)
            text(R.id.widget_title, w.displayTitle(lang), 13f)
            face.age?.let { age ->
                val word = age.at?.let { context.getString(R.string.home_widget_from, clock(it)) } ?: context.getString(R.string.home_widget_old)
                text(if (WidgetPlan.hasAgeLine(plan.size, width)) R.id.widget_age_line else R.id.widget_age, word, 12f)
            }
            plan.hero?.let { addView(R.id.widget_hero, hero(w, it, plan, face)) }
            for (b in plan.rows) addView(R.id.widget_rows, row(w, b, plan, face, hasRowLinks))
            for (i in plan.items) addView(R.id.widget_rows, item(i, plan, hasRowLinks))
            if (plan.more > 0 && face.note == null) text(R.id.widget_more, context.getString(R.string.home_widget_more, plan.more), 12f)
            face.note?.let {
                text(R.id.widget_note, it.text, 12f)
                ink(R.id.widget_note, if (it.failed) R.color.widget_negative else R.color.widget_secondary)
            }
        }
    }

    /** The first block, large: its name, its value as large as it fits, its drawing and its caption. */
    private fun hero(w: CatalogWidget, b: WidgetBlock, plan: WidgetPlan, face: WidgetFace.Shown): RemoteViews =
        RemoteViews(context.packageName, R.layout.widget_hero).apply {
            text(R.id.widget_label, b.label.text(lang), 13f)
            val value = b.shown(lang)
            val button = b.action?.takeIf { it.kind == WidgetAction.Kind.button && w.peer == null }
            val delta = b.delta?.takeIf { b.type == WidgetBlock.Kind.metric }?.let { delta(it) }
            var isBeside = false
            if (b.type == WidgetBlock.Kind.tanks) {
                setViewVisibility(R.id.widget_value, View.GONE)
                if (plan.chart > 0) tanks(b, R.layout.widget_tank, plan.chart.toFloat(), plan.heroWidth.toFloat())
            } else {
                val dot = b.type == WidgetBlock.Kind.status
                if (dot) dot(Ink.of(b.effectiveTone))
                val wide = plan.heroWidth - if (dot) 16f else 0f
                val (most, least) = if (dot) 20f to 15f else (if (plan.size == PhoneWidgetSize.small) 30f else 26f) to 17f
                // The change stands beside the figure where that leaves it its size, else in the line under it.
                if (delta != null && measure(value ?: none(), if (plan.hasCaption) most else 20f) + measure(delta, 13f) + 12 <= wide) {
                    isBeside = true
                    text(R.id.widget_delta, delta, 13f)
                    ink(R.id.widget_delta, Ink.of(b.delta?.tone)?.color ?: R.color.widget_secondary)
                }
                fitted(R.id.widget_value, value ?: none(), if (isBeside) wide - measure(delta!!, 13f) - 12 else wide, most, least)
                ink(R.id.widget_value, if (value == null) R.color.widget_secondary else if (b.type == WidgetBlock.Kind.gauge) Ink.of(b.effectiveTone)?.color ?: R.color.widget_text else R.color.widget_text)
                if (plan.chart > 0 && button == null) chart(b, plan.heroWidth.toFloat(), plan.chart.toFloat())
            }
            if (plan.hasCaption) {
                if (delta != null && !isBeside) {
                    text(R.id.widget_caption, listOfNotNull(delta, b.delta?.label?.text(lang)).joinToString(" "), 12f)
                    ink(R.id.widget_caption, Ink.of(b.delta?.tone)?.color ?: R.color.widget_secondary)
                } else {
                    caption(b)?.let { text(R.id.widget_caption, it, 12f) }
                }
            }
            button?.let { button(w, it, face) }
        }

    private fun caption(b: WidgetBlock): String? = b.caption?.text(lang)?.takeIf { it.isNotEmpty() } ?: b.time?.let { Times.parse(it) }?.let { clock(it) }

    private fun row(w: CatalogWidget, b: WidgetBlock, plan: WidgetPlan, face: WidgetFace.Shown, hasLink: Boolean): RemoteViews =
        RemoteViews(context.packageName, R.layout.widget_row).apply {
            setViewPadding(R.id.widget_line, 0, if (WidgetPlan.hasControl(b)) 0 else px(3f), 0, if (WidgetPlan.hasControl(b)) 0 else px(3f))
            val label = b.label.text(lang)
            val action = b.action?.takeIf { w.peer == null }
            val check = action?.takeIf { it.kind == WidgetAction.Kind.check }
            val isDone = check != null && (face.pending[check.id] ?: check.done)
            if (check != null) {
                setViewVisibility(R.id.widget_check, View.VISIBLE)
                setImageViewResource(R.id.widget_check, if (isDone) R.drawable.widget_check_on else R.drawable.widget_check_off)
                setContentDescription(R.id.widget_check, context.getString(if (isDone) R.string.home_widget_ticked else R.string.home_widget_not_ticked, label))
                setOnClickPendingIntent(R.id.widget_check, act(w, check))
            } else if (b.type == WidgetBlock.Kind.status) {
                dot(Ink.of(b.effectiveTone))
            }
            // In a narrow widget a thing to do has both lines of its row, and no value beside it.
            val isNarrow = check != null && plan.rowWidth < 200
            text(R.id.widget_label, label, if (isNarrow) 13f else 15f)
            if (isNarrow) setInt(R.id.widget_label, "setMaxLines", 2)
            if (isDone) {
                setInt(R.id.widget_label, "setPaintFlags", Paint.STRIKE_THRU_TEXT_FLAG or Paint.ANTI_ALIAS_FLAG)
                ink(R.id.widget_label, R.color.widget_secondary)
            }
            if (b.type != WidgetBlock.Kind.tanks && !isNarrow) {
                val value = b.shown(lang) ?: none()
                // The name has the first claim on the room; a long value gives way.
                if (value.isNotEmpty()) text(R.id.widget_value, cut(value, 15f, plan.rowWidth * 0.5f), 15f)
                val toned = (b.type == WidgetBlock.Kind.gauge || b.type == WidgetBlock.Kind.metric) && b.shown(lang) != null
                ink(R.id.widget_value, if (b.shown(lang) == null || isDone || check != null) R.color.widget_secondary else Ink.of(b.effectiveTone.takeIf { toned })?.color ?: R.color.widget_text)
            }
            b.delta?.takeIf { b.type == WidgetBlock.Kind.metric && plan.rowWidth >= 200 }?.let {
                text(R.id.widget_delta, delta(it), 12f)
                ink(R.id.widget_delta, Ink.of(it.tone)?.color ?: R.color.widget_secondary)
            }
            action?.takeIf { it.kind == WidgetAction.Kind.button }?.let { button(w, it, face) }
            when (b.type) {
                WidgetBlock.Kind.trend -> chart(b, plan.rowWidth.toFloat(), 20f)
                WidgetBlock.Kind.progress -> chart(b, plan.rowWidth.toFloat(), 10f)
                WidgetBlock.Kind.gauge -> chart(b, plan.rowWidth.toFloat(), 16f)
                WidgetBlock.Kind.tanks -> tanks(b, R.layout.widget_tank_row, 34f * scale, plan.rowWidth.toFloat())
                else -> {}
            }
            if (hasLink) page(b.url)?.let { setOnClickPendingIntent(R.id.widget_row, it) }
        }

    private fun item(i: CatalogWidget.Item, plan: WidgetPlan, hasLink: Boolean): RemoteViews =
        RemoteViews(context.packageName, R.layout.widget_item).apply {
            setInt(R.id.widget_label, "setMaxLines", plan.itemLines)
            text(R.id.widget_label, i.text, if (plan.itemLines > 1) 14f else 15f)
            if (plan.itemLines == 1) i.time?.let { Times.parse(it) }?.let { text(R.id.widget_value, clock(it), 12f) }
            if (hasLink) page(i.url)?.let { setOnClickPendingIntent(R.id.widget_row, it) }
        }

    private fun RemoteViews.button(w: CatalogWidget, a: WidgetAction, face: WidgetFace.Shown) {
        text(R.id.widget_button, if (a.id in face.pending) "…" else a.label.text(lang), 13f)
        setContentDescription(R.id.widget_button, a.label.text(lang))
        // One that asks first is asked in the app.
        setOnClickPendingIntent(R.id.widget_button, if (SpaceWidgets.sendsFromHome(w, a)) act(w, a) else link(WidgetLinks.tap(w)))
    }

    private fun RemoteViews.dot(ink: Ink?) {
        setViewVisibility(R.id.widget_dot, View.VISIBLE)
        setImageViewResource(R.id.widget_dot, ink?.dot ?: R.drawable.widget_dot_secondary)
    }

    private fun RemoteViews.chart(b: WidgetBlock, width: Float, height: Float) {
        val layers = RemoteViews(context.packageName, R.layout.widget_chart)
        if (!WidgetCharts(metrics.density).chart(b, layers, width, height)) return
        setViewVisibility(R.id.widget_chart, View.VISIBLE)
        addView(R.id.widget_chart, layers)
    }

    private fun RemoteViews.tanks(b: WidgetBlock, layout: Int, height: Float, width: Float) {
        val all = b.tanks.orEmpty().take(3)
        if (all.isEmpty()) return
        // Never wider than its part of the row.
        val each = width / all.size - 8
        val tall = if (layout == R.layout.widget_tank) minOf(height, each * 84 / 64) else height
        setViewVisibility(R.id.widget_chart, View.VISIBLE)
        for (t in all) {
            addView(R.id.widget_chart, RemoteViews(context.packageName, layout).apply {
                WidgetCharts(metrics.density).tank(t, this, tall)
                text(R.id.widget_label, t.label.text(lang), 12f)
                text(R.id.widget_value, t.shown(lang) ?: none(), if (layout == R.layout.widget_tank) 14f else 13f)
                ink(R.id.widget_value, if (t.value == null) R.color.widget_secondary else R.color.widget_text)
            })
        }
    }

    // Texts

    private fun none() = context.getString(R.string.home_widget_no_data)

    private fun clock(at: Instant) = WidgetClock.string(at, now, lang = lang, is24Hour = DateFormat.is24HourFormat(context))

    private fun delta(d: WidgetBlock.Delta): String =
        (if (d.value > 0) "▲ " else if (d.value < 0) "▼ " else "") + BlockFormat.string(abs(d.value), d.number, lang)

    private fun RemoteViews.text(view: Int, text: String, size: Float) {
        setTextViewText(view, text)
        setTextViewTextSize(view, TypedValue.COMPLEX_UNIT_DIP, size * scale)
        setViewVisibility(view, View.VISIBLE)
    }

    /**
     * A colour by name, which the launcher reads in light or dark; before Android 12 as it is now, so the plain one is
     * left to the layout, where it follows by itself.
     */
    private fun RemoteViews.ink(view: Int, color: Int) {
        if (color == R.color.widget_text) return
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) setColor(view, "setTextColor", color) else setTextColor(view, context.getColor(color))
    }

    private fun paint(size: Float, isBold: Boolean) = TextPaint(Paint.ANTI_ALIAS_FLAG).apply {
        textSize = size * scale * metrics.density
        typeface = if (isBold) Typeface.DEFAULT_BOLD else Typeface.create("sans-serif-medium", Typeface.NORMAL)
    }

    private fun measure(text: String, size: Float) = paint(size, false).measureText(text) / metrics.density

    /** A figure as large as its room allows, between [most] and [least]. */
    private fun RemoteViews.fitted(view: Int, text: String, room: Float, most: Float, least: Float) {
        var size = most
        while (size > least && paint(size, true).measureText(text) / metrics.density > room) size -= 1
        text(view, cut(text, size, room, isBold = true), size)
    }

    private fun cut(text: String, size: Float, room: Float, isBold: Boolean = false): String =
        TextUtils.ellipsize(text, paint(size, isBold), room * metrics.density, TextUtils.TruncateAt.END).toString()

    private fun px(dp: Float) = (dp * metrics.density).roundToInt()

    // Taps

    /** The widget's own id keeps its intents apart from another's; their addresses keep them apart from each other. */
    private fun activity(intent: Intent): PendingIntent =
        PendingIntent.getActivity(context, id, intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK), PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)

    /** One of the app's own links, with the Space it is for, as a launcher shortcut carries it. */
    private fun link(link: String): PendingIntent = activity(
        Intent(Intent.ACTION_VIEW, Uri.parse(link)).setClass(context, MainActivity::class.java).apply { space?.let { putExtra(AppModel.EXTRA_SPACE, it.id.toString()) } },
    )

    /** The app, on the widget's Space when it still has it. */
    private fun app(): PendingIntent = if (space != null) link("aispace://show") else activity(Intent(context, MainActivity::class.java))

    private fun setup(): PendingIntent = activity(Intent(context, WidgetSetupActivity::class.java).putExtra(AppWidgetManager.EXTRA_APPWIDGET_ID, id))

    /** A row's own page. It goes through an activity no other app can start, since it names an address. */
    private fun page(url: String?): PendingIntent? {
        val at = space ?: return null
        val to = WidgetLinks.row(url, at.url) ?: return null
        return activity(WidgetOpenActivity.intent(context, at.id, to))
    }

    private fun act(w: CatalogWidget, a: WidgetAction): PendingIntent = PendingIntent.getBroadcast(
        context, 0, SpaceWidget.tapped(context, id, w.id, a.id), PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
    )
}
