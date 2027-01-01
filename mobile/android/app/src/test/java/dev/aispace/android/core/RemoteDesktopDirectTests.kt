package dev.aispace.android.core

import org.json.JSONObject
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** The direct path's rules (docs/desktop.md#the-udp-path), as the iPhone client's DesktopDirectTests has them. */
class RemoteDesktopDirectTests {
    private fun chunk(num: Long, i: Int, n: Int, vararg d: Byte) =
        byteArrayOf((num shr 24).toByte(), (num shr 16).toByte(), (num shr 8).toByte(), num.toByte(), (i shr 8).toByte(), i.toByte(), (n shr 8).toByte(), n.toByte()) + d

    @Test fun chunksComeTogetherAndAGapIsCounted() {
        val c = DeskChunks()
        assertNull(c.push(chunk(1, 0, 2, 1, 2)).frame)
        assertArrayEquals(byteArrayOf(1, 2, 3), c.push(chunk(1, 1, 2, 3)).frame)
        assertNull(c.push(chunk(2, 0, 2, 9)).frame)
        val next = c.push(chunk(4, 0, 1, 4))
        assertArrayEquals(byteArrayOf(4), next.frame)
        assertEquals(2, next.lost)
        // Too late, too short, twice, outside its frame.
        assertNull(c.push(chunk(3, 0, 1, 3)).frame)
        assertNull(c.push(byteArrayOf(1)).frame)
        assertNull(c.push(chunk(5, 0, 2, 5)).frame)
        assertNull(c.push(chunk(5, 0, 2, 5)).frame)
        assertNull(c.push(chunk(6, 1, 1, 6)).frame)
        assertNull(c.push(chunk(6, 0, 0)).frame)
        assertArrayEquals(byteArrayOf(5, 6), c.push(chunk(5, 1, 2, 6)).frame)
        // What came before the first one came on the socket.
        assertEquals(0, DeskChunks().push(chunk(7, 0, 1, 7)).lost)
        val cut = DeskChunks()
        cut.push(chunk(1, 0, 2, 1))
        assertEquals(2, cut.push(chunk(3, 0, 1, 1)).lost)
        // Numbers are unsigned and long frames have many parts.
        assertArrayEquals(byteArrayOf(7), DeskChunks().push(chunk(0xFFFFFFFFL, 0, 1, 7)).frame)
        val many = DeskChunks()
        for (i in 0 until 299) assertNull(many.push(chunk(70_000, i, 300, i.toByte())).frame)
        assertEquals(300, many.push(chunk(70_000, 299, 300, 1)).frame?.size)
    }

    @Test fun theOfferAndWhatCarriesTheFramesAreRead() {
        fun ready(udp: String) = (DeskHostMessage.read("""{"type":"ready","mode":"video"$udp}""") as DeskHostMessage.Ready).direct
        assertEquals(DeskDirectOffer(listOf("stun:hub:3478"), true), ready(""","udp":{"iceServers":[{"urls":"stun:hub:3478"},{"urls":7},3],"input":true}"""))
        assertEquals(DeskDirectOffer(emptyList(), false), ready(""","udp":{}"""))
        assertNull(ready(""))
        assertEquals(DeskHostMessage.Rtc("v=0"), DeskHostMessage.read("""{"type":"rtc","sdp":"v=0"}"""))
        assertNull(DeskHostMessage.read("""{"type":"rtc"}"""))
        assertEquals(DeskHostMessage.Via(true, null), DeskHostMessage.read("""{"type":"via","via":"udp"}"""))
        assertEquals(DeskHostMessage.Via(false, "udp: stalled"), DeskHostMessage.read("""{"type":"via","via":"ws","reason":"udp: stalled"}"""))
        assertEquals("v=0\r\n", JSONObject(DeskSend.rtc("v=0\r\n")).getString("sdp"))
    }

    @Test fun framesGoForwardAndALostKeyframeIsAskedForAgain() {
        val o = DeskFrameOrder()
        assertTrue(o.fresh(7))
        assertFalse(o.fresh(7) || o.fresh(6))
        // Nothing lost: nothing is asked.
        assertFalse(o.asksAgain(key = false, now = 5_000))
        assertTrue(o.lost(10_000))
        assertFalse(o.lost(10_100))
        assertFalse(o.asksAgain(key = false, now = 11_000))
        assertTrue(o.asksAgain(key = false, now = 11_001))
        assertFalse(o.asksAgain(key = false, now = 11_500))
        // Here it is.
        assertFalse(o.asksAgain(key = true, now = 20_000))
        assertFalse(o.asksAgain(key = false, now = 30_000))
        assertTrue(o.lost(30_000))
    }

    @Test fun inputMovesOnlyWhenNothingCanOvertakeAnything() {
        val r = DeskInputRoute()
        assertFalse(r.goesDirect(open = false, holding = false, now = 0))
        r.wentOnSocket(idle = false, now = 0)
        assertFalse(r.goesDirect(open = true, holding = false, now = 1_500))
        // A pointer that only moves puts nothing off.
        r.wentOnSocket(idle = true, now = 1_500)
        assertFalse(r.goesDirect(open = true, holding = true, now = 1_501))
        assertTrue(r.goesDirect(open = true, holding = false, now = 1_501))
        // Once there it stays, also for the release of what was pressed there.
        assertTrue(r.goesDirect(open = true, holding = true, now = 1_502))
        assertFalse(r.goesDirect(open = false, holding = false, now = 9_000))
        // The path refused one: it went on the socket, and the move waits again.
        assertTrue(r.goesDirect(open = true, holding = false, now = 9_000))
        r.wentOnSocket(idle = false, now = 9_000)
        assertFalse(r.goesDirect(open = true, holding = false, now = 9_001))
    }
}
