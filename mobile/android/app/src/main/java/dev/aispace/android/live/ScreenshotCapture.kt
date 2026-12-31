package dev.aispace.android.live

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.graphics.ImageBitmap
import dev.aispace.android.R
import dev.aispace.android.core.Json
import dev.aispace.android.core.ScreenshotRules
import dev.aispace.android.core.SpaceApi
import dev.aispace.android.core.SpaceApiError
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.launch
import java.util.UUID

/** A picture ready to send: PNG or JPEG within the limit, and a bounded preview to show it by. */
class CapturedPicture(val data: ByteArray, val kind: ScreenshotRules.Kind, val preview: ImageBitmap?) {
    /** Kept for every retry of this picture. */
    val id: UUID = UUID.randomUUID()
}

/** Where the screenshot just taken comes from (MediaStore on a phone, a script in the tests). */
fun interface ScreenshotSource {
    sealed class Read {
        class Found(val data: ByteArray) : Read()
        /** Photo access is refused. */
        data object Refused : Read()
        /** Access is limited to some pictures (Android 14's selected photos), which the new one is not among. */
        data object Limited : Read()
        /** Not in the library yet. */
        data object NotYet : Read()
    }

    /** The newest screenshot taken around [noticedMillis], asking for photo access first when needed. */
    suspend fun newest(noticedMillis: Long): Read
}

/**
 * A screenshot taken while the app is on screen, offered to the apps of the Space that keep pictures
 * (iOS Live/ScreenshotCapture.swift, docs/events.md#capture).
 *
 * Android says only that a screenshot was taken (`Activity.ScreenCaptureCallback`, API 34, after the
 * fact and without the image). So the app offers to keep it; on the operator's tap it reads the newest
 * screenshot from the library (read access is asked for then, not before), lets them add a line and
 * sends it where they chose on the offer, one of the Space's capture targets (`GET /api/capture`), to
 * `POST /api/capture/image?to=<target>`, which hands it to that app as the operator. When the library
 * cannot give the screenshot (access refused or limited, or it is not there yet), the operator picks it.
 * Nothing is kept on the phone after the answer.
 */
class ScreenshotCapture(
    private val scope: CoroutineScope,
    private val prefs: ChatPrefs,
    /** Makes a picture of read bytes: as they are, or re-encoded and scaled down; null when unreadable. */
    private val prepare: (ByteArray) -> CapturedPicture?,
    private val offerMillis: Long = ScreenshotRules.OFFER_MILLIS,
    private val clock: () -> Long = System::currentTimeMillis,
    /** Where pictures are decoded and re-encoded, off the main thread. */
    private val work: CoroutineDispatcher = Dispatchers.Default,
) {
    sealed class Phase {
        data object Idle : Phase()
        /** The offer at the bottom of the screen, after a screenshot at this time. */
        data class Offered(val at: Long) : Phase()
        data object Loading : Phase()
        /** The picture could not be read from the library; [reason] says why, and the operator picks one. */
        data class NeedsPick(val reason: String) : Phase()
        data object Composing : Phase()
        data object Saving : Phase()
        data class Saved(val label: String, val url: String?) : Phase()
        data class Failed(val message: String) : Phase()
    }

    var phase by mutableStateOf<Phase>(Phase.Idle)
        private set
    var picture by mutableStateOf<CapturedPicture?>(null)
        private set
    var text by mutableStateOf("")
    /** Where the Space can keep the picture, and the one chosen (remembered across launches). */
    var targets by mutableStateOf<List<ScreenshotRules.Target>>(emptyList())
        private set
    var target by mutableStateOf<ScreenshotRules.Target?>(null)
        private set

    /** The library the screenshot is read from; set by the activity. */
    var source: ScreenshotSource? = null
    /** Opens the page of what was kept, in the app. */
    var openPage: ((url: String, title: String) -> Unit)? = null

    /** The Space screenshots go to, and whether it can keep them (null: not asked yet). */
    var api: SpaceApi? = null
        private set
    private var available: Boolean? = null
    private var dismissJob: Job? = null

    /** The read an accepted offer started; closing the card ends it. */
    private var readJob: Job? = null

    val isOffer: Boolean get() = phase is Phase.Offered
    val isFailed: Boolean get() = phase is Phase.Failed

    /** The Space on show; another one is asked again whether it has a capture target. */
    fun use(api: SpaceApi?) {
        if (this.api?.base != api?.base) available = null
        this.api = api
    }

    /** Forget the answer, so the next screenshot asks again (the app came back to the foreground). */
    fun recheck() {
        available = null
    }

    /** The operator took a screenshot with the app on screen. */
    fun screenshotTaken(at: Long = clock()): Job? {
        val api = api ?: return null
        return scope.launch {
            if (available == null) {
                val answer = try {
                    Json.decode(api.text("/api/capture"), ScreenshotRules.Availability)
                } catch (e: CancellationException) {
                    throw e
                } catch (e: Exception) {
                    null
                }
                if (this@ScreenshotCapture.api?.base != api.base) return@launch
                available = answer?.image ?: false
                targets = answer?.targets ?: emptyList()
                target = ScreenshotRules.preferred(targets, prefs.get(LAST_TARGET))
            }
            if (available == true) offer(at)
        }
    }

    private fun offer(at: Long) {
        // A picture already on its way or being written for is not interrupted.
        when (phase) {
            is Phase.Idle, is Phase.Offered, is Phase.Saved -> Unit
            else -> return
        }
        picture = null
        text = ""
        phase = Phase.Offered(at)
        countDown()
    }

    /** Whether the app's window has the focus: Android's own screenshot preview takes it, and every touch, while it shows. */
    private var focused = true

    /**
     * The window lost or got back the focus. The offer's eight seconds count only while the app has it,
     * so they start once the system's screenshot preview has gone, as the iPhone's bar is usable at once.
     */
    fun windowFocus(has: Boolean) {
        focused = has
        if (isOffer) countDown()
    }

    private fun countDown() {
        dismissJob?.cancel()
        if (!focused) return
        dismissJob = scope.launch {
            delay(offerMillis)
            if (isOffer) phase = Phase.Idle
        }
    }

    fun dismiss() {
        dismissJob?.cancel()
        readJob?.cancel()
        phase = Phase.Idle
        picture = null
        text = ""
    }

    /** The offer was taken for [target] (none: an older Space that names no targets): find the screenshot. */
    fun accept(target: ScreenshotRules.Target? = null): Job? {
        val noticed = (phase as? Phase.Offered)?.at ?: return null
        if (target != null) choose(target)
        dismissJob?.cancel()
        phase = Phase.Loading
        return scope.launch {
            val read = source?.newest(noticed) ?: ScreenshotSource.Read.Refused
            ensureActive()
            phase = when (read) {
                is ScreenshotSource.Read.Found -> {
                    val p = withContext(work) { prepare(read.data) }
                    if (p != null) {
                        picture = p
                        Phase.Composing
                    } else {
                        Phase.NeedsPick(HubText.get(R.string.capture_unreadable))
                    }
                }
                ScreenshotSource.Read.Refused -> Phase.NeedsPick(HubText.get(R.string.capture_access_off))
                ScreenshotSource.Read.Limited -> Phase.NeedsPick(HubText.get(R.string.capture_access_limited))
                ScreenshotSource.Read.NotYet -> Phase.NeedsPick(HubText.get(R.string.capture_not_yet))
            }
        }.also { readJob = it }
    }

    /** A picture the operator picked instead (null: none, or it could not be read). */
    fun picked(data: ByteArray?): Job = scope.launch {
        val p = data?.let { withContext(work) { prepare(it) } }
        if (p == null) {
            phase = Phase.NeedsPick(HubText.get(R.string.capture_unreadable))
            return@launch
        }
        picture = p
        phase = Phase.Composing
    }

    fun choose(target: ScreenshotRules.Target) {
        this.target = target
        prefs.set(LAST_TARGET, target.id)
    }

    /** Send the picture and the words to the chosen target; a retry sends the same id. */
    fun save(): Job? {
        val api = api ?: return null
        val picture = picture ?: return null
        val target = target
        phase = Phase.Saving
        return scope.launch {
            phase = try {
                val body = api.upload(
                    ScreenshotRules.uploadPath(target), "file", "screenshot.${picture.kind.fileExtension}", picture.kind.mimeType, picture.data,
                    ScreenshotRules.fields(picture.id, text.take(ScreenshotRules.MAX_TEXT), "screenshot"),
                )
                val answer = Json.decode(body, ScreenshotRules.Answer)
                dismissJob?.cancel()
                dismissJob = scope.launch {
                    delay(4_000)
                    if (phase is Phase.Saved) dismiss()
                }
                Phase.Saved(ScreenshotRules.receipt(answer, target, HubText.get(R.string.capture_spark)), answer.url)
            } catch (e: CancellationException) {
                throw e
            } catch (e: SpaceApiError.Http) {
                Phase.Failed(HubText.get(R.string.capture_not_saved_status, e.code, e.msg))
            } catch (e: SpaceApiError.AuthenticationRequired) {
                Phase.Failed(HubText.get(R.string.capture_sign_in_again))
            } catch (e: Exception) {
                Phase.Failed(HubText.get(R.string.capture_not_saved, e.localizedMessage ?: e.toString()))
            }
        }
    }

    fun open(url: String) {
        val title = (phase as? Phase.Saved)?.label ?: url
        dismiss()
        openPage?.invoke(url, title)
    }

    companion object {
        const val LAST_TARGET = "screenshotTarget"
    }
}
