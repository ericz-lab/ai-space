package dev.aispace.android.web

import dev.aispace.android.core.SpaceState
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.delay
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class RemotePageTests {
    private class Fake : RemotePage.Page {
        val did = mutableListOf<String>()
        /** So many loads bring nothing. */
        var swallow = 0
        /** So many questions of the page bring nothing. */
        var stuck = 0
        var state: SpaceState = SpaceState.Ready
        private var there = false

        override fun open(again: Boolean) { did += if (again) "again" else "open"; there = swallow-- <= 0 }
        override fun halt() { did += "halt" }
        override suspend fun isThere() = there
        override suspend fun answers(): Boolean { delay(100); return stuck-- <= 0 }
        override fun wake() { did += "wake" }
        override suspend fun freeConnections() { did += "free"; delay(2_500) }
        override suspend fun probe(): SpaceState { delay(50); return state }
        override fun arrived() { did += "arrived" }
        override fun gaveUp() { did += "gaveUp" }
        override fun ended(state: SpaceState) { did += "ended $state" }
    }

    private fun TestScope.way(page: Fake) = RemotePage(this, page) { testScheduler.currentTime }

    @Test fun aPageThatComesIsLeftAlone() = runTest {
        val page = Fake()
        way(page).load()
        advanceUntilIdle()
        assertEquals(listOf("open", "arrived"), page.did)
    }

    @Test fun aSwallowedPageIsAskedForOverANewConnection() = runTest {
        val page = Fake().apply { swallow = 2 }
        val way = way(page)
        way.load()
        advanceTimeBy(5_600)
        assertTrue(way.isRetrying.value && way.isLoading)
        advanceUntilIdle()
        assertEquals(listOf("open", "halt", "free", "again", "halt", "free", "again", "arrived"), page.did)
        assertFalse(way.isRetrying.value || way.isLoading)
    }

    @Test fun aLoadThatFailsAtOnceIsNotWaitedFor() = runTest {
        val page = Fake().apply { swallow = 1 }
        val way = way(page)
        way.load()
        runCurrent()
        way.lost()
        advanceUntilIdle()
        // One look, the way cleared, the next try and its first look.
        assertTrue(testScheduler.currentTime < 4_000)
        assertEquals("arrived", page.did.last())
    }

    @Test fun nobodyAnsweringIsSaidAndTriedOnByItself() = runTest {
        val page = Fake().apply { swallow = 9; state = SpaceState.Unreachable("") }
        way(page).load()
        advanceUntilIdle()
        assertEquals(1, page.did.count { it == "gaveUp" })
        assertEquals("arrived", page.did.last())
        assertEquals(9, page.did.count { it == "again" })
    }

    @Test fun aRemovedDeviceEndsTheTries() = runTest {
        val page = Fake().apply { swallow = 99; state = SpaceState.Unpaired }
        val way = way(page)
        way.load()
        advanceUntilIdle()
        assertEquals("ended ${SpaceState.Unpaired}", page.did.last())
        assertFalse(way.isLoading)
    }

    @Test fun comingBackToAPageThatWorksTouchesNothing() = runTest {
        val page = Fake()
        way(page).cameBack(hasPage = true)
        advanceUntilIdle()
        assertEquals(listOf("free"), page.did)
    }

    @Test fun whatAPageStillWaitsForIsGivenUpAndThePageStays() = runTest {
        val page = Fake().apply { stuck = 1 }
        val way = way(page)
        way.cameBack(hasPage = true)
        advanceTimeBy(2_700)
        assertTrue(way.isRetrying.value)
        advanceUntilIdle()
        assertEquals(listOf("free", "halt", "free", "wake", "wake"), page.did)
        assertFalse(way.isRetrying.value)
    }

    @Test fun aPageThatCannotBeHelpedComesAgain() = runTest {
        val page = Fake().apply { stuck = 99 }
        way(page).cameBack(hasPage = true)
        advanceUntilIdle()
        assertEquals(listOf("open", "arrived"), page.did.takeLast(2))
        assertEquals(1, page.did.count { it == "open" })
    }

    @Test fun withoutANetworkThePageIsLeftUntilThereIsOne() = runTest {
        val page = Fake().apply { stuck = 5; state = SpaceState.Unreachable("") }
        val way = way(page)
        way.cameBack(hasPage = true)
        advanceTimeBy(6_000)
        assertTrue(way.isRetrying.value)
        page.state = SpaceState.Ready
        page.stuck = 0
        advanceUntilIdle()
        // Nothing of the page was given up: only told that the network is there.
        assertEquals(listOf("free", "wake"), page.did)
    }

    @Test fun aRemovedDeviceIsSeenOnComingBack() = runTest {
        val page = Fake().apply { stuck = 99; state = SpaceState.Unpaired }
        way(page).cameBack(hasPage = true)
        advanceUntilIdle()
        assertEquals("ended ${SpaceState.Unpaired}", page.did.last())
    }
}
