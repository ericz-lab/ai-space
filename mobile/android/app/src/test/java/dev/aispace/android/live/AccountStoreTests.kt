package dev.aispace.android.live

import dev.aispace.android.core.AccountNotice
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
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.util.Collections

/** Settings › Account against scripted answers of the built-in sign-in's routes. */
class AccountStoreTests {
    private lateinit var server: MockWebServer
    private val requests: MutableList<String> = Collections.synchronizedList(ArrayList())
    private val bodies: MutableList<String> = Collections.synchronizedList(ArrayList())
    private val origins: MutableList<String?> = Collections.synchronizedList(ArrayList())
    @Volatile private var mode = "builtin"
    @Volatile private var password = MockResponse().setBody("""{"ok":true,"revoked":1}""")
    @Volatile private var revoke = MockResponse().setBody("""{"ok":true}""")

    @Before fun start() {
        server = MockWebServer()
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                requests.add("${request.method} ${request.path}")
                bodies.add(request.body.readUtf8())
                origins.add(request.getHeader("Origin"))
                return when (request.path) {
                    "/api/auth/session" -> MockResponse().setBody(
                        if (mode == "builtin") """{"ok":true,"mode":"builtin","initialized":true,"signedIn":true}""" else """{"ok":true,"mode":"external"}""",
                    )
                    "/api/auth/sessions" -> MockResponse().setBody(
                        """{"ok":true,"sessions":[{"id":4,"lastSeenAt":"2026-12-08T01:00:00.000Z","userAgent":"Mac","current":false},{"id":5,"userAgent":"Android","current":true}]}""",
                    )
                    "/api/auth/password" -> password
                    "/api/auth/sessions/4" -> revoke
                    "/api/auth/logout" -> MockResponse().setBody("""{"ok":true}""").addHeader("Set-Cookie", "space_session=; Max-Age=0")
                    else -> MockResponse().setResponseCode(404).setBody("""{"ok":false,"error":"not found"}""")
                }
            }
        }
        server.start()
    }

    @After fun stop() = server.shutdown()

    private fun api() = SpaceApi(server.url("/").toUri(), CookieSource.none)

    @Test fun readsTheModeThenTheSessions() = runBlocking {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        val store = AccountStore(api(), scope)
        store.refresh()
        assertTrue(store.offered)
        assertEquals(listOf("GET /api/auth/session", "GET /api/auth/sessions"), requests.toList())
        assertEquals(listOf(4L, 5L), store.sessions.map { it.id })
        assertTrue(store.sessions.single { it.id == 5L }.current)
        scope.cancel()
    }

    @Test fun anExternalSpaceKeepsTheSectionAsItWas() = runBlocking {
        mode = "external"
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        val store = AccountStore(api(), scope)
        store.refresh()
        assertFalse(store.offered)
        assertTrue(store.sessions.isEmpty())
        assertEquals(listOf("GET /api/auth/session"), requests.toList())
        scope.cancel()
    }

    @Test fun changesThePasswordOnceAndKeepsNoneOfIt() = runBlocking {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        val store = AccountStore(api(), scope)
        store.refresh()
        requests.clear(); bodies.clear(); origins.clear()
        val current = "old-secret-1"
        val next = "new-secret-22"
        assertTrue(store.changePassword(current, next))
        assertEquals("POST /api/auth/password", requests.first())
        val sent = JSONObject(bodies.first())
        assertEquals(current, sent.getString("current"))
        assertEquals(next, sent.getString("next"))
        assertEquals(server.url("/").toString().removeSuffix("/"), origins.first())
        assertEquals(1, requests.count { it == "POST /api/auth/password" })
        assertEquals(AccountNotice.Changed(1), store.notice)
        // Read again after the change: the other sessions have ended.
        assertTrue(requests.contains("GET /api/auth/sessions"))
        assertNoField(store, current, next)
        scope.cancel()
    }

    @Test fun aWrongCurrentPasswordAndATooShortOneAreShown() = runBlocking {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        val store = AccountStore(api(), scope)
        store.refresh()
        password = MockResponse().setResponseCode(401).setBody("""{"ok":false,"error":"wrong current password"}""")
        assertFalse(store.changePassword("not-it-at-all", "new-secret-22"))
        assertEquals(AccountNotice.WrongCurrent, store.notice)
        assertNull(store.saveError)
        // Still signed in: the 401 was the route's, not the gate's.
        assertTrue(store.offered)
        password = MockResponse().setResponseCode(400).setBody("""{"ok":false,"error":"password must be at most 1024 bytes"}""")
        assertFalse(store.changePassword("old-secret-1", "x".repeat(2000)))
        assertEquals(AccountNotice.Refused("password must be at most 1024 bytes"), store.notice)
        password = MockResponse().setResponseCode(429).setBody("""{"ok":false,"error":"slow down"}""")
        assertFalse(store.changePassword("old-secret-1", "new-secret-22"))
        assertEquals(AccountNotice.Limited, store.notice)
        // A new password under the minimum is not sent at all.
        requests.clear()
        assertFalse(store.changePassword("old-secret-1", "short"))
        assertTrue(requests.isEmpty())
        assertNoField(store, "not-it-at-all", "new-secret-22")
        scope.cancel()
    }

    @Test fun signsOneSessionOutAndReadsTheListAgain() = runBlocking {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        val store = AccountStore(api(), scope)
        store.refresh()
        requests.clear(); origins.clear()
        store.revoke(4)
        assertEquals(listOf("DELETE /api/auth/sessions/4", "GET /api/auth/session", "GET /api/auth/sessions"), requests.toList())
        assertEquals(server.url("/").toString().removeSuffix("/"), origins.first())
        assertNull(store.notice)
        assertNull(store.revoking)
        revoke = MockResponse().setResponseCode(404).setBody("""{"ok":false,"error":"no such live session"}""")
        store.revoke(4)
        assertEquals(AccountNotice.Refused("no such live session"), store.notice)
        scope.cancel()
    }

    @Test fun logsOutOnTheSpaceBestEffort() = runBlocking {
        assertTrue(AccountStore.logOut(api()))
        assertEquals(listOf("POST /api/auth/logout"), requests.toList())
        assertEquals(server.url("/").toString().removeSuffix("/"), origins.first())
        // A Space that cannot be reached does not hold the sign-out up.
        val gone = MockWebServer().apply { start() }
        val goneApi = SpaceApi(gone.url("/").toUri(), CookieSource.none)
        gone.shutdown()
        assertFalse(AccountStore.logOut(goneApi))
    }

    /** No field of the store, nor of its base class, holds either password once the call is over. */
    private fun assertNoField(store: AccountStore, vararg secrets: String) {
        var c: Class<*>? = store.javaClass
        while (c != null && c != Any::class.java) {
            for (f in c.declaredFields) {
                f.isAccessible = true
                val v = f.get(store)?.toString() ?: continue
                for (s in secrets) assertFalse("${f.name} holds a password", v.contains(s))
            }
            c = c.superclass
        }
    }
}
