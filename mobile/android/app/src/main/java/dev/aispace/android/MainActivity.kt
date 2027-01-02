package dev.aispace.android

import android.Manifest
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.webkit.WebChromeClient
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.FileProvider
import dev.aispace.android.live.AppPaths
import dev.aispace.android.ui.shell.RootView
import dev.aispace.android.web.SpaceProfile
import dev.aispace.android.web.WebHost
import java.io.File
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.UUID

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

    private var photo: Pair<File, (Uri?) -> Unit>? = null
    private val camera = registerForActivityResult(ActivityResultContracts.TakePicture()) { taken -> photoDone(taken) }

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

    /** The picture is kept where downloads are: it is the page's from here on, and gone at the next launch. */
    override fun takePhoto(done: (Uri?) -> Unit) {
        photoDone(false)
        // An app that names the camera in its manifest opens the camera app only with the permission.
        requestPermissions(arrayOf(Manifest.permission.CAMERA)) { answers ->
            if (answers[Manifest.permission.CAMERA] != true) return@requestPermissions done(null)
            val name = "photo-${SimpleDateFormat("yyyyMMdd-HHmmss", Locale.ROOT).format(Date())}.jpg"
            val file = File(File(AppPaths.downloads, UUID.randomUUID().toString()).apply { mkdirs() }, name)
            photo = file to done
            try {
                camera.launch(FileProvider.getUriForFile(this, "$packageName.files", file))
            } catch (e: RuntimeException) {
                photoDone(false)
            }
        }
    }

    private fun photoDone(taken: Boolean) {
        val (file, done) = photo ?: return
        photo = null
        if (taken && file.length() > 0) return done(FileProvider.getUriForFile(this, "$packageName.files", file))
        file.parentFile?.deleteRecursively()
        done(null)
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
        model.hasActivity = true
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
        photoDone(false)
        permissionsDone?.invoke(emptyMap())
        permissionsDone = null
        super.onDestroy()
    }
}
