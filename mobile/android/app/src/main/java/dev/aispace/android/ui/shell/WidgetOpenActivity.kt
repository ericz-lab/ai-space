package dev.aispace.android.ui.shell

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import dev.aispace.android.AISpaceApplication
import dev.aispace.android.AppModel
import dev.aispace.android.MainActivity
import dev.aispace.android.core.Urls
import java.net.URI
import java.util.UUID

/**
 * The page of a row tapped in a widget on the home screen. It shows nothing: it hands the address to the app and opens
 * it. [MainActivity] takes no address, since any app can start it; this one only this app's own intents can.
 */
class WidgetOpenActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val space = intent.getStringExtra(AppModel.EXTRA_SPACE)?.let { runCatching { UUID.fromString(it) }.getOrNull() }
        val url = intent.data?.let { Urls.parse(it.toString()) }
        startActivity(Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        if (space != null && url != null) (application as AISpaceApplication).model.openFromWidget(space, url)
        finish()
    }

    companion object {
        fun intent(context: Context, space: UUID, url: URI): Intent =
            Intent(context, WidgetOpenActivity::class.java).setData(Uri.parse(url.toString())).putExtra(AppModel.EXTRA_SPACE, space.toString())
    }
}
