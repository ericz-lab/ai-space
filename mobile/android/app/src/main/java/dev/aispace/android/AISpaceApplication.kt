package dev.aispace.android

import android.app.Application
import android.content.res.Configuration
import dev.aispace.android.live.AppPaths
import dev.aispace.android.live.CatalogueLoader
import dev.aispace.android.live.HubText
import dev.aispace.android.widget.SpaceWidget

/** Holds the one [AppModel] of the process, so a recreated activity finds its Spaces, tabs and shells. */
class AISpaceApplication : Application() {
    lateinit var model: AppModel
        private set

    override fun onCreate() {
        super.onCreate()
        AppPaths.init(this)
        HubText.bind(this)
        CatalogueLoader.notASpaceText = getString(R.string.shell_not_ai_space_response)
        model = AppModel(this)
    }

    /** Another language, text size or look: the widgets on the home screen are drawn in it too. */
    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        SpaceWidget.drawAll(this)
    }
}
