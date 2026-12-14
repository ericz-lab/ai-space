package dev.aispace.android.live

import dev.aispace.android.core.AgentRing
import dev.aispace.android.core.AgentRings
import dev.aispace.android.core.SpaceApi
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow

/**
 * Each agent's state for its tile's ring (docs/panel.md#agent-state): `agents` of `GET /api/pets/mood`,
 * read every [AgentRings.EVERY_MS] while a screen holding an agent is on show and the app in front
 * ([follow] runs in that screen's effect). A Space that cannot be read, or an older one without the
 * field, shows no rings.
 */
class AgentStates(private val api: SpaceApi) {
    private val state = MutableStateFlow<Map<String, AgentRing>>(emptyMap())
    val states: StateFlow<Map<String, AgentRing>> = state.asStateFlow()

    suspend fun read() {
        state.value = try {
            AgentRings.parse(api.text("/api/pets/mood"))
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            emptyMap()
        }
    }

    /** Reads now and then every few seconds, until the caller's coroutine ends. */
    suspend fun follow(every: Long = AgentRings.EVERY_MS) {
        while (true) {
            read()
            delay(every)
        }
    }
}
