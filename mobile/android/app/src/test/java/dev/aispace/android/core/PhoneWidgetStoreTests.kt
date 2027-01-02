package dev.aispace.android.core

import org.junit.Assert.*
import org.junit.Test
import java.nio.file.Files
import java.time.Instant
import java.util.UUID

/** What the widgets of the home screen leave on the phone, and that it goes with them. */
class PhoneWidgetStoreTests {
    private val dir = Files.createTempDirectory("aispace-phone-widgets").toFile()
    private val a = UUID.randomUUID()
    private val b = UUID.randomUUID()
    private val kept = KeptWidget("""{"id":"todo/a","app":"todo","name":"a","title":"A"}""", Instant.ofEpochSecond(1_790_000_000))

    private fun file(space: UUID) = java.io.File(dir, "$space".uppercase() + ".json")

    @Test fun placesAndContentOutliveTheProcess() {
        val s = PhoneWidgetStore(dir)
        s.place(4, WidgetPlacement(a, "todo/a"))
        s.change(a) { it.copy(kept = mapOf("todo/a" to kept)) }
        val again = PhoneWidgetStore(dir)
        assertEquals(mapOf(4 to WidgetPlacement(a, "todo/a")), again.placements)
        assertEquals("A", again.known(a)?.kept?.get("todo/a")?.widget?.title)
    }

    @Test fun aWidgetTakenOffTheHomeScreenTakesItsContentWithIt() {
        val s = PhoneWidgetStore(dir)
        s.place(4, WidgetPlacement(a, "todo/a"))
        s.place(5, WidgetPlacement(a, "todo/b"))
        s.place(6, WidgetPlacement(b, "todo/a"))
        s.change(a) { it.copy(kept = mapOf("todo/a" to kept, "todo/b" to kept)) }
        s.change(b) { it.copy(kept = mapOf("todo/a" to kept)) }
        s.remove(listOf(4))
        assertEquals(setOf("todo/b"), PhoneWidgetStore(dir).known(a)?.kept?.keys)
        s.remove(listOf(5))
        assertFalse(file(a).exists())
        assertTrue(file(b).exists())
        s.keep(emptyList())
        assertFalse(file(b).exists())
        assertTrue(PhoneWidgetStore(dir).isEmpty)
    }

    @Test fun twoOfTheSameWidgetKeepItUntilBothAreGone() {
        val s = PhoneWidgetStore(dir)
        s.place(4, WidgetPlacement(a, "todo/a"))
        s.place(5, WidgetPlacement(a, "todo/a"))
        s.change(a) { it.copy(kept = mapOf("todo/a" to kept)) }
        s.remove(listOf(4))
        assertEquals(setOf("todo/a"), s.known(a)?.kept?.keys)
    }

    @Test fun anotherChoiceDropsWhatTheFirstShowed() {
        val s = PhoneWidgetStore(dir)
        s.place(4, WidgetPlacement(a, "todo/a"))
        s.change(a) { it.copy(kept = mapOf("todo/a" to kept)) }
        s.place(4, WidgetPlacement(b, "todo/c"))
        assertFalse(file(a).exists())
    }

    @Test fun aSpaceWithoutAWidgetLeavesNothing() {
        val s = PhoneWidgetStore(dir)
        assertNull(s.change(a) { it.copy(kept = mapOf("todo/a" to kept)) })
        assertFalse(file(a).exists())
    }

    @Test fun aSpaceForgottenKeepsThePlaceOnly() {
        val s = PhoneWidgetStore(dir)
        s.place(4, WidgetPlacement(a, "todo/a"))
        s.change(a) { it.copy(kept = mapOf("todo/a" to kept)) }
        s.forget(a)
        assertFalse(file(a).exists())
        assertEquals(1, s.placements.size)
    }

    @Test fun filesThatCannotBeReadAreNone() {
        java.io.File(dir, "placed.json").writeText("""{"x":{"space":"$a","widget":"w"},"4":{"space":"no","widget":"w"},"5":{"space":"$a"},"6":{"space":"$a","widget":"w"}}""")
        file(a).writeText("{")
        val s = PhoneWidgetStore(dir)
        assertEquals(setOf(6), s.placements.keys)
        assertNull(s.known(a))
    }
}
