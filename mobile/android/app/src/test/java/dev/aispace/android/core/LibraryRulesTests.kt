package dev.aispace.android.core

import org.junit.Assert.*
import org.junit.Test

/** The library's kind filter, an agent tile's ring, and the screen editor's drag. */
class LibraryRulesTests {
    @Test fun theChipsCountEachKindAndThePanelsOwnTilesAsApps() {
        val counts = LibraryKind.counts(listOf(EntryKind.app, EntryKind.builtin, EntryKind.agent, EntryKind.widget, EntryKind.widget))
        assertEquals(5, counts[LibraryKind.all])
        assertEquals(2, counts[LibraryKind.app])
        assertEquals(1, counts[LibraryKind.agent])
        assertEquals(2, counts[LibraryKind.widget])
        assertEquals(0, LibraryKind.counts(emptyList())[LibraryKind.agent])
        assertTrue(LibraryKind.app.admits(EntryKind.builtin))
        assertFalse(LibraryKind.app.admits(EntryKind.agent))
        assertTrue(LibraryKind.all.admits(EntryKind.widget))
    }

    @Test fun theMoodsAgentsAreRead() {
        val states = AgentRings.parse("""{"ok":true,"state":"working","agents":{"space/assistant":"working","todo/coder":"waiting","x/y":"asleep"},"counts":{}}""")
        assertEquals(mapOf("space/assistant" to AgentRing.working, "todo/coder" to AgentRing.waiting), states)
        // An older Space without the field, a refusal, or not JSON: no rings.
        assertTrue(AgentRings.parse("""{"ok":true,"state":"idle"}""").isEmpty())
        assertTrue(AgentRings.parse("""{"ok":false,"agents":{"a/b":"working"}}""").isEmpty())
        assertTrue(AgentRings.parse("<html>").isEmpty())
    }

    @Test fun aRingIsThisMachinesAgentsOnly() {
        val states = mapOf("todo/coder" to AgentRing.waiting)
        val agent = CatalogueEntry(kind = EntryKind.agent, ref = "todo/coder", title = "Coder", reach = Reach.up)
        assertEquals(AgentRing.waiting, AgentRings.of(states, agent))
        assertNull(AgentRings.of(states, agent.copy(peer = "david")))
        assertNull(AgentRings.of(states, agent.copy(kind = EntryKind.app)))
        assertNull(AgentRings.of(states, agent.copy(ref = "todo/planner")))
    }

    @Test fun aDraggedRowLandsPastTheMiddleOfEachRowItCrosses() {
        val sizes = List(5) { 56f }
        assertEquals(1, ScreenOrder.target(1, 27f, sizes))
        assertEquals(2, ScreenOrder.target(1, 29f, sizes))
        assertEquals(3, ScreenOrder.target(1, 56f + 29f, sizes))
        assertEquals(4, ScreenOrder.target(1, 9999f, sizes))
        assertEquals(0, ScreenOrder.target(1, -29f, sizes))
        assertEquals(0, ScreenOrder.target(0, -100f, sizes))
        // Rows of other sizes: the middle of the one crossed counts.
        assertEquals(1, ScreenOrder.target(0, 41f, listOf(56f, 80f, 56f)))
        assertEquals(0, ScreenOrder.target(0, 39f, listOf(56f, 80f, 56f)))
    }

    @Test fun aMovedItemTakesItsNewPlace() {
        assertEquals(listOf("b", "c", "a"), ScreenOrder.move(listOf("a", "b", "c"), 0, 2))
        assertEquals(listOf("c", "a", "b"), ScreenOrder.move(listOf("a", "b", "c"), 2, 0))
        assertEquals(listOf("a", "b"), ScreenOrder.move(listOf("a", "b"), 0, 5))
    }
}
