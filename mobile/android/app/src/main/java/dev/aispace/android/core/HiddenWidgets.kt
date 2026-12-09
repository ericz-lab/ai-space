package dev.aispace.android.core

import org.json.JSONObject

/**
 * The widgets removed from the panel (`hiddenWidgets` of the Space's layout, src/space/panel/layout.ts):
 * `GET /api/widgets` leaves them out for every client, the phone's screens included, and lists their
 * ids in `hidden` so Settings › General can show them again, as the panel's General section does.
 */
object HiddenWidgets {
    /** The ids in `/api/widgets`' `hidden`; none when the answer has no such list. */
    fun decode(text: String): List<String> {
        val list = Json.obj(text)?.optJSONArray("hidden") ?: return emptyList()
        return (0 until list.length()).mapNotNull { list.opt(it) as? String }
    }

    /** The `PUT /api/panel/layout` body that shows them all again: each id set to false. */
    fun showAgain(ids: List<String>): JSONObject =
        JSONObject().put("hiddenWidgets", JSONObject().apply { for (id in ids) put(id, false) })
}
