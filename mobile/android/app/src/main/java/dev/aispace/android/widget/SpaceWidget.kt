package dev.aispace.android.widget

import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.util.Log
import dev.aispace.android.AISpaceApplication
import dev.aispace.android.R
import dev.aispace.android.core.CatalogWidget
import dev.aispace.android.core.Connection
import dev.aispace.android.core.WidgetFace
import dev.aispace.android.live.PhoneWidgets
import java.util.UUID

/**
 * The app's widget on the phone's home screen: each one shows one `items` widget of a saved Space
 * (docs/app-spec.md#widgets). Everything here is done within the broadcast, from what is kept on the phone; what needs
 * the network is a job ([WidgetJob]). The system asks for an update every 30 minutes, after a restart of the phone
 * and after an update of the app; not at all while no widget stands on a home screen.
 */
class SpaceWidget : AppWidgetProvider() {
    override fun onUpdate(context: Context, manager: AppWidgetManager, ids: IntArray) {
        widgets(context).keep(placed(context).toList())
        draw(context, ids.toList())
        WidgetJob.read(context)
    }

    override fun onAppWidgetOptionsChanged(context: Context, manager: AppWidgetManager, id: Int, options: Bundle?) = draw(context, listOf(id))

    override fun onDeleted(context: Context, ids: IntArray) = widgets(context).remove(ids.toList())

    override fun onDisabled(context: Context) {
        widgets(context).keep(emptyList())
        WidgetJob.cancel(context)
    }

    override fun onReceive(context: Context, intent: Intent) {
        when (intent.action) {
            TAPPED -> tapped(context, intent)
            PINNED -> pinned(context, intent)
            Intent.ACTION_LOCALE_CHANGED -> drawAll(context)
            else -> super.onReceive(context, intent)
        }
    }

    private fun tapped(context: Context, intent: Intent) {
        val id = intent.getIntExtra(AppWidgetManager.EXTRA_APPWIDGET_ID, 0)
        val widget = intent.getStringExtra(WIDGET) ?: return
        val action = intent.getStringExtra(ACTION) ?: return
        val widgets = widgets(context)
        // A tap on what stood there before another widget was chosen.
        if (widgets.placements[id]?.widget != widget) return draw(context, listOf(id))
        if (isOffline(context)) return widgets.refuse(id, context.getString(R.string.home_widget_offline))
        if (widgets.tap(id, action)) WidgetJob.send(context) else draw(context, listOf(id))
    }

    /** The launcher placed what [pin] asked for, and says under which id. */
    private fun pinned(context: Context, intent: Intent) {
        val id = intent.getIntExtra(AppWidgetManager.EXTRA_APPWIDGET_ID, 0)
        val space = intent.getStringExtra(SPACE)?.let { runCatching { UUID.fromString(it) }.getOrNull() } ?: return
        val widget = intent.getStringExtra(WIDGET) ?: return
        if (id !in placed(context) || widgets(context).placements[id] != null) return
        widgets(context).place(id, space, widget)
        WidgetJob.read(context)
    }

    companion object {
        private const val TAPPED = "dev.aispace.android.widget.TAPPED"
        private const val PINNED = "dev.aispace.android.widget.PINNED"
        private const val SPACE = "space"
        private const val WIDGET = "widget"
        private const val ACTION = "action"

        private fun widgets(context: Context): PhoneWidgets = (context.applicationContext as AISpaceApplication).model.phoneWidgets

        private fun placed(context: Context): IntArray =
            AppWidgetManager.getInstance(context).getAppWidgetIds(ComponentName(context, SpaceWidget::class.java)) ?: IntArray(0)

        /** Whether [id] is one of this app's widgets: an activity is told an id by whoever starts it. */
        fun isOurs(context: Context, id: Int): Boolean = id in placed(context)

        /** What a tap on a control sends. The address tells one control from another; the extras carry it. */
        fun tapped(context: Context, id: Int, widget: String, action: String): Intent = Intent(TAPPED)
            .setClass(context, SpaceWidget::class.java)
            .setData(Uri.Builder().scheme("widget").authority(id.toString()).appendPath(widget).appendPath(action).build())
            .putExtra(AppWidgetManager.EXTRA_APPWIDGET_ID, id)
            .putExtra(WIDGET, widget)
            .putExtra(ACTION, action)

        fun drawAll(context: Context) = draw(context, widgets(context).placements.keys)

        fun draw(context: Context, space: UUID) = draw(context, widgets(context).placements.filterValues { it.space == space }.keys)

        fun draw(context: Context, ids: Collection<Int>) {
            if (ids.isEmpty()) return
            val app = context.applicationContext
            val manager = AppWidgetManager.getInstance(app) ?: return
            val widgets = widgets(app)
            val spaces = (app as AISpaceApplication).model.store
            for (id in ids) {
                try {
                    val space = widgets.placements[id]?.let { spaces.connection(it.space) }
                    manager.updateAppWidget(id, WidgetViews(app, id, space).views(widgets.face(id), manager.getAppWidgetOptions(id)))
                } catch (e: RuntimeException) {
                    // A launcher's odd size, or a system that is going down: the widget stays as it was.
                    Log.w("ai-space", "widget $id was not drawn: ${e.javaClass.simpleName}")
                }
            }
        }

        /**
         * Asks the launcher to put [widget] on the home screen; the system shows its own question. False where the
         * launcher cannot.
         */
        fun pin(context: Context, space: Connection, widget: CatalogWidget): Boolean {
            val manager = AppWidgetManager.getInstance(context) ?: return false
            if (!manager.isRequestPinAppWidgetSupported) return false
            // About what the launcher gives it: four cells by two.
            val sample = WidgetViews(context, 0, space).one(WidgetFace.Shown(widget, null, emptyMap(), null), 330, 200)
            val extras = Bundle().apply { putParcelable(AppWidgetManager.EXTRA_APPWIDGET_PREVIEW, sample) }
            val placed = Intent(PINNED).setClass(context, SpaceWidget::class.java)
                .setData(Uri.Builder().scheme("widget").authority("pin").appendPath(space.id.toString()).appendPath(widget.id).build())
                .putExtra(SPACE, space.id.toString()).putExtra(WIDGET, widget.id)
            // The one intent that others may add to: the system writes the new widget's id into it. What is set here stays.
            val flags = PendingIntent.FLAG_UPDATE_CURRENT or if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) PendingIntent.FLAG_MUTABLE else 0
            return try {
                manager.requestPinAppWidget(ComponentName(context, SpaceWidget::class.java), extras, PendingIntent.getBroadcast(context, 0, placed, flags))
            } catch (e: RuntimeException) {
                false
            }
        }

        /** No network at all. One the system keeps from this app for now still counts: a job gets it. */
        @Suppress("DEPRECATION")
        private fun isOffline(context: Context): Boolean {
            val manager = context.getSystemService(ConnectivityManager::class.java) ?: return false
            return manager.allNetworks.none { manager.getNetworkCapabilities(it)?.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET) == true }
        }
    }
}
