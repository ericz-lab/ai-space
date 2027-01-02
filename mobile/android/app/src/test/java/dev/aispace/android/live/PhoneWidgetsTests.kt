package dev.aispace.android.live

import dev.aispace.android.core.Connection
import dev.aispace.android.core.CookieSource
import dev.aispace.android.core.PhoneWidgetStore
import dev.aispace.android.core.SpaceApi
import dev.aispace.android.core.SpaceWidgets
import dev.aispace.android.core.WidgetFace
import dev.aispace.android.core.WidgetNote
import kotlinx.coroutines.runBlocking
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import okhttp3.mockwebserver.SocketPolicy
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.*
import org.junit.Before
import org.junit.Test
import java.nio.file.Files
import java.time.Instant
import java.util.Collections

/** The home screen's widgets against a scripted Space: one request for all of them, and an action at most once. */
class PhoneWidgetsTests {
    private lateinit var server: MockWebServer
    private lateinit var space: Connection
    private lateinit var widgets: PhoneWidgets
    private val asked: MutableList<String> = Collections.synchronizedList(ArrayList())
    private val dir = Files.createTempDirectory("aispace-phone-widgets").toFile()
    private val store = PhoneWidgetStore(dir)
    private var now = Instant.ofEpochSecond(1_790_000_000)
    private var spaces = emptyList<Connection>()
    private var isSigningOut = false
    private var isDone = false

    /** What the Space does: an action turns [isDone], as an app would, unless a test says otherwise. */
    private var onRead: () -> MockResponse = { MockResponse().setBody("""{"ok":true,"widgets":[${row()},${row("todo/b")}]}""") }
    private var onAction: () -> MockResponse = {
        isDone = !isDone
        MockResponse().setBody("""{"ok":true,"message":"Well done","widget":${row()}}""")
    }

    private fun row(id: String = "todo/a") =
        """{"id":"$id","app":"todo","name":"${id.substringAfter('/')}","title":"T","kind":"items","ok":true,"blocks":[
            {"type":"status","label":"Milk","value":"today","action":{"id":"t1","kind":"check","label":"Done","done":$isDone}},
            {"type":"status","label":"Job","value":"today","action":{"id":"run","kind":"button","label":"Run"}}]}"""

    @Before fun start() {
        server = MockWebServer()
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                asked.add("${request.method} ${request.path} ${if (request.method == "POST") JSONObject(request.body.readUtf8()).optString("action") else ""}".trim())
                return if (request.method == "POST") onAction() else onRead()
            }
        }
        server.start()
        space = Connection(name = "Space", url = server.url("/").toUri())
        spaces = listOf(space)
        widgets = PhoneWidgets(
            store, spaces = { spaces }, api = { SpaceApi(it.url, CookieSource.none, sendsOnce = true) },
            isSigningOut = { isSigningOut }, draw = {}, notSaved = { "Not saved" }, now = { now },
        )
        widgets.place(1, space.id, "todo/a")
    }

    @After fun stop() { server.shutdown() }

    private fun shown(id: Int = 1) = widgets.face(id) as WidgetFace.Shown
    private fun isTicked(id: Int = 1) = shown(id).let { f -> f.pending["t1"] ?: f.widget.blocks!!.first().action!!.done }

    @Test fun allWidgetsOfASpaceAreOneRequest() = runBlocking {
        widgets.place(2, space.id, "todo/b")
        widgets.place(3, space.id, "todo/a")
        widgets.read()
        assertEquals(listOf("GET /api/widgets"), asked.toList())
        for (id in 1..3) assertTrue(widgets.face(id) is WidgetFace.Shown)
    }

    @Test fun nothingIsAskedWithoutAWidget() = runBlocking {
        widgets.remove(listOf(1))
        widgets.read()
        widgets.send()
        assertTrue(asked.isEmpty())
    }

    @Test fun aTickShowsAtOnceAndGoesOutOnce() = runBlocking {
        widgets.read()
        assertTrue(widgets.tap(1, "t1"))
        assertFalse(widgets.tap(1, "t1"))
        assertTrue(isTicked())
        widgets.send()
        widgets.send()
        assertEquals(listOf("GET /api/widgets", "POST /api/widgets/todo/a/action t1"), asked.toList())
        assertTrue(isTicked())
        // A tick says itself that it worked; a button needs a word.
        assertNull(shown().note)
        widgets.tap(1, "run")
        widgets.send()
        assertEquals(WidgetNote(false, "Well done"), shown().note)
    }

    @Test fun aCheckTickedElsewhereIsNotUnticked() = runBlocking {
        widgets.read()
        isDone = true
        now = now.plusSeconds(600)
        assertTrue(widgets.tap(1, "t1"))
        widgets.send()
        assertEquals(0, asked.count { it.startsWith("POST") })
        assertTrue(isTicked())
        assertTrue(shown().pending.isEmpty())
        assertNull(shown().note)
        // And one that still is as it was drawn is turned.
        now = now.plusSeconds(600)
        widgets.tap(1, "t1")
        widgets.send()
        assertEquals(1, asked.count { it.startsWith("POST") })
        assertFalse(isTicked())
    }

    @Test fun aCheckIsNotSentWhenItsStateCannotBeAsked() = runBlocking {
        widgets.read()
        now = now.plusSeconds(600)
        widgets.tap(1, "t1")
        onRead = { MockResponse().setSocketPolicy(SocketPolicy.DISCONNECT_AFTER_REQUEST) }
        widgets.send()
        assertEquals(0, asked.count { it.startsWith("POST") })
        assertEquals(WidgetNote(true, "Not saved"), shown().note)
    }

    @Test fun aDoubleTapIsOne() = runBlocking {
        widgets.read()
        widgets.tap(1, "t1")
        widgets.send()
        now = now.plusMillis(300)
        assertFalse(widgets.tap(1, "t1"))
        assertTrue(isTicked())
        now = now.plusSeconds(1)
        assertTrue(widgets.tap(1, "t1"))
        assertFalse(isTicked())
    }

    @Test fun aRefusedOneIsPutBackWithTheReason() = runBlocking {
        widgets.read()
        onAction = { MockResponse().setResponseCode(502).setBody("""{"ok":false,"error":"The list is locked"}""") }
        widgets.tap(1, "t1")
        widgets.send()
        assertFalse(isTicked())
        assertEquals(WidgetNote(true, "The list is locked"), shown().note)
    }

    @Test fun aLostAnswerIsAskedAboutAndNeverSentAgain() = runBlocking {
        widgets.read()
        // It arrived, and the connection broke before the answer.
        onAction = { isDone = true; MockResponse().setSocketPolicy(SocketPolicy.DISCONNECT_AFTER_REQUEST) }
        widgets.tap(1, "t1")
        widgets.send()
        assertEquals(1, asked.count { it.startsWith("POST") })
        assertTrue(isTicked())
        assertNull(shown().note)
    }

    @Test fun aLostAnswerThatChangedNothingIsPutBack() = runBlocking {
        widgets.read()
        onAction = { MockResponse().setSocketPolicy(SocketPolicy.DISCONNECT_AFTER_REQUEST) }
        widgets.tap(1, "t1")
        widgets.send()
        assertEquals(1, asked.count { it.startsWith("POST") })
        assertFalse(isTicked())
        assertEquals(WidgetNote(true, "Not saved"), shown().note)
    }

    @Test fun anActionSentByAProcessThatEndedIsNotSentAgain() = runBlocking {
        widgets.read()
        widgets.tap(1, "t1")
        store.change(space.id) { it.next()?.first }
        isDone = true
        widgets.send()
        assertEquals(0, asked.count { it.startsWith("POST") })
        assertTrue(isTicked())
        assertTrue(shown().pending.isEmpty())
    }

    @Test fun whatIsTappedWhileAnotherSpaceIsAskedGoesOutToo() = runBlocking {
        val other = Connection(name = "Other", url = space.url)
        spaces = listOf(space, other)
        widgets.place(2, other.id, "todo/a")
        widgets.read()
        // Left by a process that ended: this Space is asked about it, and the other has nothing to send yet.
        widgets.tap(1, "t1")
        store.change(space.id) { it.next()?.first }
        val answer = onRead
        onRead = { widgets.tap(2, "t1"); answer() }
        widgets.send()
        assertEquals(1, asked.count { it.startsWith("POST") })
        assertTrue(shown(2).pending.isEmpty())
    }

    @Test fun anActionThatWaitedTooLongIsNotSent() = runBlocking {
        widgets.read()
        widgets.tap(1, "t1")
        now = now.plusSeconds(61)
        widgets.send()
        assertEquals(0, asked.count { it.startsWith("POST") })
        assertEquals(WidgetNote(true, "Not saved"), shown().note)
    }

    @Test fun signedOutShowsNothingOfTheSpace() = runBlocking {
        widgets.read()
        for (answer in listOf(MockResponse().setResponseCode(401), MockResponse().setResponseCode(302).setHeader("Location", "https://login.example/"))) {
            onRead = { answer.clone() }
            widgets.read()
            assertEquals(WidgetFace.SignIn, widgets.face(1))
            assertFalse(dir.walk().filter { it.isFile }.any { "Milk" in it.readText() })
        }
    }

    @Test fun anActionThatNeedsASignInSaysSo() = runBlocking {
        widgets.read()
        onAction = { MockResponse().setResponseCode(401) }
        widgets.tap(1, "t1")
        widgets.send()
        assertEquals(WidgetFace.SignIn, widgets.face(1))
    }

    @Test fun anAnswerFromBeforeTheSignOutIsNotTaken() = runBlocking {
        widgets.read()
        onRead = {
            // The person signs out while the answer is on its way.
            isSigningOut = true
            widgets.shut(space.id, SpaceWidgets.Access.SignIn)
            MockResponse().setBody("""{"ok":true,"widgets":[${row()}]}""")
        }
        widgets.read()
        assertEquals(WidgetFace.SignIn, widgets.face(1))
        assertEquals(2, asked.size)
    }

    @Test fun anActionAnsweredAfterTheSignOutLeavesNothing() = runBlocking {
        widgets.read()
        widgets.tap(1, "run")
        onAction = {
            widgets.shut(space.id, SpaceWidgets.Access.SignIn)
            MockResponse().setBody("""{"ok":true,"message":"Paid 12 invoices","widget":${row()}}""")
        }
        widgets.send()
        assertEquals(WidgetFace.SignIn, widgets.face(1))
        assertFalse(dir.walk().filter { it.isFile }.any { "invoices" in it.readText() })
    }

    @Test fun aListFromBeforeTheSignOutIsNotKept() = runBlocking {
        val answer = onRead
        onRead = { widgets.shut(space.id, SpaceWidgets.Access.SignIn); answer() }
        widgets.list(space)
        widgets.place(2, space.id, "todo/b")
        assertEquals(WidgetFace.SignIn, widgets.face(2))
    }

    @Test fun anAnswerFromBeforeATapIsAskedForAgain() = runBlocking {
        widgets.read()
        var times = 0
        onRead = {
            if (times++ == 0) widgets.tap(1, "t1")
            MockResponse().setBody("""{"ok":true,"widgets":[${row()}]}""")
        }
        widgets.read()
        assertEquals(2, times)
        // The tap is still to be sent, and still shows.
        assertTrue(isTicked())
        assertTrue(store.known(space.id)!!.ticks.none { it.sent })
    }

    @Test fun unreachableKeepsWhatWasThere() = runBlocking {
        widgets.read()
        server.shutdown()
        now = now.plusSeconds(4000)
        widgets.read()
        assertNotNull(shown().age)
    }

    @Test fun aRemovedSpaceLeavesItsSentenceAndNoFile() = runBlocking {
        widgets.read()
        spaces = emptyList()
        widgets.forget(space.id)
        assertEquals(WidgetFace.SpaceRemoved, widgets.face(1))
        assertEquals(listOf("placed.json"), dir.list()!!.toList())
    }

    @Test fun aSpaceRemovedWhileItIsReadIsNotAskedAgain() = runBlocking {
        onRead = {
            spaces = emptyList()
            widgets.forget(space.id)
            MockResponse().setBody("""{"ok":true,"widgets":[${row()}]}""")
        }
        widgets.read()
        assertEquals(1, asked.size)
        assertEquals(listOf("placed.json"), dir.list()!!.toList())
    }

    @Test fun aWidgetJustChosenHasItsContentAtOnce() = runBlocking {
        val listed = widgets.list(space) as PhoneWidgets.Listed.Widgets
        assertEquals(listOf("todo/a", "todo/b"), listed.widgets.map { it.id })
        widgets.place(2, space.id, "todo/b")
        assertTrue(widgets.face(2) is WidgetFace.Shown)
        assertEquals(1, asked.size)
    }

    @Test fun theListSaysWhyItIsEmpty() = runBlocking {
        onRead = { MockResponse().setResponseCode(401) }
        assertEquals(PhoneWidgets.Listed.SignIn, widgets.list(space))
        onRead = { MockResponse().setBody("<html>") }
        assertEquals(PhoneWidgets.Listed.Away, widgets.list(space))
    }
}
