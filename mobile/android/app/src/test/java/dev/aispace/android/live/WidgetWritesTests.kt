package dev.aispace.android.live

import dev.aispace.android.core.CatalogueCache
import dev.aispace.android.core.Connection
import dev.aispace.android.core.CookieSource
import dev.aispace.android.core.Fixture
import dev.aispace.android.core.WidgetAnswer
import kotlinx.coroutines.runBlocking
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.*
import org.junit.Before
import org.junit.Test
import java.nio.file.Files

/** A widget card's two writes (docs/app-spec.md#views-copy-and-actions) against a scripted Space. */
class WidgetWritesTests {
    private lateinit var server: MockWebServer

    @Before fun start() {
        server = MockWebServer()
        server.start()
    }

    @After fun stop() { server.shutdown() }

    private fun loader(scope: kotlinx.coroutines.CoroutineScope): CatalogueLoader {
        val connection = Connection(name = "Space", url = server.url("/").toUri())
        val cache = CatalogueCache(Files.createTempDirectory("aispace-widgets").toFile())
        // The catalogue from the fixture; the writes go to the server.
        return CatalogueLoader(connection, cache, CookieSource.none, scope) { path ->
            when (path) {
                "/api/apps" -> Fixture.apps
                "/api/agents" -> Fixture.agents
                "/api/widgets" -> Fixture.widgets
                "/api/peers" -> Fixture.peers
                "/api/router" -> Fixture.router
                else -> Fixture.layout
            }
        }
    }

    @Test fun anActionSendsItsIdAndValueAndPutsTheFreshCardInPlace() = runBlocking {
        val l = loader(this)
        l.refresh()
        val card = l.catalogue.value!!.widgets.first { it.id == "todo/today" }
        server.enqueue(MockResponse().setBody(
            """{"ok":true,"message":{"en":"Added","zh":"已添加"},"widget":{"id":"todo/today","app":"todo","name":"today","title":"Todo · Today","kind":"items","size":"2x1","ok":true,"items":[{"text":"Milk"}]}}""",
        ))
        val r = l.postWidget(card, "action", "add", "Milk")
        assertTrue(r is WidgetAnswer.Ok)
        val sent = server.takeRequest()
        assertEquals("POST", sent.method)
        assertEquals("/api/widgets/todo/today/action", sent.path)
        val body = JSONObject(sent.body.readUtf8())
        assertEquals("add", body.getString("action"))
        assertEquals("Milk", body.getString("value"))
        // Writes name the Space's origin, as the panel's page does.
        assertNotNull(sent.getHeader("Origin"))
        assertEquals(listOf("Milk"), l.catalogue.value!!.widgets.first { it.id == "todo/today" }.items?.map { it.text })
        // The other cards are left as they were.
        assertEquals(2, l.catalogue.value!!.widgets.size)
    }

    @Test fun aCheckSaysWhatItIsToBecome() = runBlocking {
        val l = loader(this)
        val card = dev.aispace.android.core.CatalogWidget.from(JSONObject(
            """{"id":"space/made-1","app":"space","name":"made-1","title":"T","kind":"items","ok":true,"blocks":[
                {"type":"status","label":"Milk","value":"today","action":{"id":"milk","kind":"check","label":"Done","done":true}},
                {"type":"status","label":"Bread","value":"today","action":{"id":"bread","kind":"check","label":"Done"}},
                {"type":"status","label":"Job","value":"today","action":{"id":"run","kind":"button","label":"Run"}}]}""",
        ))!!
        val sent = listOf("milk", "bread", "run").map { id ->
            server.enqueue(MockResponse().setBody("{}"))
            l.postWidget(card, "action", id)
            JSONObject(server.takeRequest().body.readUtf8()).opt("done")
        }
        assertEquals(listOf(false, true, null), sent)
    }

    @Test fun aRefusedActionSaysWhyAndLeavesTheCard() = runBlocking {
        val l = loader(this)
        l.refresh()
        val before = l.catalogue.value
        val card = before!!.widgets.first()
        server.enqueue(MockResponse().setResponseCode(502).setBody("""{"ok":false,"error":"unknown action"}"""))
        assertEquals(WidgetAnswer.Failed("unknown action"), l.postWidget(card, "action", "nope"))
        assertEquals(before, l.catalogue.value)
        server.enqueue(MockResponse().setResponseCode(500).setBody("oops"))
        assertEquals(WidgetAnswer.Failed("HTTP 500"), l.postWidget(card, "refresh"))
        val refresh = server.takeRequest().let { server.takeRequest() }
        assertEquals("/api/widgets/todo/today/refresh", refresh.path)
        assertEquals("{}", refresh.body.readUtf8())
    }

    @Test fun anUnreachableSpaceIsAFailureNotACrash() = runBlocking {
        val l = loader(this)
        l.refresh()
        val card = l.catalogue.value!!.widgets.first()
        server.shutdown()
        assertTrue(l.postWidget(card, "refresh") is WidgetAnswer.Failed)
    }
}
