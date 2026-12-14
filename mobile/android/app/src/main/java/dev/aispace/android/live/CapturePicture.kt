package dev.aispace.android.live

import android.content.ContentResolver
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Matrix
import android.media.ExifInterface
import android.net.Uri
import androidx.compose.ui.graphics.asImageBitmap
import dev.aispace.android.core.ScreenshotRules
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import kotlin.math.max
import kotlin.math.roundToInt

/**
 * Bounded picture decoding shared by the screenshot flow and shared pictures (iOS Live/CapturePicture.swift):
 * a PNG or JPEG within the bus limit goes as it is; anything else, or a larger one, is re-encoded as JPEG
 * and scaled down until it fits.
 */
object CapturePicture {
    /** The picture at most [maxPixels] on its longer side, turned as its EXIF says; null when unreadable. */
    fun preview(data: ByteArray, maxPixels: Int = 1024): Bitmap? {
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeByteArray(data, 0, data.size, bounds)
        if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return null
        var sample = 1
        while (max(bounds.outWidth, bounds.outHeight) / (sample * 2) >= maxPixels) sample *= 2
        val decoded = BitmapFactory.decodeByteArray(data, 0, data.size, BitmapFactory.Options().apply { inSampleSize = sample }) ?: return null
        val longer = max(decoded.width, decoded.height)
        val scaled = if (longer > maxPixels) {
            val f = maxPixels.toFloat() / longer
            Bitmap.createScaledBitmap(decoded, max(1, (decoded.width * f).roundToInt()), max(1, (decoded.height * f).roundToInt()), true)
        } else decoded
        return upright(scaled, data)
    }

    private fun upright(bitmap: Bitmap, data: ByteArray): Bitmap {
        val orientation = try {
            ExifInterface(ByteArrayInputStream(data)).getAttributeInt(ExifInterface.TAG_ORIENTATION, ExifInterface.ORIENTATION_NORMAL)
        } catch (e: Exception) {
            ExifInterface.ORIENTATION_NORMAL
        }
        val m = Matrix()
        when (orientation) {
            ExifInterface.ORIENTATION_ROTATE_90 -> m.postRotate(90f)
            ExifInterface.ORIENTATION_ROTATE_180 -> m.postRotate(180f)
            ExifInterface.ORIENTATION_ROTATE_270 -> m.postRotate(270f)
            ExifInterface.ORIENTATION_FLIP_HORIZONTAL -> m.postScale(-1f, 1f)
            ExifInterface.ORIENTATION_FLIP_VERTICAL -> m.postScale(1f, -1f)
            else -> return bitmap
        }
        return Bitmap.createBitmap(bitmap, 0, 0, bitmap.width, bitmap.height, m, true)
    }

    /** The picture to send and its preview; null when it is too large to read or cannot be read. */
    fun prepare(data: ByteArray): CapturedPicture? {
        if (data.size > ScreenshotRules.MAX_INPUT_BYTES) return null
        val image = preview(data, maxPixels = 2048) ?: return null
        ScreenshotRules.sendable(data)?.let { return CapturedPicture(data, it, image.asImageBitmap()) }
        var scale = 1f
        repeat(8) {
            val drawn = if (scale == 1f) image else Bitmap.createScaledBitmap(
                image, max(1, (image.width * scale).roundToInt()), max(1, (image.height * scale).roundToInt()), true,
            )
            val out = ByteArrayOutputStream()
            if (drawn.compress(Bitmap.CompressFormat.JPEG, 85, out) && out.size() <= ScreenshotRules.MAX_BYTES) {
                return CapturedPicture(out.toByteArray(), ScreenshotRules.Kind.Jpeg, image.asImageBitmap())
            }
            scale *= 0.8f
        }
        return null
    }

    /** The bytes behind a content address, or null when it cannot be read or holds more than the input limit. */
    fun read(resolver: ContentResolver, uri: Uri): ByteArray? = try {
        resolver.openInputStream(uri)?.use { input ->
            val out = ByteArrayOutputStream()
            val buffer = ByteArray(64 * 1024)
            var total = 0
            while (true) {
                val n = input.read(buffer)
                if (n < 0) break
                total += n
                if (total > ScreenshotRules.MAX_INPUT_BYTES) return null
                out.write(buffer, 0, n)
            }
            out.toByteArray().takeIf { it.isNotEmpty() }
        }
    } catch (e: Exception) {
        null
    }
}
