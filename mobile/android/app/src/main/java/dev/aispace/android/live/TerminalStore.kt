package dev.aispace.android.live

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import dev.aispace.android.core.SpaceApi
import dev.aispace.android.core.TerminalKept
import dev.aispace.android.core.TerminalKeptTab
import dev.aispace.android.core.TerminalMachine
import dev.aispace.android.core.TerminalRoute
import dev.aispace.android.core.TerminalStatus
import dev.aispace.android.core.TerminalTabRules
import dev.aispace.android.core.TextFiles
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.launch
import java.io.File
import java.io.IOException
import java.net.URI
import java.util.UUID

/**
 * The Space's terminal on this phone: where a shell can open, the sessions open here with
 * their tabs, and the passphrases typed for them. Kept while the app runs (by the app model, in
 * its scope), so leaving the page keeps the sessions and their scrollback. What is written down is the
 * key of each open session, so its shell is found again when the system ended the app in the background:
 * no output, no passphrase.
 *
 * @param shelf where the keys are kept ([AppPaths.terminals]); null remembers nothing.
 */
class TerminalStore(api: SpaceApi, scope: CoroutineScope, private val shelf: File? = null) : HubStore(api, scope) {
    /** A machine waiting for its passphrase, with what the Space said about the last one. */
    data class Ask(
        val machine: TerminalMachine,
        val message: String? = null,
        /** The closed tab the new session takes the place of. */
        val replacing: UUID? = null,
        /** The tab whose shell waits to be taken up again. */
        val waiting: UUID? = null,
    ) {
        val id: String get() = machine.id
    }

    var status by mutableStateOf<TerminalStatus?>(null)
        private set
    var tabs by mutableStateOf<List<TerminalTab>>(emptyList())
        private set
    var current by mutableStateOf<UUID?>(null)
    var asking by mutableStateOf<Ask?>(null)

    /** What is being typed for it; view state lives here, as on the other pages. */
    var passphraseDraft by mutableStateOf("")
    var showingRecent by mutableStateOf(false)

    /** The open tab whose end is being asked about. */
    var confirmingEnd by mutableStateOf<UUID?>(null)
    var openLink: (URI) -> Unit = {}

    /** By machine, in memory only, as the panel's page keeps it for a page load. */
    private val passphrases = HashMap<String, String>()
    private val counters = HashMap<String, Int>()

    init {
        val kept = shelf?.let { TerminalKeptTab.read(TextFiles.read(it)) } ?: emptyList()
        tabs = kept.map { tab(TerminalMachine(it.machine, it.peer), it.title, it.kept) }
        current = tabs.lastOrNull()?.id
    }

    val machines: List<TerminalMachine> get() = status?.machines ?: emptyList()
    val currentTab: TerminalTab? get() = tabs.firstOrNull { it.id == current }

    /** Every shell looks at its connection again: the app is back, or the network changed. */
    fun wake() = tabs.forEach { it.session.wake() }

    /** The app is out of sight: no shell's connection is asked about or made again until [wake]. */
    fun rest() = tabs.forEach { it.session.rest() }

    override suspend fun load() {
        status = api.get(TerminalRoute.status, TerminalStatus)
    }

    /**
     * A new shell on that machine, after its passphrase when the Space says it wants one. With
     * [replacing], it takes that tab's place in the strip.
     */
    fun open(machine: TerminalMachine, replacing: UUID? = null) {
        if (machine.peer == null && status?.passphrase == true && passphrases[machine.id] == null) {
            asking = Ask(machine, replacing = replacing)
            return
        }
        var n = counters[machine.id] ?: 0
        do n++ while (tabs.any { it.title == "${machine.name} #$n" })
        counters[machine.id] = n
        val tab = tab(machine, "${machine.name} #$n", kept = null)
        if (replacing != null) tabs.firstOrNull { it.id == replacing }?.session?.close()
        tabs = TerminalTabRules.place(tab, replacing, tabs) { it.id }
        current = tab.id
    }

    private fun tab(machine: TerminalMachine, title: String, kept: TerminalKept?): TerminalTab {
        val session = TerminalSession(api.base, machine, SpaceTerminalTransport(api), scope, kept)
        val tab = TerminalTab(title, session) { url -> openLink(url) }
        session.passphrase = { passphrases[machine.id] }
        session.onPassphrase = { message ->
            passphrases.remove(machine.id)
            if (session.state == TerminalSession.State.lost) {
                asking = Ask(machine, message, waiting = tab.id)
            } else {
                // The tab never had a shell; the next try is a new one.
                remove(tab)
                asking = Ask(machine, message)
            }
        }
        session.onKept = { remember() }
        session.onClosed = { scope.launch { refresh() } }
        return tab
    }

    private fun remember() {
        val shelf = shelf ?: return
        val list = tabs.mapNotNull { tab -> tab.session.kept?.let { TerminalKeptTab(it, tab.session.machine.name, tab.session.machine.peer, tab.title) } }
        if (list.isEmpty()) return forget(shelf)
        try {
            TextFiles.writeAtomically(shelf, TerminalKeptTab.write(list))
        } catch (_: IOException) {
            // No room: a shell ends with the app then, and an old key left there would name one that is gone.
            forget(shelf)
        }
    }

    /** A closed tab's machine again, in the same place in the strip. */
    fun reopen(tab: TerminalTab) {
        val machine = machines.firstOrNull { it.id == tab.session.machine.id } ?: tab.session.machine
        open(machine, replacing = tab.id)
    }

    fun submit(ask: Ask) {
        val machine = ask.machine
        val passphrase = passphraseDraft
        passphraseDraft = ""
        asking = null
        if (passphrase.isEmpty()) return
        passphrases[machine.id] = passphrase
        tabs.firstOrNull { it.id == ask.waiting }?.let { return it.session.wake() }
        open(machine, ask.replacing)
    }

    /** The tab's close button: an open session is asked about first, a closed one goes at once. */
    fun requestEnd(tab: TerminalTab) {
        if (TerminalTabRules.asksBeforeEnding(closed = tab.session.state == TerminalSession.State.closed)) {
            confirmingEnd = tab.id
        } else {
            close(tab)
        }
    }

    /** Closes the tab; its shell is hung up by the Space. */
    fun close(tab: TerminalTab) {
        tab.session.close()
        remove(tab)
    }

    /** Every session of this Space ends: it was signed out of, or removed. */
    fun closeAll() {
        val all = tabs
        tabs = emptyList()
        current = null
        passphrases.clear()
        asking = null
        confirmingEnd = null
        for (tab in all) tab.session.close()
        shelf?.let { forget(it) }
    }

    private fun remove(tab: TerminalTab) {
        val list = tabs
        val i = list.indexOfFirst { it.id == tab.id }
        if (i < 0) return
        val next = list.toMutableList().also { it.removeAt(i) }
        tabs = next
        if (current == tab.id) current = if (i in next.indices) next[i].id else next.lastOrNull()?.id
    }

    companion object {
        /** A Space signed out of or removed: its keys go, also when its terminal was not opened in this launch. */
        fun forget(shelf: File) {
            shelf.delete()
            // What a write that was cut short left beside it.
            shelf.parentFile?.listFiles { f -> f.name.startsWith(".${shelf.name}.") }?.forEach { it.delete() }
        }
    }
}
