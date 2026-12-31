package dev.aispace.android.live

import dev.aispace.android.core.CookieSource
import dev.aispace.android.core.ScreenshotRules
import dev.aispace.android.core.SpaceApi
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import org.junit.After
import org.junit.Assert.*
import org.junit.Before
import org.junit.Test
import java.util.concurrent.CopyOnWriteArrayList

/** The screenshot offer and its upload against a scripted Space (iOS ScreenshotCapture.swift, docs/events.md#capture). */
class ScreenshotCaptureTests {
    private lateinit var server: MockWebServer
    private val routes = HashMap<String, () -> MockResponse>()
    private val seen = CopyOnWriteArrayList<RecordedRequest>()
    private val png = byteArrayOf(0x89.toByte(), 0x50, 0x4E, 0x47, 1, 2, 3)

    @Before fun start() {
        server = MockWebServer()
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                seen.add(request)
                val key = "${request.method} ${request.path}"
                return routes[key]?.invoke() ?: MockResponse().setResponseCode(404).setBody("{\"error\":\"no route $key\"}")
            }
        }
        server.start()
        routes["GET /api/capture"] = {
            MockResponse().setBody("""{"ok":true,"image":true,"targets":[{"id":"shots/capture-image","app":"shots","title":"Shots"},{"id":"david/notes/capture-image","app":"notes","peer":"david","title":"Notes"}]}""")
        }
    }

    @After fun stop() { server.shutdown() }

    private fun api() = SpaceApi(server.url("/").toUri(), CookieSource.none)

    private fun capture(scope: CoroutineScope, prefs: ChatPrefs = ChatPrefs.Memory(), offer: Long = 60_000, read: ScreenshotSource.Read = ScreenshotSource.Read.Found(png)) =
        ScreenshotCapture(scope, prefs, { CapturedPicture(it, ScreenshotRules.Kind.Png, null) }, offerMillis = offer, clock = { 5_000L }, work = Dispatchers.Unconfined).also {
            it.source = ScreenshotSource { read }
            it.use(api())
        }

    private suspend fun until(what: () -> Boolean) = withTimeout(5000) { while (!what()) delay(5) }

    @Test fun aScreenshotIsOfferedToTheTargetsWithTheLastChoiceFirst() = runBlocking {
        val prefs = ChatPrefs.Memory().apply { set(ScreenshotCapture.LAST_TARGET, "david/notes/capture-image") }
        val c = capture(this, prefs)
        c.screenshotTaken()!!.join()
        assertEquals(ScreenshotCapture.Phase.Offered(5_000), c.phase)
        assertEquals(listOf("shots/capture-image", "david/notes/capture-image"), c.targets.map { it.id })
        assertEquals("david/notes/capture-image", c.target?.id)
        // The Space is asked once until the app comes back to the foreground.
        c.dismiss()
        c.screenshotTaken()!!.join()
        assertEquals(1, seen.count { it.path == "/api/capture" })
        c.recheck()
        c.screenshotTaken()!!.join()
        assertEquals(2, seen.count { it.path == "/api/capture" })
        c.dismiss()
    }

    @Test fun noOfferWithoutACaptureTargetAndTheOfferGoesByItself() = runBlocking {
        routes["GET /api/capture"] = { MockResponse().setBody("""{"ok":true,"image":false}""") }
        val none = capture(this)
        none.screenshotTaken()!!.join()
        assertEquals(ScreenshotCapture.Phase.Idle, none.phase)
        // A Space that cannot say offers nothing either.
        routes["GET /api/capture"] = { MockResponse().setResponseCode(500) }
        val failing = capture(this)
        failing.screenshotTaken()!!.join()
        assertEquals(ScreenshotCapture.Phase.Idle, failing.phase)
        routes["GET /api/capture"] = { MockResponse().setBody("""{"ok":true,"image":true,"targets":[{"id":"shots/capture-image","app":"shots","title":"Shots"}]}""") }
        val quick = capture(this, offer = 50)
        quick.screenshotTaken()!!.join()
        assertTrue(quick.isOffer)
        until { quick.phase == ScreenshotCapture.Phase.Idle }
    }

    @Test fun aTappedTargetIsRememberedAndThePictureSentWithTheSameIdOnRetry() = runBlocking {
        var calls = 0
        routes["POST /api/capture/image?to=david/notes/capture-image"] = {
            calls++
            if (calls == 1) MockResponse().setResponseCode(502).setBody("""{"ok":false,"error":"peer away"}""")
            else MockResponse().setBody("""{"ok":true,"label":"Notes #9","url":"/notes/?note=9"}""")
        }
        val prefs = ChatPrefs.Memory()
        val c = capture(this, prefs)
        c.screenshotTaken()!!.join()
        c.accept(c.targets[1])!!.join()
        assertEquals("david/notes/capture-image", prefs.get(ScreenshotCapture.LAST_TARGET))
        assertEquals(ScreenshotCapture.Phase.Composing, c.phase)
        c.text = "  the layout  "
        c.save()!!.join()
        assertTrue(c.isFailed)
        c.save()!!.join()
        assertEquals(ScreenshotCapture.Phase.Saved("Notes #9", "/notes/?note=9"), c.phase)
        val posts = seen.filter { it.method == "POST" }.map { it.body.readUtf8() }
        assertEquals(2, posts.size)
        val id = Regex("name=\"id\"\r\n(?:[^\r\n]*\r\n)*\r\n([0-9a-f-]{36})").find(posts[0])!!.groupValues[1]
        assertTrue(posts[1].contains(id))
        for (p in posts) {
            assertTrue(p.contains("name=\"via\""))
            assertTrue(p.contains("screenshot\r\n"))
            assertTrue(p.contains("the layout\r\n"))
            assertTrue(p.contains("filename=\"screenshot.png\""))
            assertTrue(p.contains("Content-Type: image/png"))
        }
        var opened: String? = null
        c.openPage = { url, title -> opened = "$title $url" }
        c.open("/notes/?note=9")
        assertEquals("Notes #9 /notes/?note=9", opened)
        assertEquals(ScreenshotCapture.Phase.Idle, c.phase)
    }

    @Test fun withoutTheLibraryThePictureIsPicked() = runBlocking {
        for (read in listOf(ScreenshotSource.Read.Refused, ScreenshotSource.Read.Limited, ScreenshotSource.Read.NotYet)) {
            val c = capture(this, read = read)
            c.screenshotTaken()!!.join()
            c.accept()!!.join()
            assertTrue(c.phase is ScreenshotCapture.Phase.NeedsPick)
            c.picked(null).join()
            assertTrue(c.phase is ScreenshotCapture.Phase.NeedsPick)
            c.picked(png).join()
            assertEquals(ScreenshotCapture.Phase.Composing, c.phase)
            c.dismiss()
        }
    }

    @Test fun theOffersSecondsCountOnlyWhileTheAppHasTheFocus() = runBlocking {
        val c = capture(this, offer = 100)
        // The system's screenshot preview takes the focus as the screenshot is taken.
        c.windowFocus(false)
        c.screenshotTaken()!!.join()
        delay(300)
        assertTrue(c.isOffer)
        c.windowFocus(true)
        until { c.phase == ScreenshotCapture.Phase.Idle }
    }

    @Test fun aCardClosedWhileThePictureIsReadStaysClosed() = runBlocking {
        val c = capture(this)
        val found = kotlinx.coroutines.CompletableDeferred<ScreenshotSource.Read>()
        c.source = ScreenshotSource { found.await() }
        c.screenshotTaken()!!.join()
        val reading = c.accept()!!
        delay(20)
        assertEquals(ScreenshotCapture.Phase.Loading, c.phase)
        c.dismiss()
        found.complete(ScreenshotSource.Read.Found(png))
        reading.join()
        assertEquals(ScreenshotCapture.Phase.Idle, c.phase)
    }

    @Test fun anOfferDoesNotInterruptAPictureBeingWritten() = runBlocking {
        val c = capture(this)
        c.screenshotTaken()!!.join()
        c.accept()!!.join()
        c.text = "half written"
        c.screenshotTaken()!!.join()
        assertEquals(ScreenshotCapture.Phase.Composing, c.phase)
        assertEquals("half written", c.text)
        c.dismiss()
    }
}
