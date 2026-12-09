package dev.aispace.android.core

import org.json.JSONObject
import java.io.File
import java.util.UUID

/**
 * A picture shared to the app and not yet kept by the Space (iOS Core/SharedCaptureStore.swift): it
 * stays on the phone, under Settings › Pending Shares, until it is saved or deleted. The picture
 * itself (PNG or JPEG within [ScreenshotRules.MAX_BYTES], never changed once saved) is read from the
 * store when it is shown or sent, so the list does not hold every picture.
 */
data class SharedCaptureDraft(
    val id: UUID = UUID.randomUUID(),
    val text: String = "",
    val connection: UUID? = null,
    val target: String? = null,
    /** Once an upload has started its destination and text are frozen for idempotent retries. */
    val attempted: Boolean = false,
    /** When it was shared, for the list's order. */
    val created: Long = System.currentTimeMillis(),
) {
    internal fun meta(): String = JSONObject().apply {
        put("id", id.toString())
        put("text", text)
        connection?.let { put("connection", it.toString()) }
        target?.let { put("target", it) }
        put("attempted", attempted)
        put("created", created)
    }.toString()

    companion object {
        /** At most this many pictures wait on the phone. */
        const val LIMIT = 12
    }
}

/** A draft changed by another editor since it was read (iOS SharedCaptureConflict). */
class SharedCaptureConflict : Exception("conflict")

/** Which shared addresses the app reads. */
object SharedUris {
    /**
     * A shared picture is read with this app's own permissions, so only another app's content is
     * taken: a `content:` address whose provider ([owner], the package that declares [authority])
     * is not this app ([self]). `file:` and anything else are refused: a `file:` address would read
     * this app's private files for whoever sent it, as would this app's own provider.
     */
    fun accepts(scheme: String?, authority: String?, owner: String?, self: String): Boolean =
        scheme.equals("content", ignoreCase = true) && !authority.isNullOrEmpty() && owner != null && owner != self
}

/** A picture that is not PNG or JPEG within the limit. */
class SharedCaptureUnsendable : Exception("unsendable")

/**
 * The pending pictures, one pair of files per draft in [directory] (the app's files, not backed up):
 * `draft-<id>.img` holds the picture, written once, and `draft-<id>.json` the rest, replaced whole.
 * The share screen can be open twice (from another app's share sheet and from Settings), so every
 * change goes through one lock, and a draft whose upload has started cannot be edited any more.
 */
class SharedCaptureStore(private val directory: File) {
    fun save(draft: SharedCaptureDraft, picture: ByteArray) = synchronized(LOCK) {
        if (ScreenshotRules.sendable(picture) == null) throw SharedCaptureUnsendable()
        directory.mkdirs()
        if (meta(draft.id).exists()) throw SharedCaptureConflict()
        write(image(draft.id), picture)
        write(meta(draft.id), draft.meta().toByteArray())
    }

    /**
     * Two editors can hold the same pending item. Once either starts sending, neither may change its
     * payload or destination; a stale editor cannot bring back a deleted draft.
     */
    fun update(draft: SharedCaptureDraft) = synchronized(LOCK) {
        val existing = read(meta(draft.id)) ?: throw SharedCaptureConflict()
        if (existing.attempted && existing != draft) throw SharedCaptureConflict()
        write(meta(draft.id), draft.meta().toByteArray())
    }

    /** Oldest first. A draft whose files cannot be read is left out. */
    fun drafts(): List<SharedCaptureDraft> = synchronized(LOCK) {
        val files = directory.listFiles { f -> f.name.startsWith("draft-") && f.name.endsWith(".json") } ?: return emptyList()
        files.mapNotNull { read(it) }.sortedWith(compareBy({ it.created }, { it.id.toString() }))
    }

    fun draft(id: UUID): SharedCaptureDraft? = synchronized(LOCK) { read(meta(id)) }

    /** The draft's picture, or null once it is gone. */
    fun picture(id: UUID): ByteArray? = synchronized(LOCK) {
        try { image(id).readBytes() } catch (e: java.io.IOException) { null }
    }

    fun remove(id: UUID) = synchronized(LOCK) {
        meta(id).delete()
        image(id).delete()
    }

    private fun read(file: File): SharedCaptureDraft? = try {
        val o = JSONObject(file.readText())
        val id = UUID.fromString(o.getString("id"))
        if (!image(id).isFile) null else SharedCaptureDraft(
            id = id,
            text = o.optString("text", ""),
            connection = o.optString("connection", "").takeIf { it.isNotEmpty() }?.let { UUID.fromString(it) },
            target = o.optString("target", "").takeIf { it.isNotEmpty() },
            attempted = o.optBoolean("attempted", false),
            created = o.optLong("created", 0),
        )
    } catch (e: Exception) {
        null
    }

    private fun meta(id: UUID) = File(directory, "draft-$id.json")
    private fun image(id: UUID) = File(directory, "draft-$id.img")

    /** Whole or not at all: written beside the file, then moved over it. */
    private fun write(file: File, data: ByteArray) {
        val temp = File(directory, ".${file.name}.tmp")
        temp.writeBytes(data)
        if (!temp.renameTo(file)) {
            temp.delete()
            throw java.io.IOException("cannot write ${file.name}")
        }
    }

    private companion object {
        val LOCK = Any()
    }
}
