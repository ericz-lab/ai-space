package dev.aispace.android.live

import dev.aispace.android.core.AgentRing
import dev.aispace.android.core.CookieSource
import dev.aispace.android.core.SpaceApi
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.delay
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.After
import org.junit.Assert.*
import org.junit.Before
import org.junit.Test

/** The agents' rings read from the Space's mood, against a scripted Space. */
class AgentStatesTests {
    private lateinit var server: MockWebServer

    @Before fun start() {
        server = MockWebServer()
        server.start()
    }

    @After fun stop() { server.shutdown() }

    private fun states() = AgentStates(SpaceApi(server.url("/").toUri(), CookieSource.none))

    @Test fun aTurnStartingAskingAndEndingIsFollowed() = runBlocking {
        server.enqueue(MockResponse().setBody("""{"ok":true,"state":"working","agents":{"todo/coder":"working"}}"""))
        server.enqueue(MockResponse().setBody("""{"ok":true,"state":"waiting","agents":{"todo/coder":"waiting"}}"""))
        server.enqueue(MockResponse().setBody("""{"ok":true,"state":"idle","agents":{}}"""))
        val s = states()
        val seen = ArrayList<Map<String, AgentRing>>()
        val job = launch { s.follow(every = 20) }
        withTimeout(5000) {
            while (seen.size < 3) {
                val now = s.states.value
                if (server.requestCount > seen.size && (seen.isEmpty() || seen.last() != now)) seen.add(now)
                delay(5)
            }
        }
        job.cancel()
        assertEquals(mapOf("todo/coder" to AgentRing.working), seen[0])
        assertEquals(mapOf("todo/coder" to AgentRing.waiting), seen[1])
        assertEquals(emptyMap<String, AgentRing>(), seen[2])
        assertEquals("/api/pets/mood", server.takeRequest().path)
    }

    @Test fun aSpaceThatCannotBeReadShowsNoRings() = runBlocking {
        server.enqueue(MockResponse().setBody("""{"ok":true,"agents":{"todo/coder":"working"}}"""))
        server.enqueue(MockResponse().setResponseCode(500))
        val s = states()
        s.read()
        assertEquals(AgentRing.working, s.states.value["todo/coder"])
        s.read()
        assertTrue(s.states.value.isEmpty())
    }
}
