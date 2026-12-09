package dev.aispace.android.live

import android.Manifest
import android.content.ContentUris
import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
import android.provider.MediaStore
import androidx.core.content.ContextCompat
import dev.aispace.android.core.ScreenshotRules
import dev.aispace.android.web.WebHost
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import kotlin.coroutines.resume

/**
 * The newest screenshot in the phone's library (iOS reads Photos): `READ_MEDIA_IMAGES` is asked for on
 * the first tap, not before. With Android 14's selected-photos access only, or none, the operator picks
 * the picture in the system photo picker instead. The system may write the file a moment after it told
 * the app, so the library is asked a few times.
 */
class MediaScreenshots(context: Context) : ScreenshotSource {
    private val context = context.applicationContext

    private fun granted(permission: String) = ContextCompat.checkSelfPermission(context, permission) == PackageManager.PERMISSION_GRANTED

    private val full = Manifest.permission.READ_MEDIA_IMAGES
    private val selected = if (Build.VERSION.SDK_INT >= 34) Manifest.permission.READ_MEDIA_VISUAL_USER_SELECTED else null

    /** Full access, limited access, or none, asking once when there is neither. */
    private suspend fun access(): ScreenshotSource.Read? {
        if (granted(full)) return null
        if (selected != null && granted(selected)) return ScreenshotSource.Read.Limited
        val host = WebHost.current ?: return ScreenshotSource.Read.Refused
        val asked = listOfNotNull(full, selected).toTypedArray()
        val answer = suspendCancellableCoroutine { cont -> host.requestPermissions(asked) { cont.resume(it) } }
        return when {
            answer[full] == true || granted(full) -> null
            selected != null && (answer[selected] == true || granted(selected)) -> ScreenshotSource.Read.Limited
            else -> ScreenshotSource.Read.Refused
        }
    }

    override suspend fun newest(noticedMillis: Long): ScreenshotSource.Read {
        access()?.let { return it }
        repeat(6) { attempt ->
            if (attempt > 0) delay(500)
            val found = withContext(Dispatchers.IO) { query(noticedMillis) }
            if (found != null) return ScreenshotSource.Read.Found(found)
        }
        return ScreenshotSource.Read.NotYet
    }

    private fun query(noticedMillis: Long): ByteArray? {
        val columns = arrayOf(MediaStore.Images.Media._ID, MediaStore.Images.Media.DATE_ADDED, MediaStore.Images.Media.RELATIVE_PATH)
        // Screenshots are kept in a Screenshots folder (Pictures/ or DCIM/, by maker).
        val where = "${MediaStore.Images.Media.RELATIVE_PATH} LIKE ?"
        val uri = MediaStore.Images.Media.EXTERNAL_CONTENT_URI
        val row = try {
            context.contentResolver.query(uri, columns, where, arrayOf("%Screenshots%"), "${MediaStore.Images.Media.DATE_ADDED} DESC")?.use { c ->
                if (!c.moveToFirst()) return null
                c.getLong(0) to c.getLong(1)
            }
        } catch (e: Exception) {
            null
        } ?: return null
        if (!ScreenshotRules.isFresh(row.second, noticedMillis)) return null
        return CapturePicture.read(context.contentResolver, ContentUris.withAppendedId(uri, row.first))
    }
}
