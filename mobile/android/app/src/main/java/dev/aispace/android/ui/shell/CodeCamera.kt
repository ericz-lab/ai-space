package dev.aispace.android.ui.shell

import android.annotation.SuppressLint
import android.content.Context
import android.graphics.ImageFormat
import android.graphics.Matrix
import android.graphics.SurfaceTexture
import android.hardware.camera2.CameraCaptureSession
import android.hardware.camera2.CameraCharacteristics
import android.hardware.camera2.CameraDevice
import android.hardware.camera2.CameraManager
import android.hardware.camera2.CaptureRequest
import android.hardware.camera2.params.OutputConfiguration
import android.hardware.camera2.params.SessionConfiguration
import android.media.Image
import android.media.ImageReader
import android.os.Handler
import android.os.HandlerThread
import android.os.Looper
import android.util.Log
import android.util.Size
import android.view.Surface
import android.view.TextureView
import com.google.zxing.BinaryBitmap
import com.google.zxing.DecodeHintType
import com.google.zxing.LuminanceSource
import com.google.zxing.PlanarYUVLuminanceSource
import com.google.zxing.ReaderException
import com.google.zxing.common.HybridBinarizer
import com.google.zxing.qrcode.QRCodeReader
import java.util.concurrent.Executor
import kotlin.math.abs
import kotlin.math.max

/** Reads a QR code out of a picture's brightness; ZXing, so it needs no Google Play services. */
internal object QrCodes {
    private val hints = mapOf(DecodeHintType.TRY_HARDER to true)

    /** [rowStride] is how far one row begins after the one before it in [luminance]. Null when there is no code in it. */
    fun read(luminance: ByteArray, rowStride: Int, width: Int, height: Int): String? {
        val picture = PlanarYUVLuminanceSource(luminance, rowStride, height, 0, 0, width, height, false)
        // Light on dark as well: the computer's page may be dark.
        return decode(picture) ?: decode(picture.invert())
    }

    private fun decode(picture: LuminanceSource): String? = try {
        QRCodeReader().decode(BinaryBitmap(HybridBinarizer(picture)), hints).text
    } catch (e: ReaderException) {
        null
    }
}

/**
 * The back camera (any other when there is none), which looks for QR codes and nothing else. No picture is
 * taken or kept: each frame is looked through and dropped. Camera2 and no library, since those that scan
 * need Google Play services or bring much more than this.
 */
@SuppressLint("ViewConstructor")
internal class CodeCamera(
    context: Context,
    private val found: (String) -> Unit,
    /** The camera is taken by another app, or broken. */
    private val failed: () -> Unit,
) : TextureView(context), TextureView.SurfaceTextureListener {
    private val main = Handler(Looper.getMainLooper())
    private val manager = context.getSystemService(CameraManager::class.java)
    private var thread: HandlerThread? = null
    private var camera: CameraDevice? = null
    private var session: CameraCaptureSession? = null
    private var reader: ImageReader? = null
    private var frame = Size(1280, 720)
    private var sensorTurn = 90
    private var wanted = false

    init { surfaceTextureListener = this }

    /** Opens the camera, once there is a surface to draw on. The permission is there already. */
    fun start() {
        wanted = true
        if (isAvailable) open()
    }

    fun stop() {
        wanted = false
        session?.close()
        session = null
        camera?.close()
        camera = null
        reader?.close()
        reader = null
        thread?.quitSafely()
        thread = null
    }

    @SuppressLint("MissingPermission")
    private fun open() {
        if (!wanted || thread != null) return
        val worker = HandlerThread("code-camera").apply { start() }
        thread = worker
        val handler = Handler(worker.looper)
        try {
            val id = pick(manager) ?: return failed()
            val about = manager.getCameraCharacteristics(id)
            sensorTurn = about.get(CameraCharacteristics.SENSOR_ORIENTATION) ?: 90
            val sizes = about.get(CameraCharacteristics.SCALER_STREAM_CONFIGURATION_MAP)?.getOutputSizes(ImageFormat.YUV_420_888).orEmpty()
            frame = sizes.minByOrNull { abs(it.width * it.height - 1280 * 720) } ?: frame
            place()
            val images = ImageReader.newInstance(frame.width, frame.height, ImageFormat.YUV_420_888, 2)
            images.setOnImageAvailableListener({ look(it) }, handler)
            reader = images
            manager.openCamera(id, object : CameraDevice.StateCallback() {
                override fun onOpened(device: CameraDevice) {
                    main.post { if (wanted && thread === worker) show(device, images, handler) else device.close() }
                }

                override fun onDisconnected(device: CameraDevice) = gone(device)
                override fun onError(device: CameraDevice, error: Int) = gone(device)
                private fun gone(device: CameraDevice) {
                    device.close()
                    main.post { if (thread === worker) { stop(); failed() } }
                }
            }, handler)
        } catch (e: Exception) {
            Log.w(TAG, "no camera: ${e.message}")
            stop()
            failed()
        }
    }

    private fun show(device: CameraDevice, images: ImageReader, handler: Handler) {
        camera = device
        val texture = surfaceTexture ?: return
        texture.setDefaultBufferSize(frame.width, frame.height)
        val screen = Surface(texture)
        try {
            val request = device.createCaptureRequest(CameraDevice.TEMPLATE_PREVIEW).apply {
                addTarget(screen)
                addTarget(images.surface)
                set(CaptureRequest.CONTROL_AF_MODE, CaptureRequest.CONTROL_AF_MODE_CONTINUOUS_PICTURE)
            }.build()
            device.createCaptureSession(SessionConfiguration(
                SessionConfiguration.SESSION_REGULAR,
                listOf(OutputConfiguration(screen), OutputConfiguration(images.surface)),
                Executor { main.post(it) },
                object : CameraCaptureSession.StateCallback() {
                    override fun onConfigured(made: CameraCaptureSession) {
                        if (camera !== device) return made.close()
                        session = made
                        try {
                            made.setRepeatingRequest(request, null, handler)
                        } catch (e: Exception) {
                            Log.w(TAG, "the camera stopped: ${e.message}")
                        }
                    }

                    override fun onConfigureFailed(made: CameraCaptureSession) {
                        if (camera === device) { stop(); failed() }
                    }
                },
            ))
        } catch (e: Exception) {
            Log.w(TAG, "no preview: ${e.message}")
            stop()
            failed()
        }
    }

    /** On the camera's thread: one frame at a time, the newest. */
    private fun look(images: ImageReader) {
        val image: Image = try { images.acquireLatestImage() } catch (e: IllegalStateException) { null } ?: return
        val text = image.use {
            val plane = it.planes[0]
            val bytes = ByteArray(plane.buffer.remaining())
            plane.buffer.get(bytes)
            // The last row may be shorter than the stride.
            val rows = (bytes.size + plane.rowStride - it.width) / plane.rowStride
            QrCodes.read(if (bytes.size < plane.rowStride * rows) bytes.copyOf(plane.rowStride * rows) else bytes, plane.rowStride, it.width, rows)
        } ?: return
        main.post { if (wanted) found(text) }
    }

    /**
     * The picture upright and filling the view. The texture turns it for a phone held upright; how the screen is
     * turned, and the shape, are put right here.
     */
    private fun place() {
        val w = width.toFloat()
        val h = height.toFloat()
        if (w == 0f || h == 0f) return
        val turned = sensorTurn % 180 == 90
        val pictureW = (if (turned) frame.height else frame.width).toFloat()
        val pictureH = (if (turned) frame.width else frame.height).toFloat()
        val turn = when (display?.rotation) {
            Surface.ROTATION_90 -> 90
            Surface.ROTATION_180 -> 180
            Surface.ROTATION_270 -> 270
            else -> 0
        }
        val lying = turn % 180 == 90
        val scale = max(w / (if (lying) pictureH else pictureW), h / (if (lying) pictureW else pictureH))
        setTransform(Matrix().apply {
            postScale(pictureW / w * scale, pictureH / h * scale, w / 2, h / 2)
            postRotate(-turn.toFloat(), w / 2, h / 2)
        })
    }

    override fun onSurfaceTextureAvailable(surface: SurfaceTexture, width: Int, height: Int) { if (wanted) open() }
    override fun onSurfaceTextureSizeChanged(surface: SurfaceTexture, width: Int, height: Int) = place()
    override fun onSurfaceTextureDestroyed(surface: SurfaceTexture): Boolean {
        val again = wanted
        stop()
        wanted = again
        return true
    }
    override fun onSurfaceTextureUpdated(surface: SurfaceTexture) {}

    companion object {
        private const val TAG = "ai-space"

        /** The back camera, else the first there is; null for a device without one. */
        fun pick(manager: CameraManager?): String? = try {
            val all = manager?.cameraIdList.orEmpty()
            all.firstOrNull { manager?.getCameraCharacteristics(it)?.get(CameraCharacteristics.LENS_FACING) == CameraCharacteristics.LENS_FACING_BACK } ?: all.firstOrNull()
        } catch (e: Exception) {
            null
        }
    }
}
