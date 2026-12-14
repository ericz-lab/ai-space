package dev.aispace.android.core

import org.junit.Assert.*
import org.junit.Test
import java.util.UUID

/** Keeping a screenshot in one of the Space's apps, ported from the iPhone's ScreenshotRulesTests.swift. */
class ScreenshotRulesTests {
    @Test fun picturesAreSentAsTheyAreOnlyWhenPngOrJpegWithinTheLimit() {
        val png = byteArrayOf(0x89.toByte(), 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A)
        val jpeg = byteArrayOf(0xFF.toByte(), 0xD8.toByte(), 0xFF.toByte(), 0xE0.toByte())
        val heic = byteArrayOf(0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70)
        val webp = "RIFF\u0000\u0000\u0000\u0000WEBP".toByteArray()
        assertEquals(ScreenshotRules.Kind.Png, ScreenshotRules.sendable(png))
        assertEquals(ScreenshotRules.Kind.Jpeg, ScreenshotRules.sendable(jpeg))
        assertNull(ScreenshotRules.sendable(heic))
        assertNull(ScreenshotRules.sendable(webp))
        assertNull(ScreenshotRules.sendable(png + ByteArray(ScreenshotRules.MAX_BYTES)))
        // The bus caps a call at 4 MiB; the app keeps 64 KiB of it for the envelope.
        assertTrue(ScreenshotRules.MAX_BYTES < 4 * 1024 * 1024 - 64 * 1024)
    }

    @Test fun onlyAScreenshotFromAroundTheNoticeIsTheOneJustTaken() {
        val noticed = 1_000_000L
        assertTrue(ScreenshotRules.isFresh(998, noticed))
        assertTrue(ScreenshotRules.isFresh(1001, noticed))
        assertFalse(ScreenshotRules.isFresh(940, noticed))
        assertFalse(ScreenshotRules.isFresh(null, noticed))
    }

    @Test fun fieldsCarryTheRetryIdAndOnlyWordsThatAreThere() {
        val id = UUID.fromString("2F1C7A9E-4B3D-4C2A-9E8F-1A2B3C4D5E6F")
        val empty = ScreenshotRules.fields(id, "  \n", "screenshot")
        assertEquals(listOf("id", "via"), empty.map { it.first })
        assertEquals("2f1c7a9e-4b3d-4c2a-9e8f-1a2b3c4d5e6f", empty[0].second)
        val words = ScreenshotRules.fields(id, " 这个排版好看 ", "screenshot")
        assertEquals("text" to "这个排版好看", words.last())
    }

    @Test fun aTargetsAnswerNamesWhatWasKept() {
        val spark = Json.decode("""{"ok":true,"idea":{"id":14,"text":""},"url":"https://spark.example/?idea=14"}""", ScreenshotRules.Answer)
        assertEquals("https://spark.example/?idea=14", spark.url)
        val target = ScreenshotRules.Target("ai-spark/capture-image", "ai-spark", "Spark")
        assertEquals("Spark #14", ScreenshotRules.receipt(spark, target, "Spark"))
        val notes = Json.decode("""{"ok":true,"label":"笔记 #9","url":"https://notes.example/?note=9"}""", ScreenshotRules.Answer)
        assertEquals("笔记 #9", ScreenshotRules.receipt(notes, null, "Spark"))
        assertEquals("Spark", ScreenshotRules.receipt(ScreenshotRules.Answer(), null, "Spark"))
    }

    @Test fun theSpacesTargetsAreListedAndTheLastChoiceKept() {
        val a = Json.decode(
            """{"ok":true,"image":true,"targets":[{"id":"ai-spark/capture-image","app":"ai-spark","capability":"capture-image","title":"Spark","i18n":{"zh":{"title":"灵光一闪"}},"kinds":["image"]},{"id":"david/ai-notes/capture-image","app":"ai-notes","peer":"david","title":"Notes"}]}""",
            ScreenshotRules.Availability,
        )
        val targets = a.targets!!
        assertEquals(listOf("ai-spark/capture-image", "david/ai-notes/capture-image"), targets.map { it.id })
        assertEquals("灵光一闪", targets[0].displayTitle("zh"))
        assertEquals("Spark", targets[0].displayTitle("en"))
        assertEquals(listOf("image"), targets[0].kinds)
        assertEquals("david", targets[1].peer)
        assertEquals("ai-notes", ScreenshotRules.preferred(targets, "david/ai-notes/capture-image")?.app)
        assertEquals("ai-spark", ScreenshotRules.preferred(targets, "gone/x")?.app)
        assertEquals("/api/capture/image?to=david/ai-notes/capture-image", ScreenshotRules.uploadPath(targets[1]))
        assertEquals("/api/capture/image", ScreenshotRules.uploadPath(null))
        // A Space older than the target list says only whether it can keep one.
        val old = Json.decode("""{"ok":true,"image":true,"app":"ai-spark"}""", ScreenshotRules.Availability)
        assertTrue(old.image)
        assertNull(old.targets)
    }
}
