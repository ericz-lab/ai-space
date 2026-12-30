package dev.aispace.android

import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.webkit.WebChromeClient
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import dev.aispace.android.ui.shell.RootView
import dev.aispace.android.web.SpaceProfile
import dev.aispace.android.web.WebHost

/**
 * The one activity. It draws [RootView] edge to edge, hands `aispace://` links and launcher shortcuts to
 * the model, and serves the web pages' file pickers and permission prompts ([WebHost]). System back is
 * handled where it applies: an app page goes back in the page and then closes, a cover closes, a sheet
 * closes, the pager returns to the first screen.
 */
class MainActivity : ComponentActivity(), WebHost.Host {
    private val model: AppModel get() = (application as AISpaceApplication).model

    private var filesDone: ((Array<Uri>?) -> Unit)? = null
    private var permissionsDone: ((Map<String, Boolean>) -> Unit)? = null

    private val files = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
        val done = filesDone
        filesDone = null
        done?.invoke(WebChromeClient.FileChooserParams.parseResult(result.resultCode, result.data))
    }

    private val permissions = registerForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) { result ->
        val done = permissionsDone
        permissionsDone = null
        done?.invoke(result)
    }

    override val activity: android.app.Activity get() = this

    override fun chooseFiles(intent: Intent, done: (Array<Uri>?) -> Unit) {
        // One picker at a time: an earlier one still waiting is answered "nothing chosen".
        filesDone?.invoke(null)
        filesDone = done
        try {
            files.launch(intent)
        } catch (e: RuntimeException) {
            filesDone = null
            done(null)
        }
    }

    override fun requestPermissions(permissions: Array<String>, done: (Map<String, Boolean>) -> Unit) {
        permissionsDone?.invoke(emptyMap())
        permissionsDone = done
        this.permissions.launch(permissions)
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            // The page's own background shows behind the navigation bar (0bbbb62), not a scrim.
            window.isNavigationBarContrastEnforced = false
        }
        WebHost.attach(this)
        model.languageIs(resources.configuration.locales[0])
        setContent { RootView(model) }
        // WebView loads once the first frame is drawn, not before it (SpaceProfile.warmUp).
        window.decorView.post { window.decorView.post { SpaceProfile.warmUp() } }
        if (savedInstanceState == null) receive(intent)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        receive(intent)
    }

    private fun receive(intent: Intent?) {
        if (BuildConfig.DEBUG) DebugLaunch.apply(model, intent)
        model.handle(intent)
    }

    /** Android 14 and later say a screenshot was taken while this activity is on screen (not what it shows). */
    private val screenCapture: Any? = if (Build.VERSION.SDK_INT >= 34) {
        android.app.Activity.ScreenCaptureCallback { model.screenshotTaken() }
    } else {
        null
    }

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        model.capture.windowFocus(hasFocus)
    }

    override fun onStart() {
        super.onStart()
        if (Build.VERSION.SDK_INT >= 34) {
            (screenCapture as? android.app.Activity.ScreenCaptureCallback)?.let { registerScreenCaptureCallback(mainExecutor, it) }
        }
    }

    override fun onResume() {
        super.onResume()
        model.setUsageActive(true)
        model.becameActive()
    }

    override fun onPause() {
        model.setUsageActive(false)
        model.leavesFront()
        super.onPause()
    }

    override fun onStop() {
        if (Build.VERSION.SDK_INT >= 34) {
            (screenCapture as? android.app.Activity.ScreenCaptureCallback)?.let { unregisterScreenCaptureCallback(it) }
        }
        // Not when the activity only restarts for a configuration change: the session goes on through a rotation.
        if (!isChangingConfigurations) model.wentToBackground()
        super.onStop()
    }

    override fun onDestroy() {
        WebHost.detach(this)
        filesDone?.invoke(null)
        filesDone = null
        permissionsDone?.invoke(emptyMap())
        permissionsDone = null
        super.onDestroy()
    }
}
