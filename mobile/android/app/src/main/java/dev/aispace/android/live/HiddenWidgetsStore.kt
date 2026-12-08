package dev.aispace.android.live

import dev.aispace.android.core.HiddenWidgets
import dev.aispace.android.core.SpaceApi
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import java.nio.charset.StandardCharsets

/**
 * The widgets removed from the panel, read when Settings comes up, and the one change Settings makes
 * to them: show them all again (core/HiddenWidgets.kt). Nothing is kept between visits.
 */
class HiddenWidgetsStore(private val api: SpaceApi) {
    private val idsState = MutableStateFlow<List<String>>(emptyList())
    val ids: StateFlow<List<String>> = idsState.asStateFlow()

    suspend fun refresh() {
        try {
            idsState.value = HiddenWidgets.decode(String(api.data("/api/widgets"), StandardCharsets.UTF_8))
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            // Signed out or offline: what was shown is no longer known.
            idsState.value = emptyList()
        }
    }

    /** Shows every removed widget again; true when the Space took it. The row goes at once, as on the panel. */
    suspend fun showAgain(): Boolean {
        val ids = idsState.value
        if (ids.isEmpty()) return true
        idsState.value = emptyList()
        return try {
            api.send("PUT", "/api/panel/layout", HiddenWidgets.showAgain(ids))
            true
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            idsState.value = ids
            false
        }
    }
}
