package dev.aispace.android.core

/**
 * H.264 access units as the desktop host sends them (docs/desktop.md#two-modes): Annex B, start
 * codes before each NAL unit, SPS and PPS before every IDR. Pure Kotlin, so the parsing is tested
 * on the JVM; the decoder (live/DesktopDecoder.kt) configures MediaCodec from what is read here.
 */
object AnnexB {
    const val NAL_SLICE = 1
    const val NAL_IDR = 5
    const val NAL_SEI = 6
    const val NAL_SPS = 7
    const val NAL_PPS = 8

    /** One NAL unit: its type and its bytes without the start code. */
    class Nal(val type: Int, val data: ByteArray) {
        override fun equals(other: Any?) = other is Nal && other.type == type && other.data.contentEquals(data)
        override fun hashCode() = type * 31 + data.contentHashCode()
    }

    /** The NAL units of an access unit, in order; trailing zero bytes (of a 4-byte start code that follows) dropped. */
    fun units(au: ByteArray): List<Nal> {
        val starts = ArrayList<Int>()
        var i = 0
        while (i + 2 < au.size) {
            if (au[i].toInt() == 0 && au[i + 1].toInt() == 0 && au[i + 2].toInt() == 1) {
                starts.add(i + 3)
                i += 3
            } else {
                i++
            }
        }
        val out = ArrayList<Nal>(starts.size)
        for ((k, s) in starts.withIndex()) {
            var e = if (k + 1 < starts.size) starts[k + 1] - 3 else au.size
            while (e > s && au[e - 1].toInt() == 0) e--
            if (e <= s) continue
            out.add(Nal(au[s].toInt() and 0x1f, au.copyOfRange(s, e)))
        }
        return out
    }

    /** Whether the unit holds an IDR slice. */
    fun isKeyframe(au: ByteArray): Boolean = units(au).any { it.type == NAL_IDR }

    /** The WebCodecs codec string (`avc1.PPCCLL`) read from the unit's SPS, as protocol.ts `codecFromAnnexB`; null without one. */
    fun codec(au: ByteArray): String? {
        val sps = units(au).firstOrNull { it.type == NAL_SPS } ?: return null
        if (sps.data.size < 4) return null
        return "avc1." + (1..3).joinToString("") { "%02X".format(sps.data[it].toInt() and 0xff) }
    }

    /**
     * What a decoder needs to start at this unit: its SPS and PPS (MediaCodec's `csd-0` and `csd-1`,
     * each with a 4-byte start code) and the picture's size from the SPS. Null when the unit carries
     * no SPS and PPS, or the SPS cannot be read.
     */
    class Config(val sps: ByteArray, val pps: ByteArray, val size: Sps) {
        val csd0: ByteArray get() = START + sps
        val csd1: ByteArray get() = START + pps

        /** Two configurations ask for the same decoder: the same SPS and PPS. */
        fun same(other: Config?): Boolean = other != null && other.sps.contentEquals(sps) && other.pps.contentEquals(pps)
    }

    private val START = byteArrayOf(0, 0, 0, 1)

    fun config(au: ByteArray): Config? {
        val nals = units(au)
        val sps = nals.firstOrNull { it.type == NAL_SPS } ?: return null
        val pps = nals.firstOrNull { it.type == NAL_PPS } ?: return null
        val size = Sps.parse(sps.data) ?: return null
        return Config(sps.data, pps.data, size)
    }

    /** The NAL payload with emulation prevention bytes (`00 00 03`) taken out. */
    fun unescape(nal: ByteArray): ByteArray {
        val out = java.io.ByteArrayOutputStream(nal.size)
        var zeros = 0
        for (b in nal) {
            val v = b.toInt() and 0xff
            if (zeros >= 2 && v == 3) {
                zeros = 0
                continue
            }
            out.write(v)
            zeros = if (v == 0) zeros + 1 else 0
        }
        return out.toByteArray()
    }
}

/** What a sequence parameter set says about the picture: profile, level and the cropped size. */
data class Sps(val profile: Int, val constraints: Int, val level: Int, val width: Int, val height: Int) {
    companion object {
        private val HIGH_PROFILES = setOf(100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135)

        /** Reads an SPS NAL unit (with its header byte); null when it is cut short or not an SPS. */
        fun parse(nal: ByteArray): Sps? = try {
            read(nal)
        } catch (e: IndexOutOfBoundsException) {
            null
        } catch (e: IllegalStateException) {
            null
        }

        private fun read(nal: ByteArray): Sps? {
            if (nal.isEmpty() || (nal[0].toInt() and 0x1f) != AnnexB.NAL_SPS) return null
            val r = Bits(AnnexB.unescape(nal), 1)
            val profile = r.u(8)
            val constraints = r.u(8)
            val level = r.u(8)
            r.ue() // seq_parameter_set_id
            var chroma = 1
            if (profile in HIGH_PROFILES) {
                chroma = r.ue()
                if (chroma == 3) r.u(1) // separate_colour_plane_flag
                r.ue() // bit_depth_luma_minus8
                r.ue() // bit_depth_chroma_minus8
                r.u(1) // qpprime_y_zero_transform_bypass_flag
                if (r.u(1) == 1) {
                    val lists = if (chroma != 3) 8 else 12
                    for (i in 0 until lists) if (r.u(1) == 1) skipScalingList(r, if (i < 6) 16 else 64)
                }
            }
            r.ue() // log2_max_frame_num_minus4
            when (r.ue()) { // pic_order_cnt_type
                0 -> r.ue()
                1 -> {
                    r.u(1)
                    r.se()
                    r.se()
                    val cycle = r.ue()
                    check(cycle <= 255) { "pic order count cycle too long" }
                    repeat(cycle) { r.se() }
                }
            }
            r.ue() // max_num_ref_frames
            r.u(1) // gaps_in_frame_num_value_allowed_flag
            val widthMbs = r.ue() + 1L
            val heightMapUnits = r.ue() + 1L
            val frameMbsOnly = r.u(1)
            if (frameMbsOnly == 0) r.u(1) // mb_adaptive_frame_field_flag
            r.u(1) // direct_8x8_inference_flag
            var cropLeft = 0L
            var cropRight = 0L
            var cropTop = 0L
            var cropBottom = 0L
            if (r.u(1) == 1) {
                cropLeft = r.ue().toLong()
                cropRight = r.ue().toLong()
                cropTop = r.ue().toLong()
                cropBottom = r.ue().toLong()
            }
            val subW = if (chroma == 1 || chroma == 2) 2 else 1
            val subH = if (chroma == 1) 2 else 1
            val cropUnitX = if (chroma == 0) 1 else subW
            val cropUnitY = (if (chroma == 0) 1 else subH) * (2 - frameMbsOnly)
            // In Long: each count is read from the stream and can be as large as an Int holds.
            val width = widthMbs * 16 - (cropLeft + cropRight) * cropUnitX
            val height = (2 - frameMbsOnly) * heightMapUnits * 16 - (cropTop + cropBottom) * cropUnitY
            if (width !in 1L..DeskRules.MAX_SIDE || height !in 1L..DeskRules.MAX_SIDE) return null
            if (!DeskRules.pictureFits(width.toInt(), height.toInt())) return null
            return Sps(profile, constraints, level, width.toInt(), height.toInt())
        }

        private fun skipScalingList(r: Bits, size: Int) {
            var last = 8
            var next = 8
            for (j in 0 until size) {
                if (next != 0) next = (last + r.se() + 256) % 256
                last = if (next == 0) last else next
            }
        }
    }

    /** An exp-Golomb bit reader over an unescaped payload. */
    private class Bits(private val data: ByteArray, startByte: Int) {
        private var pos = startByte * 8

        fun u(n: Int): Int {
            var v = 0
            repeat(n) {
                val byte = data[pos ushr 3].toInt() and 0xff
                v = (v shl 1) or ((byte ushr (7 - (pos and 7))) and 1)
                pos++
            }
            return v
        }

        fun ue(): Int {
            var zeros = 0
            while (u(1) == 0) {
                zeros++
                check(zeros <= 31) { "bad exp-Golomb code" }
            }
            // 32 bits do not fit an Int: a value past Int.MAX_VALUE is a broken (or hostile) stream.
            val v = (1L shl zeros) - 1 + u(zeros)
            check(v <= Int.MAX_VALUE) { "exp-Golomb value too large" }
            return v.toInt()
        }

        fun se(): Int {
            val k = ue()
            return if (k and 1 == 1) k / 2 + 1 else -(k / 2)
        }
    }
}
