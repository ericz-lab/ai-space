package dev.aispace.android.live

import dev.aispace.android.core.DeviceCredential
import dev.aispace.android.core.PAIRING_CODE
import dev.aispace.android.core.PAIRING_HOST
import dev.aispace.android.core.PairingLink
import dev.aispace.android.core.PairingRefusal
import dev.aispace.android.core.PairingState
import dev.aispace.android.core.WeakNetwork
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.net.SocketTimeoutException
import java.net.URI
import javax.net.ssl.SSLPeerUnverifiedException

@OptIn(ExperimentalCoroutinesApi::class)
class PairingSessionTests {
    private sealed class Step {
        class Say(val status: Int, val body: String) : Step()
        data object LetIn : Step()
        data object Lost : Step()
        data object Untrusted : Step()
    }

    private val number = Step.Say(200, """{"ok":true,"number":"0427"}""")
    private val waiting = Step.Say(200, """{"ok":true,"state":"claimed"}""")
    private val link = PairingLink.parse("https://$PAIRING_HOST/pair#$PAIRING_CODE")

    /** A Space that answers what the test wrote down, one entry for each question. */
    private inner class Scripted(vararg first: Step) : PairingSession.Ask {
        val steps = first.toMutableList()
        val asked = mutableListOf<Triple<String, Map<String, String>, Long>>()

        override suspend fun send(path: String, body: Map<String, String>, end: Long): PairingSession.Reply {
            asked += Triple(path, body, end)
            return when (val s = steps.removeFirstOrNull() ?: Step.Lost) {
                is Step.Say -> PairingSession.Reply(s.status, s.body)
                Step.LetIn -> PairingSession.Reply(200, """{"ok":true,"state":"approved"}""", DeviceCredential.find(
                    listOf("__Host-space_device=1.abc; Path=/; HttpOnly; Secure"), link.space, link.space,
                ))
                Step.Lost -> throw SocketTimeoutException("timeout")
                Step.Untrusted -> throw SSLPeerUnverifiedException("not this host")
            }
        }

        fun session(scope: CoroutineScope) = PairingSession(link, "claim", scope, this).also { it.onCredential = { true } }
    }

    @Test fun allowOnTheComputerLetsThisDeviceIn() = runTest {
        val space = Scripted(number, waiting, waiting, Step.LetIn)
        val s = space.session(this)
        var kept: String? = null
        var shown: PairingState? = null
        s.onCredential = { kept = it.value; shown = s.state.value; true }
        s.start()
        advanceUntilIdle()
        assertEquals(PairingState.Done, s.state.value)
        assertEquals("1.abc", kept)
        assertEquals(PairingState.Allow("0427"), shown)
        assertEquals(listOf("/pair/claim", "/pair/wait", "/pair/wait", "/pair/wait"), space.asked.map { it.first })
        assertEquals(mapOf("code" to PAIRING_CODE, "claim" to "claim"), space.asked[0].second)
        // The code is handed in once and never sent again.
        assertTrue(space.asked.drop(1).all { it.second == mapOf("claim" to "claim") })
    }

    @Test fun aNetworkThatSwallowsAnswersIsTriedAgain() = runTest {
        val space = Scripted(Step.Lost, Step.Lost, number, Step.Lost, Step.Say(502, ""), waiting, Step.Lost, Step.LetIn)
        val s = space.session(this)
        s.start()
        runCurrent()
        assertTrue(s.isRetrying.value)
        advanceUntilIdle()
        assertEquals(PairingState.Done, s.state.value)
        assertFalse(s.isRetrying.value)
        assertEquals(listOf(4_000L, 5_000L, 6_000L), space.asked.take(3).map { it.third })
        // The same claim each time, so an answer that was lost is given again.
        assertEquals(setOf("claim"), space.asked.map { it.second["claim"] }.toSet())
    }

    @Test fun nobodyAnsweringIsSaidAndGoesOnFromThere() = runTest {
        val space = Scripted()
        val s = space.session(this)
        s.start()
        advanceUntilIdle()
        assertEquals(PairingState.Unreachable, s.state.value)
        assertEquals(WeakNetwork.ends.size, space.asked.size)
        space.steps += number
        s.start()
        assertEquals(PairingState.Connecting, s.state.value)
        advanceUntilIdle()
        // With the number there already, only the question whether Allow was clicked is left.
        assertEquals(PairingState.Unreachable, s.state.value)
        val before = space.asked.size
        space.steps += Step.LetIn
        s.wake()
        assertEquals(PairingState.Allow("0427"), s.state.value)
        advanceUntilIdle()
        assertEquals(PairingState.Done, s.state.value)
        assertEquals(listOf("/pair/wait"), space.asked.drop(before).map { it.first })
        // Over is over: another network changes nothing.
        s.wake()
        advanceUntilIdle()
        assertEquals(before + 1, space.asked.size)
    }

    @Test fun theEndsOfAPairing() = runTest {
        for ((steps, state) in listOf(
            listOf(Step.Say(410, "{}")) to PairingState.Expired,
            listOf(Step.Say(404, "nothing")) to PairingState.NotASpace,
            listOf(Step.Untrusted) to PairingState.Untrusted,
            listOf(number, Step.Say(200, """{"ok":true,"state":"refused"}""")) to PairingState.Refused,
            listOf(number, Step.Say(200, """{"ok":true,"state":"expired"}""")) to PairingState.Expired,
            listOf(number, Step.Untrusted) to PairingState.Untrusted,
            // Let in, with no credential in the answer.
            listOf(number, Step.Say(200, """{"ok":true,"state":"approved"}""")) to PairingState.NotKept,
        )) {
            val space = Scripted(*steps.toTypedArray())
            val s = space.session(this)
            s.start()
            advanceUntilIdle()
            assertEquals(state, s.state.value)
            assertTrue(space.steps.isEmpty())
        }
        val s = Scripted(number, Step.LetIn).session(this)
        s.onCredential = { false }
        s.start()
        advanceUntilIdle()
        assertEquals(PairingState.NotKept, s.state.value)
    }

    @Test fun aScannedTextBeginsOnePairingOrSaysWhyNot() = runTest {
        val space = Scripted(number, Step.LetIn)
        var opened: URI? = null
        val keptAt = mutableListOf<URI>()
        val flow = PairingFlow(this, keep = { at, _ -> keptAt += at; true }, onDone = { opened = it }) { PairingSession(it, "claim", this, space) }
        assertFalse(flow.take("https://example.com/"))
        assertEquals(PairingRefusal.Other, flow.refusal.value)
        assertTrue(flow.take("https://$PAIRING_HOST/pair#$PAIRING_CODE"))
        assertNull(flow.refusal.value)
        // The camera sees the same code many times a second.
        val session = flow.session.value
        assertFalse(flow.take("https://$PAIRING_HOST/pair#$PAIRING_CODE"))
        assertTrue(session === flow.session.value)
        advanceUntilIdle()
        assertEquals(link.space, opened)
        assertEquals(listOf(link.space), keptAt)
        assertEquals(2, space.asked.size)
    }

    @Test fun aCancelledPairingAsksNothingMore() = runTest {
        val space = Scripted(number, waiting, waiting, waiting)
        val flow = PairingFlow(this, keep = { _, _ -> true }, onDone = {}) { PairingSession(it, "claim", this, space) }
        flow.take("https://$PAIRING_HOST/pair#$PAIRING_CODE")
        advanceTimeBy(1_600)
        assertNotNull(flow.session.value)
        flow.scanAgain()
        val before = space.asked.size
        advanceUntilIdle()
        assertEquals(before, space.asked.size)
        assertNull(flow.session.value)
    }
}
