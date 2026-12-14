package dev.aispace.android.core

import org.junit.Assert.*
import org.junit.Test
import java.io.File
import java.nio.file.Files

/** The pending pictures on the phone (iOS SharedCaptureStoreTests.swift). */
class SharedCaptureStoreTests {
    private val png = byteArrayOf(0x89.toByte(), 0x50, 0x4E, 0x47, 1, 2, 3)
    private fun store() = SharedCaptureStore(Files.createTempDirectory("shares").toFile())

    @Test fun aDraftIsKeptWithItsPictureAndReopened() {
        val dir = Files.createTempDirectory("shares").toFile()
        val draft = SharedCaptureDraft(text = "Note", target = "notes/image", created = 1)
        SharedCaptureStore(dir).save(draft, png)
        // Another editor (the share sheet and Settings) reads the same files.
        val again = SharedCaptureStore(dir)
        assertEquals(listOf(draft), again.drafts())
        assertArrayEquals(png, again.picture(draft.id))
    }

    @Test fun draftsAreIndependentAndListedOldestFirst() {
        val s = store()
        val older = SharedCaptureDraft(created = 1)
        val newer = SharedCaptureDraft(created = 2)
        s.save(newer, png)
        s.save(older, png)
        s.update(newer.copy(text = "Changed"))
        assertEquals(listOf(older, newer.copy(text = "Changed")), s.drafts())
        s.remove(older.id)
        assertEquals(listOf(newer.id), s.drafts().map { it.id })
        assertNull(s.picture(older.id))
    }

    @Test fun unsupportedOrOversizedPicturesAreRefused() {
        val s = store()
        assertThrows(SharedCaptureUnsendable::class.java) { s.save(SharedCaptureDraft(), "GIF89a".toByteArray()) }
        val big = ByteArray(ScreenshotRules.MAX_BYTES + 1).also { png.copyInto(it) }
        assertThrows(SharedCaptureUnsendable::class.java) { s.save(SharedCaptureDraft(), big) }
        assertTrue(s.drafts().isEmpty())
    }

    @Test fun aStaleEditorCannotChangeAnAttemptedDraftOrBringBackADeletedOne() {
        val s = store()
        val draft = SharedCaptureDraft(text = "Original", target = "notes/image")
        s.save(draft, png)
        val sending = draft.copy(attempted = true)
        s.update(sending)
        assertThrows(SharedCaptureConflict::class.java) { s.update(draft.copy(text = "Stale")) }
        assertThrows(SharedCaptureConflict::class.java) { s.update(sending.copy(target = "other/image")) }
        // The same frozen draft may be written again (a retry).
        s.update(sending)
        s.remove(draft.id)
        assertThrows(SharedCaptureConflict::class.java) { s.update(sending) }
        assertTrue(s.drafts().isEmpty())
        assertThrows(SharedCaptureConflict::class.java) { s.save(draft, png).also { s.save(draft, png) } }
    }

    @Test fun aDraftWithoutItsPictureIsLeftOut() {
        val dir = Files.createTempDirectory("shares").toFile()
        val s = SharedCaptureStore(dir)
        val draft = SharedCaptureDraft()
        s.save(draft, png)
        File(dir, "draft-${draft.id}.img").delete()
        assertTrue(s.drafts().isEmpty())
    }

    @Test fun onlyAnotherAppsContentIsTakenFromTheShareSheet() {
        val self = "dev.aispace.android"
        assertTrue(SharedUris.accepts("content", "media", "com.android.providers.media.module", self))
        assertTrue(SharedUris.accepts("CONTENT", "com.google.android.apps.photos.contentprovider", "com.google.android.apps.photos", self))
        // This app's own provider, a file address, an unknown provider and other schemes are refused.
        assertFalse(SharedUris.accepts("content", "dev.aispace.android.files", self, self))
        assertFalse(SharedUris.accepts("file", null, null, self))
        assertFalse(SharedUris.accepts("file", "", null, self))
        assertFalse(SharedUris.accepts("content", "nobody.declares.this", null, self))
        assertFalse(SharedUris.accepts("http", "example.com", null, self))
        assertFalse(SharedUris.accepts(null, null, null, self))
    }
}
