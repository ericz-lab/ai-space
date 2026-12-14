package dev.aispace.android.core

import org.json.JSONObject
import java.net.URLEncoder
import java.nio.charset.StandardCharsets
import java.util.UUID

/**
 * The rules of keeping a screenshot or a shared picture in one of the Space's apps (iOS
 * Core/ScreenshotRules.swift), apart from MediaStore and the views so the JVM tests can run them. The
 * Space forwards `POST /api/capture/image` to the target as one bus call, whose body is capped at 4 MiB
 * (docs/events.md#capture).
 */
object ScreenshotRules {
    /** The largest picture sent: the bus cap less the room the app keeps for the multipart envelope, less a margin for the text fields. */
    const val MAX_BYTES = 4 * 1024 * 1024 - 64 * 1024 - 16 * 1024

    /** The largest picture read at all, before it is scaled down. */
    const val MAX_INPUT_BYTES = 40 * 1024 * 1024

    /** A screenshot in the library taken this long before the notice still counts as the one just taken, in seconds. */
    const val LOOKBACK_SECONDS = 15L

    /** How long the offer stays on screen when it is not touched, in milliseconds. */
    const val OFFER_MILLIS = 8_000L

    /** The longest line of words sent with a picture. */
    const val MAX_TEXT = 4000

    enum class Kind(val mimeType: String, val fileExtension: String) {
        Png("image/png", "png"), Jpeg("image/jpeg", "jpg")
    }

    /** PNG or JPEG from the first bytes; anything else (WebP, HEIC) has to be re-encoded. */
    fun kind(data: ByteArray): Kind? {
        if (data.size >= 4 && data[0] == 0x89.toByte() && data[1] == 0x50.toByte() && data[2] == 0x4E.toByte() && data[3] == 0x47.toByte()) return Kind.Png
        if (data.size >= 3 && data[0] == 0xFF.toByte() && data[1] == 0xD8.toByte() && data[2] == 0xFF.toByte()) return Kind.Jpeg
        return null
    }

    /** Bytes that can be sent as they are: PNG or JPEG within the limit. */
    fun sendable(data: ByteArray): Kind? = if (data.size > MAX_BYTES) null else kind(data)

    /** Whether a screenshot added at [addedSeconds] (epoch seconds) is the one the notice at [noticedMillis] was about. */
    fun isFresh(addedSeconds: Long?, noticedMillis: Long): Boolean {
        if (addedSeconds == null) return false
        return addedSeconds * 1000 >= noticedMillis - LOOKBACK_SECONDS * 1000
    }

    /**
     * The form fields sent before the file. `id` is kept across retries of the same picture, so a retry
     * after a lost answer finds the first item instead of making a second one.
     */
    fun fields(id: UUID, text: String, via: String): List<Pair<String, String>> {
        val out = mutableListOf("id" to id.toString().lowercase(), "via" to via)
        val words = text.trim()
        if (words.isNotEmpty()) out.add("text" to words)
        return out
    }

    /** What the target answered: where the kept item opens and a short name for it. Spark also says the idea it made. */
    data class Answer(val url: String? = null, val label: String? = null, val idea: Int? = null) {
        companion object : JsonReader<Answer> {
            override fun from(o: JSONObject) = Answer(o.str("url"), o.str("label"), o.obj("idea")?.int("id"))
        }
    }

    /** A place the Space can keep the picture (`GET /api/capture`). */
    data class Target(
        val id: String,
        val app: String,
        val title: String,
        val peer: String? = null,
        val i18n: I18n? = null,
        /** What it takes (`image`, `text` or both); absent from a Space older than the text kind. */
        val kinds: List<String>? = null,
    ) {
        fun displayTitle(lang: String = Lang.current): String = Lang.pick(title, i18n, Lang.title, lang)

        companion object : JsonReader<Target> {
            override fun from(o: JSONObject): Target? {
                val id = o.str("id") ?: return null
                val app = o.str("app") ?: return null
                return Target(id, app, o.str("title") ?: app, o.str("peer"), I18nReader.read(o), o.strings("kinds"))
            }
        }
    }

    /**
     * Whether the Space can keep a picture, and where. A Space older than the target list says only
     * `image`; the picture then goes where the Space sends it by default.
     */
    data class Availability(val image: Boolean, val targets: List<Target>? = null) {
        companion object : JsonReader<Availability> {
            override fun from(o: JSONObject) = Availability(o.bool("image") ?: false, o.arr("targets")?.let { Json.lossy(it, Target) })
        }
    }

    /** The target to preselect: the one chosen last when it is still there, else the first. */
    fun preferred(targets: List<Target>, last: String?): Target? = targets.firstOrNull { it.id == last } ?: targets.firstOrNull()

    /** The route for a picture to [target]; none names no target (an older Space). */
    fun uploadPath(target: Target?): String {
        if (target == null) return "/api/capture/image"
        // Slashes stay as they are, as URLComponents leaves them in a query.
        return "/api/capture/image?to=" + URLEncoder.encode(target.id, StandardCharsets.UTF_8).replace("%2F", "/")
    }

    /** How the receipt names what was kept; [fallback] names a target-less Space's default ("Spark"). */
    fun receipt(answer: Answer, target: Target?, fallback: String): String {
        answer.label?.takeIf { it.isNotEmpty() }?.let { return it }
        val name = target?.displayTitle() ?: fallback
        return answer.idea?.let { "$name #$it" } ?: name
    }
}
