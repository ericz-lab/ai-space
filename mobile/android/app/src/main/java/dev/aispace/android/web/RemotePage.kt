package dev.aispace.android.web

import dev.aispace.android.core.PageTries
import dev.aispace.android.core.SpaceState
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch

/**
 * Brings a page of a paired Space over a network that swallows answers, and keeps it working after the app
 * was away or the network changed (docs/remote.md#the-android-client). A load that brings nothing is given up
 * and asked for again over a new connection. A page that is there stays: only when the app gets an answer and
 * the page gets none, what the page still waits for is given up, with its dead connections. Main thread only.
 */
internal class RemotePage(private val scope: CoroutineScope, private val page: Page, private val now: () -> Long) {
    /** What it needs of the web view and of the Space. */
    interface Page {
        /** Asks for the page: [again] when a try before it brought nothing. */
        fun open(again: Boolean)
        /** Gives up what the page is waiting for; what is on show stays. */
        fun halt()
        /** Whether this load brought something to look at. */
        suspend fun isThere(): Boolean
        /** Whether a small question the page itself asks is answered in time. */
        suspend fun answers(): Boolean
        /** Tells the page that the network is there, so its live streams open again. */
        fun wake()
        /** Gets dead connections out of WebView's way ([OldConnections]). */
        suspend fun freeConnections()
        /** Asks the Space natively, over a new connection. */
        suspend fun probe(): SpaceState
        fun arrived()
        /** So many tries brought nothing. It goes on trying, less often. */
        fun gaveUp()
        /** The Space's word that is not about the network: this device is not let in, or it is another's certificate. */
        fun ended(state: SpaceState)
    }

    private val retrying = MutableStateFlow(false)
    /** Nothing came back, and it is tried again. */
    val isRetrying: StateFlow<Boolean> = retrying.asStateFlow()

    private var work: Job? = null
    private var tries: PageTries? = null
    private var failed = false

    /** Whether a load is under way (and not only the page that is there looked after). */
    val isLoading: Boolean get() = tries != null

    fun load() {
        stop()
        work = scope.launch { bring() }
    }

    /** Something of the page came. */
    fun hear() { tries?.hear(now()) }

    /** The load failed at once; a page that failed later, by a link of its own, is asked for again as well. */
    fun lost() {
        if (tries == null) load() else failed = true
    }

    fun stop() {
        work?.cancel()
        work = null
        tries = null
        failed = false
        retrying.value = false
    }

    /** Back in front, or on another network. A load under way starts again; a page that is there is looked after. */
    fun cameBack(hasPage: Boolean) {
        if (!hasPage || isLoading) return load()
        work?.cancel()
        work = scope.launch { lookAfter() }
    }

    private suspend fun bring() {
        var round = 0
        while (true) {
            val t = PageTries(now())
            tries = t
            failed = false
            page.open(again = round > 0)
            while (true) {
                delay(LOOK)
                if (!failed && page.isThere()) {
                    tries = null
                    retrying.value = false
                    return page.arrived()
                }
                val verdict = if (failed) t.over(now()) else t.look(now())
                if (verdict is PageTries.Verdict.Wait) continue
                if (verdict !is PageTries.Verdict.Again) break
                failed = false
                retrying.value = true
                page.halt()
                coroutineScope {
                    launch { page.freeConnections() }
                    delay(verdict.after)
                }
                // What the last try still had to say came while it was cleared away.
                failed = false
                t.opened(now())
                page.open(again = true)
            }
            page.halt()
            // Why nothing comes may be a word of the Space's that the page cannot tell.
            val state = page.probe()
            if (state is SpaceState.Unpaired || state is SpaceState.Untrusted) return finish(state)
            page.gaveUp()
            delay(PAUSES[minOf(round, PAUSES.size - 1)])
            round += 1
            page.freeConnections()
        }
    }

    private suspend fun lookAfter() {
        page.freeConnections()
        var stuck = 0
        var asked = 0
        while (true) {
            val (answered, state) = coroutineScope {
                val answered = async { page.answers() }
                page.probe().let { state -> answered.await() to state }
            }
            if (state is SpaceState.Unpaired || state is SpaceState.Untrusted) return finish(state)
            if (answered) {
                if (asked > 0) page.wake()
                retrying.value = false
                return
            }
            retrying.value = true
            if (state !is SpaceState.Unreachable) {
                // The network is there, and the page still waits on connections that are not.
                stuck += 1
                if (stuck > 3) return bring()
                page.halt()
                page.freeConnections()
                page.wake()
            }
            delay(PAUSES_BACK[minOf(asked, PAUSES_BACK.size - 1)])
            asked += 1
        }
    }

    private fun finish(state: SpaceState) {
        tries = null
        retrying.value = false
        page.ended(state)
    }

    companion object {
        private const val LOOK = 500L
        /** After a whole row of tries that brought nothing, before the next row. */
        private val PAUSES = longArrayOf(5_000, 10_000, 20_000, 30_000)
        private val PAUSES_BACK = longArrayOf(500, 1_000, 2_000, 4_000, 8_000, 15_000)
    }
}
