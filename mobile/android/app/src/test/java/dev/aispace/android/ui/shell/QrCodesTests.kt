package dev.aispace.android.ui.shell

import com.google.zxing.BarcodeFormat
import com.google.zxing.qrcode.QRCodeWriter
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class QrCodesTests {
    private val link = "https://abcdefghij234567abcd.relay.example.com/pair#Zk3_9xQ-1aBcDeFgHiJkLmNoPqRsTuVwXyZ01234567"

    /** A camera's frame with the code in it: rows longer than the picture, as cameras give them. */
    private fun frame(dark: Int, light: Int): Triple<ByteArray, Int, Int> {
        val code = QRCodeWriter().encode(link, BarcodeFormat.QR_CODE, 300, 300)
        val width = 640
        val height = 480
        val stride = 704
        val bytes = ByteArray(stride * height) { light.toByte() }
        for (y in 0 until 300) for (x in 0 until 300) if (code[x, y]) bytes[(y + 90) * stride + x + 170] = dark.toByte()
        return Triple(bytes, stride, width)
    }

    @Test fun aCodeInAFrameIsRead() {
        val (bytes, stride, width) = frame(dark = 20, light = 230)
        assertEquals(link, QrCodes.read(bytes, stride, width, 480))
        val (inverted) = frame(dark = 230, light = 20)
        assertEquals(link, QrCodes.read(inverted, stride, width, 480))
    }

    @Test fun aFrameWithoutOneSaysNothing() = assertNull(QrCodes.read(ByteArray(704 * 480) { (it % 251).toByte() }, 704, 640, 480))
}
