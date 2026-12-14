package dev.aispace.android.live

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import dev.aispace.android.R
import dev.aispace.android.core.Connection
import dev.aispace.android.core.Json
import dev.aispace.android.core.ScreenshotRules
import dev.aispace.android.core.SharedCaptureConflict
import dev.aispace.android.core.SharedCaptureDraft
import dev.aispace.android.core.SharedCaptureStore
import dev.aispace.android.core.SpaceApi
import dev.aispace.android.core.SpaceApiError
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Job
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import org.json.JSONException
import java.util.UUID

/**
 * The editor of a picture shared to the app, and the list of those still pending (iOS
 * Live/SharedCaptureModel.swift): pick the Space when several are saved, the app of that Space that
 * keeps it (`GET /api/capture`), a line of words, then `POST /api/capture/image?to=…` with
 * `via=share`. The picture is written to the phone before the editor shows, and stays there until
 * the Space answers: a failed send, an unreachable Space or a closed editor leave it under Pending
 * Shares, and its retry sends the same id, words and destination.
 */
class SharedCaptureModel(
    private val scope: CoroutineScope,
    private val store: SharedCaptureStore,
    /** The saved Spaces, read again each time targets are loaded. */
    private val spacesOf: () -> List<Connection>,
    private val load: suspend (Connection) -> ScreenshotRules.Availability,
    private val upload: suspend (Connection, SharedCaptureDraft, ByteArray, ScreenshotRules.Target) -> ScreenshotRules.Answer,
    /** Makes sendable bytes of what was shared: as they are, or re-encoded and scaled down; null when unreadable. */
    private val prepare: (ByteArray) -> ByteArray?,
    /** The note is written once typing pauses this long, not on every key. */
    private val textDelay: Long = 600,
    private val work: CoroutineDispatcher = Dispatchers.IO,
) {
    var spaces by mutableStateOf<List<Connection>>(emptyList())
        private set
    var drafts by mutableStateOf<List<SharedCaptureDraft>>(emptyList())
        private set
    var draft by mutableStateOf<SharedCaptureDraft?>(null)
        private set
    var targets by mutableStateOf<List<ScreenshotRules.Target>>(emptyList())
        private set
    var busy by mutableStateOf(false)
        private set
    var receiving by mutableStateOf(false)
        private set
    var loading by mutableStateOf(false)
        private set
    var error by mutableStateOf<String?>(null)
        private set
    var receipt by mutableStateOf<String?>(null)
        private set
    /** The draft asked to be deleted, waiting for the question's answer. */
    var deleting by mutableStateOf<SharedCaptureDraft?>(null)

    private var generation = Any()
    private var textDirty = false
    private var textSave: Job? = null

    /** The drafts' files are read and written on [work], one step at a time and in the order asked. */
    private val diskLock = Mutex()

    private suspend fun <T> disk(step: () -> T): T = diskLock.withLock { withContext(work) { step() } }

    init {
        spaces = spacesOf()
        scope.launch { drafts = guard { disk { store.drafts() } } ?: emptyList() }
    }

    val canSave: Boolean
        get() = !busy && !loading && draft != null && targets.any { it.id == draft?.target }

    /** A picture arrived (null: it could not be read). It is kept on the phone before the editor shows. */
    fun receive(data: ByteArray?): Job = scope.launch {
        receiving = true
        try {
            if (drafts.size >= SharedCaptureDraft.LIMIT) {
                error = HubText.get(R.string.share_too_many)
                return@launch
            }
            val picture = data?.let { withContext(work) { prepare(it) } }
            if (picture == null) {
                error = HubText.get(R.string.share_unreadable)
                return@launch
            }
            spaces = spacesOf()
            val item = SharedCaptureDraft(connection = (spaces.firstOrNull { it.isDefault } ?: spaces.firstOrNull())?.id)
            guard {
                drafts = disk {
                    store.save(item, picture)
                    store.drafts()
                }
            } ?: return@launch
            editNow(item)
        } finally {
            receiving = false
        }
    }

    fun edit(item: SharedCaptureDraft): Job = scope.launch { editNow(item) }

    private suspend fun editNow(item: SharedCaptureDraft) {
        if (busy) return
        flushText()
        val current = guard { disk { store.draft(item.id) } }
        if (current == null) {
            error = HubText.get(R.string.share_conflict)
            drafts = guard { disk { store.drafts() } } ?: emptyList()
            return
        }
        draft = current
        receipt = null
        loadTargetsNow()
    }

    fun changeSpace(id: UUID): Job? {
        val item = draft ?: return null
        if (busy || item.attempted) return null
        cancelTextSave()
        persist(item.copy(connection = id, target = null))
        return scope.launch { loadTargetsNow() }
    }

    fun changeTarget(id: String): Job? {
        val item = draft ?: return null
        if (busy || item.attempted) return null
        cancelTextSave()
        return persist(item.copy(target = id))
    }

    /** Shows the note at once and writes it when typing pauses; whatever writes the draft first writes it too. */
    fun changeText(text: String) {
        val item = draft ?: return
        if (busy || item.attempted) return
        val next = item.copy(text = text.take(ScreenshotRules.MAX_TEXT))
        if (next.text == item.text) return
        draft = next
        textDirty = true
        textSave?.cancel()
        textSave = scope.launch {
            delay(textDelay)
            flushText()
        }
    }

    /** Writes a note still waiting for typing to pause; the write finishes even when the editor closes. */
    fun flushText(): Job? {
        val dirty = textDirty
        cancelTextSave()
        val item = draft ?: return null
        return if (dirty && !item.attempted) persist(item) else null
    }

    private fun cancelTextSave() {
        textSave?.cancel()
        textSave = null
        textDirty = false
    }

    /**
     * Shows [item] at once and writes it off the main thread. The write is started even when the
     * scope is ending (the editor closed right after typing) and is not cancelled once started.
     */
    private fun persist(item: SharedCaptureDraft): Job {
        draft = item
        return scope.launch(start = CoroutineStart.ATOMIC) {
            val list = withContext(NonCancellable) {
                guard {
                    disk {
                        store.update(item)
                        store.drafts()
                    }
                }
            } ?: return@launch
            drafts = list
            error = null
        }
    }

    fun loadTargets(): Job = scope.launch { loadTargetsNow() }

    private suspend fun loadTargetsNow() {
        val token = Any()
        generation = token
        targets = emptyList()
        loading = false
        error = null
        spaces = spacesOf()
        val item = draft
        val space = item?.let { d -> spaces.firstOrNull { it.id == d.connection } }
        if (item == null || space == null) {
            error = HubText.get(R.string.share_no_space)
            return
        }
        loading = true
        try {
            val answer = load(space)
            if (generation !== token || draft?.id != item.id) return
            targets = if (answer.image) answer.targets ?: emptyList() else emptyList()
            if (!answer.image || targets.isEmpty()) {
                error = HubText.get(R.string.share_no_targets)
                return
            }
            val now = draft ?: item
            if (!now.attempted) persist(now.copy(target = ScreenshotRules.preferred(targets, now.target)?.id))
            if (targets.none { it.id == draft?.target }) error = HubText.get(R.string.share_target_gone)
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            if (generation === token) error = message(e)
        } finally {
            if (generation === token) loading = false
        }
    }

    fun save(): Job? {
        if (!canSave) return null
        val start = draft ?: return null
        val space = spaces.firstOrNull { it.id == start.connection } ?: return null
        val target = targets.firstOrNull { it.id == start.target } ?: return null
        cancelTextSave()
        busy = true
        error = null
        return scope.launch {
            try {
                // The exact retry destination and payload are written before the first network write.
                val item = start.copy(attempted = true)
                disk { store.update(item) }
                draft = item
                val picture = disk { store.picture(item.id) } ?: throw SharedCaptureConflict()
                val answer = upload(space, item, picture, target)
                val left = disk {
                    store.remove(item.id)
                    store.drafts()
                }
                draft = null
                drafts = left
                receipt = ScreenshotRules.receipt(answer, target, HubText.get(R.string.capture_spark))
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                error = message(e)
                drafts = guard { disk { store.drafts() } } ?: drafts
            } finally {
                busy = false
            }
        }
    }

    /** A draft's picture, read from the phone (off the main thread). */
    fun picture(id: UUID): ByteArray? = store.picture(id)

    fun discard(item: SharedCaptureDraft): Job? {
        if (busy) return null
        if (draft?.id == item.id) cancelTextSave()
        return scope.launch {
            guard {
                val left = disk {
                    store.remove(item.id)
                    store.drafts()
                }
                if (draft?.id == item.id) {
                    draft = null
                    targets = emptyList()
                    generation = Any()
                    loading = false
                }
                drafts = left
            }
        }
    }

    /** Runs a store step; a failure is shown and gives null. */
    private inline fun <T> guard(step: () -> T): T? = try {
        step()
    } catch (e: CancellationException) {
        throw e
    } catch (e: Exception) {
        error = message(e)
        null
    }

    private fun message(e: Exception): String = when (e) {
        is SpaceApiError.AuthenticationRequired -> HubText.get(R.string.share_sign_in)
        is SpaceApiError.Http -> HubText.get(R.string.capture_not_saved_status, e.code, e.msg)
        is JSONException, is dev.aispace.android.core.DecodingException, SpaceApiError.InvalidResponse -> HubText.get(R.string.share_unreadable_answer)
        is SharedCaptureConflict -> HubText.get(R.string.share_conflict)
        else -> e.localizedMessage ?: e.toString()
    }

    companion object {
        /** Asks the Space which of its apps keep pictures. */
        suspend fun load(api: SpaceApi): ScreenshotRules.Availability = Json.decode(api.text("/api/capture"), ScreenshotRules.Availability)

        /** Sends the picture as the iPhone's share extension does: `shared.<ext>`, `via=share`, the draft's id. */
        suspend fun upload(api: SpaceApi, item: SharedCaptureDraft, picture: ByteArray, target: ScreenshotRules.Target): ScreenshotRules.Answer {
            val kind = ScreenshotRules.sendable(picture) ?: throw SpaceApiError.InvalidResponse
            val body = api.upload(
                ScreenshotRules.uploadPath(target), "file", "shared.${kind.fileExtension}", kind.mimeType, picture,
                ScreenshotRules.fields(item.id, item.text, "share"),
            )
            return Json.decode(body, ScreenshotRules.Answer)
        }
    }
}
