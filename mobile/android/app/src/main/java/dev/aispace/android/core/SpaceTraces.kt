package dev.aispace.android.core

import java.util.UUID

/** What the app's preferences hold of one saved Space, so that a removed one leaves nothing. */
object SpaceTraces {
    private val prefixes = listOf("chat:", "chat-machine:")
    private val names = listOf("shell:", "shellGround:", "desktopPrefs.", "${StoreRules.WELCOME_KEY}.")

    /** The keys among [keys] that are the Space's. */
    fun of(id: UUID, keys: Collection<String>): List<String> =
        keys.filter { key -> names.any { key == "$it$id" } || prefixes.any { key.startsWith("$it$id:") } }
}
