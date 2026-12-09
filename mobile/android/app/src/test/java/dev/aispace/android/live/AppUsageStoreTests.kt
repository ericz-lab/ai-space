package dev.aispace.android.live

import dev.aispace.android.core.CookieSource
import dev.aispace.android.core.SpaceApi
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.runBlocking
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.util.Collections

/** App usage's store with its device section, against scripted answers. */
class AppUsageStoreTests {
    private lateinit var server: MockWebServer
    private val requests: MutableList<String> = Collections.synchronizedList(ArrayList())
    @Volatile private var devicesRoute = true

    @Before fun start() {
        server = MockWebServer()
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                requests.add("${request.method} ${request.path}")
                val path = request.path ?: ""
                return when {
                    path.startsWith("/api/usage/devices") && devicesRoute -> {
                        val window = request.requestUrl?.queryParameter("window")
                        MockResponse().setBody(
                            """{"ok":true,"window":"$window","devices":[{"deviceId":"dev-$window","client":"android","sessions":2,"activeMs":90000,"lastAt":"2026-12-08T01:00:00.000Z","apps":[{"key":"todo","opens":1,"activeMs":30000,"lastAt":"2026-12-08T01:00:00.000Z"}]}]}""",
                        )
                    }
                    path.startsWith("/api/usage?") -> MockResponse().setBody(
                        """{"ok":true,"usage":[{"kind":"app","key":"todo","opens":4,"activeMs":30000,"sessions":2}]}""",
                    )
                    else -> MockResponse().setResponseCode(404).setBody("""{"ok":false,"error":"not found"}""")
                }
            }
        }
        server.start()
    }

    @After fun stop() = server.shutdown()

    @Test fun readsTheDevicesForThePagesWindowWhateverTheKind() = runBlocking {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        val store = AppUsageStore(SpaceApi(server.url("/").toUri(), CookieSource.none), scope)
        store.refresh()
        assertTrue(store.devicesLoaded)
        assertNull(store.devicesError)
        assertTrue(requests.contains("GET /api/usage/devices?window=30d"))
        assertEquals(listOf("dev-30d"), store.devices.map { it.deviceId })
        assertEquals(listOf("todo"), store.devices.single().apps?.map { it.key })
        requests.clear()
        store.choose(window = "7d", kind = "agent")
        while (store.isLoading) kotlinx.coroutines.delay(5)
        assertTrue(requests.contains("GET /api/usage/devices?window=7d"))
        assertTrue(requests.contains("GET /api/usage?window=7d&kind=agent"))
        assertEquals(listOf("dev-7d"), store.devices.map { it.deviceId })
        scope.cancel()
    }

    @Test fun aSpaceWithoutTheDeviceReportStillShowsTheApps() = runBlocking {
        devicesRoute = false
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        val store = AppUsageStore(SpaceApi(server.url("/").toUri(), CookieSource.none), scope)
        store.refresh()
        assertNotNull(store.devicesError)
        assertFalse(store.devicesLoaded)
        assertTrue(store.devices.isEmpty())
        assertNull(store.error)
        assertEquals(listOf("app:todo"), store.rows.map { it.id })
        scope.cancel()
    }
}
