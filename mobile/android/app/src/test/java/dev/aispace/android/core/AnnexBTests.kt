package dev.aispace.android.core

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** The SPS and PPS below are what x264 (through ffmpeg) writes for the sizes named. */
class AnnexBTests {
    private fun hex(s: String): ByteArray = s.chunked(2).map { it.toInt(16).toByte() }.toByteArray()

    private val sps720 = hex("6742c01fd9005005bb011000000300100000030020f1832480")
    private val sps1080 = hex("6742c028d900780227e5c044000003000400000300083c60c920")
    private val spsRetina = hex("67640032acd9402d00e3f97011000003000100000300020f183196")
    private val pps = hex("68cb83cb20")

    private val start4 = byteArrayOf(0, 0, 0, 1)
    private val start3 = byteArrayOf(0, 0, 1)

    /** An access unit as the host sends a keyframe: SPS, PPS, then an IDR slice. */
    private fun keyframe(sps: ByteArray) = start4 + sps + start4 + pps + start3 + byteArrayOf(0x65, 0x88.toByte(), 0x84.toByte(), 0x00, 0x21)

    @Test fun splitsAnAccessUnitIntoItsNalUnits() {
        val units = AnnexB.units(keyframe(sps720))
        assertEquals(listOf(7, 8, 5), units.map { it.type })
        assertArrayEquals(sps720, units[0].data)
        assertArrayEquals(pps, units[1].data)
        // A delta frame has one slice and no parameter sets.
        assertEquals(listOf(1), AnnexB.units(start4 + byteArrayOf(0x41, 0x9a.toByte(), 0x00, 0x10)).map { it.type })
        assertTrue(AnnexB.units(ByteArray(0)).isEmpty())
    }

    @Test fun findsKeyframes() {
        assertTrue(AnnexB.isKeyframe(keyframe(sps720)))
        assertFalse(AnnexB.isKeyframe(start4 + byteArrayOf(0x41, 0x9a.toByte())))
    }

    @Test fun readsTheCodecStringAsTheViewerDoes() {
        // protocol.ts codecFromAnnexB: avc1 + profile, constraints and level of the SPS, upper case.
        assertEquals("avc1.42C01F", AnnexB.codec(keyframe(sps720)))
        assertEquals("avc1.42C028", AnnexB.codec(keyframe(sps1080)))
        assertEquals("avc1.640032", AnnexB.codec(keyframe(spsRetina)))
        assertNull(AnnexB.codec(start4 + byteArrayOf(0x41, 0x9a.toByte())))
    }

    @Test fun readsThePictureSizeFromTheSps() {
        assertEquals(Sps(66, 0xc0, 31, 1280, 720), Sps.parse(sps720))
        // 1080 lines are coded as 1088 and cropped.
        assertEquals(1920 to 1080, Sps.parse(sps1080)!!.let { it.width to it.height })
        // High profile: chroma format and bit depths come before the size.
        assertEquals(Sps(100, 0, 50, 2880, 1800), Sps.parse(spsRetina))
        assertNull(Sps.parse(pps))
        assertNull(Sps.parse(sps720.copyOfRange(0, 6)))
    }

    @Test fun configuresADecoderFromAKeyframe() {
        val c = AnnexB.config(keyframe(sps1080))
        assertNotNull(c)
        assertArrayEquals(start4 + sps1080, c!!.csd0)
        assertArrayEquals(start4 + pps, c.csd1)
        assertEquals(1920, c.size.width)
        assertTrue(c.same(AnnexB.config(keyframe(sps1080))))
        // A new SPS (a source switch to another size) asks for a new decoder.
        assertFalse(c.same(AnnexB.config(keyframe(sps720))))
        assertNull(AnnexB.config(start4 + sps720 + start3 + byteArrayOf(0x65, 0x00)))
    }

    @Test fun takesOutEmulationPrevention() {
        assertArrayEquals(hex("0000010000"), AnnexB.unescape(hex("000003010000")))
        assertArrayEquals(hex("00000300"), AnnexB.unescape(hex("0000030300")))
    }

    /** A baseline SPS written bit by bit with the given coded counts ([ue] values as Long, up to 32 bits of code). */
    private fun baselineSps(widthMbsMinus1: Long, heightUnitsMinus1: Long): ByteArray {
        val bits = StringBuilder()
        fun u(v: Long, n: Int) { for (i in n - 1 downTo 0) bits.append(if ((v ushr i) and 1L == 1L) '1' else '0') }
        fun ue(v: Long) {
            val code = v + 1
            val len = 64 - java.lang.Long.numberOfLeadingZeros(code)
            repeat(len - 1) { bits.append('0') }
            u(code, len)
        }
        u(66, 8); u(0, 8); u(31, 8)
        ue(0) // sps id
        ue(0) // log2_max_frame_num_minus4
        ue(2) // pic_order_cnt_type
        ue(1) // max_num_ref_frames
        u(0, 1) // gaps
        ue(widthMbsMinus1)
        ue(heightUnitsMinus1)
        u(1, 1) // frame_mbs_only
        u(1, 1) // direct_8x8
        u(0, 1) // no cropping
        u(1, 1) // rbsp stop bit
        while (bits.length % 8 != 0) bits.append('0')
        val raw = bits.chunked(8).map { it.toInt(2) }
        // Emulation prevention, as an encoder writes it.
        val out = arrayListOf(0x67)
        var zeros = 0
        for (b in raw) {
            if (zeros >= 2 && b <= 3) { out.add(3); zeros = 0 }
            out.add(b)
            zeros = if (b == 0) zeros + 1 else 0
        }
        return out.map { it.toByte() }.toByteArray()
    }

    @Test fun anSpsPastTheSizeCapsOrWithAnOverflowingCodeIsRefused() {
        assertEquals(Sps(66, 0, 31, 1024, 768), Sps.parse(baselineSps(63, 47)))
        // 16384 a side is the cap; 16400 is past it.
        assertEquals(16384, Sps.parse(baselineSps(1023, 1))!!.width)
        assertNull(Sps.parse(baselineSps(1024, 1)))
        // 8192 x 8192 is 67 MP, past 64 MP.
        assertNull(Sps.parse(baselineSps(511, 511)))
        // A count near Int.MAX_VALUE would overflow width * 16 into a small or negative size.
        assertNull(Sps.parse(baselineSps(Int.MAX_VALUE - 1L, 1)))
        assertNull(Sps.parse(baselineSps(268_435_456, 1)))
        // A 32-bit code (2^32 - 2) does not fit an Int: refused, not wrapped.
        assertNull(Sps.parse(baselineSps((1L shl 32) - 2, 1)))
    }

    @Test fun picturesAndTheDecodersBufferAreCapped() {
        assertTrue(DeskRules.pictureFits(1920, 1080))
        assertTrue(DeskRules.pictureFits(16384, 3906))
        assertFalse(DeskRules.pictureFits(16385, 10))
        assertFalse(DeskRules.pictureFits(8192, 8192))
        assertFalse(DeskRules.pictureFits(0, 10))
        assertFalse(DeskRules.pictureFits(-1, -1))
        assertEquals(1 shl 20, DeskRules.maxInputSize(640, 400))
        assertEquals(1920 * 1080, DeskRules.maxInputSize(1920, 1080))
        assertEquals(16 shl 20, DeskRules.maxInputSize(16384, 16384))
    }
}
