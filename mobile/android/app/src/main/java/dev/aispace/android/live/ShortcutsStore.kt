package dev.aispace.android.live

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import dev.aispace.android.core.Hub
import dev.aispace.android.core.ShortcutAction
import dev.aispace.android.core.ShortcutRun
import dev.aispace.android.core.ShortcutRules
import dev.aispace.android.core.SpaceApi
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.delay

/**
 * The Shortcuts page (src/web/Shortcuts.tsx, docs/shortcuts.md#user-experience): the action
 * catalogue and the recent runs. A run started here or in the command box keeps going on the Space
 * when the page closes; it is listed here with its state and result when the page comes back.
 */
class ShortcutsStore(api: SpaceApi, scope: CoroutineScope) : HubStore(api, scope) {
    var actions by mutableStateOf<List<ShortcutAction>>(emptyList())
        private set
    var runs by mutableStateOf<List<ShortcutRun>>(emptyList())
        private set

    override suspend fun load() {
        actions = Hub.rows("actions", api.text("/api/shortcuts/actions"), ShortcutAction)
        loadRuns()
    }

    /** The newest 30 runs; a failure keeps the list on show. */
    suspend fun loadRuns() {
        try {
            runs = Hub.rows("runs", api.text("/api/shortcuts/runs?limit=30"), ShortcutRun)
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
            // The catalogue's own read says when the Space cannot be reached.
        }
    }

    /** A run's new state, from a form or a card following it, in the list at once. */
    fun update(run: ShortcutRun) {
        runs = if (runs.any { it.id == run.id }) runs.map { if (it.id == run.id) run else it } else listOf(run) + runs
    }

    fun action(run: ShortcutRun): ShortcutAction? = ShortcutRules.actionOf(run, actions)

    /** Reads the runs while the page is shown: every 2 s while one runs, every 15 s otherwise. */
    suspend fun follow() {
        while (true) {
            delay(ShortcutRules.pollDelay(runs))
            loadRuns()
        }
    }
}
