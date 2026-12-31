package dev.aispace.android.live

import android.graphics.BitmapFactory
import android.media.MediaCodec
import android.media.MediaCodecInfo
import android.media.MediaFormat
import android.os.Build
import android.os.Handler
import android.os.HandlerThread
import android.os.Looper
import android.os.SystemClock
import android.util.Log
import android.view.Surface
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import dev.aispace.android.core.AnnexB
import dev.aispace.android.core.DeskFrame
import dev.aispace.android.core.DeskRules
import java.util.ArrayDeque
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicInteger

/**
 * The session's frames on the phone's screen (docs/desktop.md#the-viewer, desktop-player.ts):
 *
 * - Video: H.264 Annex B into MediaCodec (`video/avc`), drawn straight to the stage's [Surface]. The
 *   decoder is set up at a keyframe from its SPS and PPS (`csd-0`, `csd-1`, the size read from the
 *   SPS), with the low-latency flag where Android has one, and set up again when the SPS changes or
 *   the host switched its source. A frame is acknowledged when its picture comes out (or once the
 *   decoder has held it [HOLD_MS], so a decoder that keeps a frame back cannot stall the host's pacing);
 *   one dropped before decoding is acknowledged at once. A decoder that errs or falls behind drops to
 *   the next keyframe and asks for one.
 * - Pictures: each JPEG decoded with BitmapFactory off the main thread and shown as [picture].
 *
 * Frames are never queued for later: what cannot be drawn now is dropped, and acknowledged.
 */
class DesktopDecoder : DeskSink {
    enum class Layer { none, video, picture }

    /** The last JPEG picture; main thread. */
    var picture by mutableStateOf<ImageBitmap?>(null)
        private set

    /** Which layer holds the latest picture; main thread. */
    var layer by mutableStateOf(Layer.none)
        private set

    private val thread = HandlerThread("desktop-decoder").apply { start() }
    private val handler = Handler(thread.looper)
    private val main = Handler(Looper.getMainLooper())
    private val jpegs = Executors.newSingleThreadExecutor { r -> Thread(r, "desktop-jpeg") }
    private val jpegBacklog = AtomicInteger(0)

    @Volatile
    private var host: DeskSinkHost? = null

    @Volatile
    private var released = false

    /** Bumped by [clear]: a frame that arrived under an older one belongs to an earlier session. */
    private val generation = AtomicInteger(0)

    // Decoder thread only.
    private var surface: Surface? = null
    private var codec: MediaCodec? = null
    private var config: AnnexB.Config? = null
    private var needKey = true
    private var reconfigure = false
    private var width = 0
    private var height = 0
    private val pending = ArrayDeque<DeskFrame>()
    private val inputs = ArrayDeque<Int>()

    /** Frames in the decoder, by number, with when they went in. */
    private val inFlight = ArrayDeque<Pair<Long, Long>>()
    private var shownLayer = Layer.none

    /** The stage's surface came or went; a new one starts at a keyframe. */
    fun setSurface(s: Surface?) {
        handler.post {
            if (s === surface) return@post
            releaseCodec()
            surface = s
            needKey = true
            if (s != null) host?.keyframe()
        }
    }

    /**
     * The stage's surface [s] is going: the codec drawing to it is released on the decoder thread,
     * then [free] runs there, so nothing renders to a freed surface. Once the decoder thread has
     * ended (the page went first) the codec is already released and [free] runs at once.
     */
    fun surfaceGone(s: Surface, free: () -> Unit) {
        val posted = handler.post {
            if (surface === s) {
                releaseCodec()
                surface = null
                needKey = true
            }
            free()
        }
        if (!posted) free()
    }

    /** The page is gone: the decoder and its threads end. */
    fun release() {
        released = true
        handler.post {
            releaseCodec()
            surface = null
            thread.quitSafely()
        }
        jpegs.shutdownNow()
    }

    override fun restart() {
        handler.post {
            needKey = true
            reconfigure = true
            // Pictures may be drawn in between: the next video frame takes the stage back.
            shownLayer = Layer.none
            dropPending()
        }
    }

    override fun clear() {
        generation.incrementAndGet()
        handler.post {
            // What the old session left in the decoder is not drawn and not acknowledged to the new one.
            releaseCodec()
            needKey = true
            reconfigure = false
            shownLayer = Layer.none
        }
    }

    override fun frame(frame: DeskFrame, host: DeskSinkHost) {
        this.host = host
        if (released) return host.ack(frame.num, frame.data.size)
        val g = generation.get()
        when (frame.kind) {
            DeskFrame.PICTURE -> picture(frame, host, g)
            DeskFrame.VIDEO -> handler.post { if (g == generation.get()) video(frame, host) else host.ack(frame.num, frame.data.size) }
            else -> host.ack(frame.num, frame.data.size)
        }
    }

    // ------------------------------------------------------------ pictures

    private fun picture(f: DeskFrame, host: DeskSinkHost, g: Int) {
        // Behind: this one is dropped, the next is newer anyway.
        if (jpegBacklog.get() >= 2) return host.ack(f.num, f.data.size)
        jpegBacklog.incrementAndGet()
        try {
            jpegs.execute {
                try {
                    // The size first: a picture past the cap is refused before memory is taken for it.
                    val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
                    BitmapFactory.decodeByteArray(f.data, 0, f.data.size, bounds)
                    val fits = DeskRules.pictureFits(bounds.outWidth, bounds.outHeight)
                    if (!fits) Log.w(TAG, "a picture of ${bounds.outWidth}x${bounds.outHeight} was refused")
                    val bmp = if (fits && g == generation.get()) BitmapFactory.decodeByteArray(f.data, 0, f.data.size) else null
                    if (bmp != null && !released && g == generation.get()) {
                        val image = bmp.asImageBitmap()
                        main.post {
                            if (released || g != generation.get()) return@post
                            picture = image
                            layer = Layer.picture
                        }
                        host.drawn(bmp.width, bmp.height)
                    }
                } catch (e: Exception) {
                    Log.w(TAG, "a picture did not decode: ${e.message}")
                } finally {
                    jpegBacklog.decrementAndGet()
                    host.ack(f.num, f.data.size)
                }
            }
        } catch (e: java.util.concurrent.RejectedExecutionException) {
            jpegBacklog.decrementAndGet()
            host.ack(f.num, f.data.size)
        }
    }

    // ------------------------------------------------------------ video (decoder thread)

    private fun video(f: DeskFrame, host: DeskSinkHost) {
        if (needKey && !f.key) return host.ack(f.num, f.data.size)
        if (f.key) {
            val c = AnnexB.config(f.data)
            if (c != null && (codec == null || reconfigure || !c.same(config))) {
                if (!configure(c)) {
                    host.ack(f.num, f.data.size)
                    return
                }
            }
            reconfigure = false
        }
        if (codec == null) {
            needKey = true
            return host.ack(f.num, f.data.size)
        }
        if (pending.size + inFlight.size > MAX_QUEUE) {
            // Behind: drop what is queued, wait for a keyframe, ask for one.
            reset(host)
            return host.ack(f.num, f.data.size)
        }
        needKey = false
        pending.add(f)
        feed()
    }

    private fun configure(c: AnnexB.Config): Boolean {
        val s = surface ?: return false
        releaseCodec()
        return try {
            val format = MediaFormat.createVideoFormat(MediaFormat.MIMETYPE_VIDEO_AVC, c.size.width, c.size.height)
            format.setByteBuffer("csd-0", java.nio.ByteBuffer.wrap(c.csd0))
            format.setByteBuffer("csd-1", java.nio.ByteBuffer.wrap(c.csd1))
            format.setInteger(MediaFormat.KEY_MAX_INPUT_SIZE, DeskRules.maxInputSize(c.size.width, c.size.height))
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) format.setInteger(MediaFormat.KEY_LOW_LATENCY, 1)
            // Real time: decode as soon as a frame is in, not at a playback rate.
            format.setInteger(MediaFormat.KEY_PRIORITY, 0)
            val m = MediaCodec.createDecoderByType(MediaFormat.MIMETYPE_VIDEO_AVC)
            m.setCallback(Callback(m), handler)
            m.configure(format, s, null, 0)
            m.start()
            codec = m
            config = c
            width = c.size.width
            height = c.size.height
            Log.i(TAG, "decoder ${m.name} at ${c.size.width}x${c.size.height}, profile ${c.size.profile}, low latency ${lowLatency(m)}")
            true
        } catch (e: Exception) {
            Log.w(TAG, "the decoder did not start: ${e.message}")
            releaseCodec()
            needKey = true
            false
        }
    }

    private fun lowLatency(m: MediaCodec): Boolean = try {
        Build.VERSION.SDK_INT >= Build.VERSION_CODES.R &&
            m.codecInfo.getCapabilitiesForType(MediaFormat.MIMETYPE_VIDEO_AVC).isFeatureSupported(MediaCodecInfo.CodecCapabilities.FEATURE_LowLatency)
    } catch (e: Exception) {
        false
    }

    private fun feed() {
        val m = codec ?: return
        while (pending.isNotEmpty() && inputs.isNotEmpty()) {
            val f = pending.poll() ?: return
            val index = inputs.poll() ?: return
            try {
                val buf = m.getInputBuffer(index) ?: continue
                if (buf.capacity() < f.data.size) {
                    host?.let { reset(it) }
                    host?.ack(f.num, f.data.size)
                    return
                }
                buf.clear()
                buf.put(f.data)
                // The frame number rides as the timestamp, so the output knows what to acknowledge.
                m.queueInputBuffer(index, 0, f.data.size, f.num, if (f.key) MediaCodec.BUFFER_FLAG_KEY_FRAME else 0)
                inFlight.add(f.num to SystemClock.uptimeMillis())
            } catch (e: Exception) {
                Log.w(TAG, "a frame did not go in: ${e.message}")
                host?.let { reset(it) }
                host?.ack(f.num, f.data.size)
                return
            }
        }
        if (inFlight.isNotEmpty()) armHoldCheck()
    }

    private var holdArmed = false

    /** A frame the decoder has held [HOLD_MS] is acknowledged anyway: the host must not wait on a decoder's own delay. */
    private fun armHoldCheck() {
        if (holdArmed) return
        holdArmed = true
        handler.postDelayed({
            holdArmed = false
            val now = SystemClock.uptimeMillis()
            var last = -1L
            while (inFlight.isNotEmpty() && now - inFlight.peek()!!.second >= HOLD_MS) last = inFlight.poll()!!.first
            if (last >= 0) host?.ack(last, 0)
            if (inFlight.isNotEmpty()) armHoldCheck()
        }, HOLD_MS)
    }

    private inner class Callback(private val owner: MediaCodec) : MediaCodec.Callback() {
        override fun onInputBufferAvailable(codec: MediaCodec, index: Int) {
            if (codec !== this@DesktopDecoder.codec || codec !== owner) return
            inputs.add(index)
            feed()
        }

        override fun onOutputBufferAvailable(codec: MediaCodec, index: Int, info: MediaCodec.BufferInfo) {
            if (codec !== this@DesktopDecoder.codec) return
            val config = info.flags and MediaCodec.BUFFER_FLAG_CODEC_CONFIG != 0
            try {
                codec.releaseOutputBuffer(index, !config && info.size > 0)
            } catch (e: Exception) {
                return
            }
            if (config) return
            val num = info.presentationTimeUs
            while (inFlight.isNotEmpty() && inFlight.peek()!!.first <= num) inFlight.poll()
            val h = host ?: return
            h.drawn(width, height)
            h.ack(num, 0)
            if (shownLayer != Layer.video) {
                shownLayer = Layer.video
                main.post { if (!released) layer = Layer.video }
            }
        }

        override fun onOutputFormatChanged(codec: MediaCodec, format: MediaFormat) {
            if (codec !== this@DesktopDecoder.codec) return
            // The visible size, inside the decoder's padded buffer.
            val w = if (format.containsKey("crop-right")) format.getInteger("crop-right") - format.getInteger("crop-left") + 1 else format.getInteger(MediaFormat.KEY_WIDTH)
            val h = if (format.containsKey("crop-bottom")) format.getInteger("crop-bottom") - format.getInteger("crop-top") + 1 else format.getInteger(MediaFormat.KEY_HEIGHT)
            if (w > 0 && h > 0) {
                width = w
                height = h
            }
        }

        override fun onError(codec: MediaCodec, e: MediaCodec.CodecException) {
            if (codec !== this@DesktopDecoder.codec) return
            Log.w(TAG, "decoder error: ${e.diagnosticInfo}")
            host?.let { reset(it) }
        }
    }

    /** Drops to the next keyframe and asks for one; what was in the decoder is acknowledged. */
    private fun reset(host: DeskSinkHost) {
        val last = (inFlight.lastOrNull()?.first ?: -1L).coerceAtLeast(pending.lastOrNull()?.num ?: -1L)
        releaseCodec()
        needKey = true
        if (last >= 0) host.ack(last, 0)
        host.keyframe()
    }

    private fun dropPending() {
        val h = host
        val last = (inFlight.lastOrNull()?.first ?: -1L).coerceAtLeast(pending.lastOrNull()?.num ?: -1L)
        pending.clear()
        if (last >= 0) h?.ack(last, 0)
    }

    private fun releaseCodec() {
        val m = codec ?: return
        codec = null
        config = null
        pending.clear()
        inputs.clear()
        inFlight.clear()
        try {
            m.stop()
        } catch (_: Exception) {
        }
        try {
            m.release()
        } catch (_: Exception) {
        }
    }

    companion object {
        private const val TAG = "ai-space-desktop"

        /** More frames than this waiting or in the decoder: it is behind. */
        const val MAX_QUEUE = 6
        const val HOLD_MS = 200L
    }
}
