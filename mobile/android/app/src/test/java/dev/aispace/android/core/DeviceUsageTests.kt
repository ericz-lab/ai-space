package dev.aispace.android.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

/** `GET /api/usage/devices` as src/space/usage/api.ts answers it. */
class DeviceUsageTests {
    @Test fun readsDevicesTheirAppsAndAnOlderSpacesRows() {
        val devices = Hub.rows(
            "devices",
            """{"ok":true,"window":"7d","devices":[
              {"deviceId":"5f0a6fa4-70a7-45af-975b-3e9f3124a65d","client":"android","sessions":3,"activeMs":125000,"lastAt":"2026-12-08T01:00:00.000Z",
               "apps":[{"key":"todo","opens":2,"activeMs":60000,"lastAt":"2026-12-08T01:00:00.000Z"},{"key":"notes","opens":1,"activeMs":null,"lastAt":"2026-12-07T01:00:00.000Z"}]},
              {"deviceId":"abc","client":"web","sessions":1,"activeMs":0,"lastAt":"2026-12-07T00:00:00.000Z","apps":[]},
              {"deviceId":"old","client":"ios","sessions":1,"activeMs":1000,"lastAt":"2026-12-06T00:00:00.000Z"},
              {"client":"macos","sessions":1}
            ]}""",
            DeviceUsageRow,
        )
        assertEquals(listOf("android:5f0a6fa4-70a7-45af-975b-3e9f3124a65d", "web:abc", "ios:old"), devices.map { it.id })
        val phone = devices[0]
        assertEquals("Android", phone.clientName)
        assertEquals("3124a65d", phone.shortId)
        assertEquals(3, phone.sessions)
        assertEquals(125000.0, phone.activeMs, 0.0)
        assertEquals(listOf("todo", "notes"), phone.apps?.map { it.key })
        assertEquals(60000.0, phone.apps!![0].activeMs!!, 0.0)
        // A client that does not measure an app's time has none, not zero.
        assertNull(phone.apps!![1].activeMs)
        assertEquals(emptyList<DeviceAppUsageRow>(), devices[1].apps)
        assertEquals("abc", devices[1].shortId)
        // A Space before apps by device: the list is unknown, not empty.
        assertNull(devices[2].apps)
        assertEquals("iOS", devices[2].clientName)
    }

    @Test fun asksForThePagesWindow() {
        assertEquals("/api/usage/devices?window=90d", DeviceUsageRow.path("90d"))
        assertEquals("/api/usage/devices?window=all", DeviceUsageRow.path("all"))
    }
}
