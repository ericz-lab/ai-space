package dev.aispace.android.web

import android.Manifest
import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.provider.Settings
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import dev.aispace.android.core.MicAccess

/** The system's microphone switch for this app, and the way to it ([MicAccess]). */
internal object MicSwitch {
    private const val OFF = "micRefusedForGood"
    private fun prefs(context: Context) = context.getSharedPreferences("app", Context.MODE_PRIVATE)

    fun mayExplain(activity: Activity): Boolean = ActivityCompat.shouldShowRequestPermissionRationale(activity, Manifest.permission.RECORD_AUDIO)

    /** Keeps what the answer to a request says of the next one: Android itself does not tell. */
    fun answered(activity: Activity, granted: Boolean, mayExplainBefore: Boolean, took: Long) {
        prefs(activity).edit().putBoolean(OFF, MicAccess.isRefusedForGood(granted, mayExplainBefore, mayExplain(activity), took)).apply()
    }

    fun script(context: Context): String = MicAccess.script(
        granted = ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED,
        refusedForGood = prefs(context).getBoolean(OFF, false),
    )
}

/** This app's page in the system's settings: its permissions, its language, its notifications. */
fun openAppSettings(context: Context) {
    val intent = Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.fromParts("package", context.packageName, null))
        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
    try { context.startActivity(intent) } catch (_: ActivityNotFoundException) { }
}
