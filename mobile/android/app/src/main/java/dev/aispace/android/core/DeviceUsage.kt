package dev.aispace.android.core

import org.json.JSONObject

// App usage by device (docs/usage.md, `GET /api/usage/devices?window=`): the Space clients'
// foreground time, apart from each app's own measure.

/** One app opened on a device; [activeMs] is null when that client does not measure its time. */
data class DeviceAppUsageRow(val key: String, val opens: Int, val activeMs: Double? = null, val lastAt: String? = null) {
    val id: String get() = key

    companion object : JsonReader<DeviceAppUsageRow> {
        override fun from(o: JSONObject): DeviceAppUsageRow? {
            return DeviceAppUsageRow(o.str("key") ?: return null, o.int("opens") ?: 0, o.dbl("activeMs"), o.str("lastAt"))
        }
    }
}

/**
 * One client installation (or browser profile): its visits, foreground time and last use. [apps]
 * is null from a Space that does not report apps by device yet, empty when none was opened.
 */
data class DeviceUsageRow(
    val deviceId: String,
    val client: String,
    val sessions: Int,
    val activeMs: Double,
    val lastAt: String? = null,
    val apps: List<DeviceAppUsageRow>? = null,
) {
    val id: String get() = "$client:$deviceId"

    /** The client as the panel names it. */
    val clientName: String
        get() = when (client) {
            "ios" -> "iOS"
            "macos" -> "macOS"
            "android" -> "Android"
            "web" -> "Web"
            else -> client
        }

    /** The last eight characters of the id, as the panel and the iPhone show it. */
    val shortId: String get() = deviceId.takeLast(8)

    companion object : JsonReader<DeviceUsageRow> {
        override fun from(o: JSONObject): DeviceUsageRow? {
            return DeviceUsageRow(
                deviceId = o.str("deviceId") ?: return null,
                client = o.str("client") ?: return null,
                sessions = o.int("sessions") ?: 0,
                activeMs = o.dbl("activeMs") ?: 0.0,
                lastAt = o.str("lastAt"),
                apps = if (o.isNullOrAbsent("apps")) null else Json.lossy(o.arr("apps") ?: return null, DeviceAppUsageRow),
            )
        }

        /** The route's path for a window of the page (`7d`, `30d`, `90d`, `all`). */
        fun path(window: String): String = "/api/usage/devices?window=$window"
    }
}
