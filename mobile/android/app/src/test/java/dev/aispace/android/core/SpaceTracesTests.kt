package dev.aispace.android.core

import org.junit.Assert.assertEquals
import org.junit.Test
import java.util.UUID

class SpaceTracesTests {
    @Test fun aRemovedSpaceLeavesNoPreference() {
        val id = UUID.randomUUID()
        val other = UUID.randomUUID()
        val its = listOf("shell:$id", "shellGround:$id", "desktopPrefs.$id", "${StoreRules.WELCOME_KEY}.$id", "chat:$id:model:/api/agents/a", "chat-machine:$id:agent:a")
        val kept = listOf("theme", "appearance", "shell:$other", "chat:$other:model", "desktopPrefs.$other")
        assertEquals(its.toSet(), SpaceTraces.of(id, its + kept).toSet())
        assertEquals(emptyList<String>(), SpaceTraces.of(id, kept))
    }
}
