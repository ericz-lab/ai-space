package dev.aispace.android.live

import dev.aispace.android.core.Connection
import dev.aispace.android.core.CookieSource
import dev.aispace.android.core.ScreenshotRules
import dev.aispace.android.core.SharedCaptureDraft
import dev.aispace.android.core.SharedCaptureStore
import dev.aispace.android.core.SpaceApi
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.Assert.*
import org.junit.Test
import java.io.IOException
import java.net.URI
import java.nio.file.Files
import java.util.UUID

/** The shared picture's editor and Pending Shares (iOS SharedCaptureModelTests.swift). */
class SharedCaptureModelTests {
    private val png = byteArrayOf(0x89.toByte(), 0x50, 0x4E, 0x47, 1, 2, 3)
    private val space = Connection(name = "Test", url = URI("https://example.com"), isDefault = true)
    private val target = ScreenshotRules.Target("notes/image", "notes", "Notes")

    private fun store() = SharedCaptureStore(Files.createTempDirectory("shares").toFile())

    private fun model(
        scope: CoroutineScope,
        store: SharedCaptureStore,
        spaces: List<Connection> = listOf(space),
        textDelay: Long = 600,
        load: suspend (Connection) -> ScreenshotRules.Availability = { ScreenshotRules.Availability(true, listOf(target)) },
        upload: suspend (Connection, SharedCaptureDraft, ByteArray, ScreenshotRules.Target) -> ScreenshotRules.Answer = { _, _, _, _ -> ScreenshotRules.Answer(label = "Saved") },
    ) = SharedCaptureModel(scope, store, { spaces }, load, upload, { it }, textDelay, Dispatchers.Unconfined)

    private suspend fun until(what: () -> Boolean) = withTimeout(5000) { while (!what()) delay(5) }

    @Test fun aSharedPictureIsKeptBeforeTheEditorShowsForTheDefaultSpace() = runBlocking {
        val s = store()
        val other = Connection(name = "Other", url = URI("https://two.example.com"))
        val m = model(this, s, spaces = listOf(other, space))
        m.receive(png).join()
        assertEquals(space.id, m.draft?.connection)
        assertEquals("notes/image", m.draft?.target)
        assertEquals(listOf(m.draft), s.drafts())
        assertArrayEquals(png, s.picture(m.draft!!.id))
        assertTrue(m.canSave)
        m.receive(null).join()
        assertNotNull(m.error)
        assertEquals(1, s.drafts().size)
    }

    @Test fun failedUploadKeepsFrozenPayloadAndRetryUsesSameID() = runBlocking {
        val s = store()
        val draft = SharedCaptureDraft(text = "Original", connection = space.id)
        s.save(draft, png)
        val sent = mutableListOf<SharedCaptureDraft>()
        val m = model(this, s, upload = { _, item, picture, _ ->
            assertArrayEquals(png, picture)
            sent.add(item)
            if (sent.size == 1) throw IOException("timed out")
            ScreenshotRules.Answer(label = "Saved note")
        })
        m.edit(draft).join()
        assertTrue(m.canSave)
        m.save()!!.join()
        assertNotNull(m.error)
        assertEquals(true, s.drafts().first().attempted)
        m.changeText("Changed after timeout")
        m.changeTarget("other/image")?.join()
        m.changeSpace(UUID.randomUUID())?.join()
        m.save()!!.join()
        assertEquals(2, sent.size)
        assertEquals(sent[0], sent[1])
        assertEquals(draft.id, sent[0].id)
        assertEquals("Original", sent[0].text)
        assertEquals("Saved note", m.receipt)
        assertTrue(s.drafts().isEmpty())
    }

    @Test fun staleTargetResponseCannotChangeNewlySelectedSpace() = runBlocking {
        val s = store()
        val first = Connection(name = "First", url = URI("https://one.example.com"))
        val second = Connection(name = "Second", url = URI("https://two.example.com"))
        val waiting = CompletableDeferred<ScreenshotRules.Availability>()
        val m = model(this, s, spaces = listOf(first, second), load = { sp ->
            if (sp.id == first.id) waiting.await()
            else ScreenshotRules.Availability(true, listOf(ScreenshotRules.Target("second/image", "second", "Second")))
        })
        val draft = SharedCaptureDraft(connection = first.id)
        s.save(draft, png)
        val pending = m.edit(draft)
        until { m.loading }
        m.changeSpace(second.id)!!.join()
        waiting.complete(ScreenshotRules.Availability(true, listOf(ScreenshotRules.Target("first/image", "first", "First"))))
        pending.join()
        assertEquals(second.id, m.draft?.connection)
        assertEquals("second/image", m.draft?.target)
        assertEquals(listOf("second/image"), m.targets.map { it.id })
    }

    @Test fun unavailableTargetNeverUploadsAndKeepsDraft() = runBlocking {
        val s = store()
        val draft = SharedCaptureDraft(connection = space.id)
        s.save(draft, png)
        var uploads = 0
        val m = model(this, s, load = { ScreenshotRules.Availability(false, emptyList()) }, upload = { _, _, _, _ ->
            uploads++
            ScreenshotRules.Answer(label = "Unexpected")
        })
        m.edit(draft).join()
        assertNull(m.save())
        assertFalse(m.canSave)
        assertEquals(0, uploads)
        assertEquals(listOf(draft), s.drafts())
    }

    @Test fun anUnreachableSpaceKeepsTheDraftAndReloadFindsTheTargets() = runBlocking {
        val s = store()
        val draft = SharedCaptureDraft(connection = space.id)
        s.save(draft, png)
        var up = false
        val m = model(this, s, load = {
            if (!up) throw IOException("unreachable")
            ScreenshotRules.Availability(true, listOf(target))
        })
        m.edit(draft).join()
        assertNotNull(m.error)
        assertFalse(m.canSave)
        up = true
        m.loadTargets().join()
        assertNull(m.error)
        assertTrue(m.canSave)
        m.save()!!.join()
        assertTrue(s.drafts().isEmpty())
    }

    @Test fun typingWritesTheDraftOnceItPauses() = runBlocking {
        val s = store()
        val draft = SharedCaptureDraft(connection = space.id)
        s.save(draft, png)
        val sent = mutableListOf<SharedCaptureDraft>()
        val m = model(this, s, textDelay = 60_000, upload = { _, item, _, _ -> sent.add(item); ScreenshotRules.Answer(label = "Saved") })
        m.edit(draft).join()
        m.changeText("N")
        m.changeText("Note")
        // Shown at once, not yet written.
        assertEquals("Note", m.draft?.text)
        assertEquals("", s.drafts().first().text)
        m.flushText()?.join()
        assertEquals("Note", s.drafts().first().text)
        // Save sends the note typed last even before the pause wrote it.
        m.changeText("Note, final")
        m.save()!!.join()
        assertEquals(listOf("Note, final"), sent.map { it.text })

        val quick = SharedCaptureDraft(connection = space.id)
        s.save(quick, png)
        val paused = model(this, s, textDelay = 10)
        paused.edit(quick).join()
        paused.changeText("Later")
        until { s.drafts().firstOrNull()?.text == "Later" }
    }

    @Test fun aDeletedDraftCannotBeEditedFromAStaleList() = runBlocking {
        val s = store()
        val draft = SharedCaptureDraft(connection = space.id)
        s.save(draft, png)
        val a = model(this, s)
        val b = model(this, s)
        b.discard(draft)?.join()
        a.edit(draft).join()
        assertNull(a.draft)
        assertNotNull(a.error)
        assertTrue(a.drafts.isEmpty())
    }

    @Test fun twelvePendingPicturesAreTheLimit() = runBlocking {
        val s = store()
        repeat(SharedCaptureDraft.LIMIT) { s.save(SharedCaptureDraft(connection = space.id), png) }
        val m = model(this, s)
        m.receive(png).join()
        assertNotNull(m.error)
        assertEquals(SharedCaptureDraft.LIMIT, s.drafts().size)
    }

    @Test fun theUploadIsMultipartWithViaShareAndTheDraftsId() = runBlocking {
        val server = MockWebServer()
        server.enqueue(MockResponse().setBody("""{"ok":true,"label":"Notes #4","url":"/notes/4"}"""))
        server.start()
        try {
            val api = SpaceApi(server.url("/").toUri(), CookieSource.none)
            val item = SharedCaptureDraft(text = " a line ", connection = space.id)
            val answer = SharedCaptureModel.upload(api, item, png, ScreenshotRules.Target("david/notes/image", "notes", "Notes", peer = "david"))
            assertEquals("Notes #4", answer.label)
            val r = server.takeRequest()
            assertEquals("POST", r.method)
            assertEquals("/api/capture/image?to=david/notes/image", r.path)
            val body = r.body.readUtf8()
            fun field(name: String) = Regex("name=\"$name\"\r\n(?:[^\r\n]+\r\n)*\r\n([^\r\n]*)").find(body)?.groupValues?.get(1)
            assertEquals(item.id.toString().lowercase(), field("id"))
            assertEquals("share", field("via"))
            assertEquals("a line", field("text"))
            assertTrue(body.contains("filename=\"shared.png\""))
        } finally {
            server.shutdown()
        }
    }
}
