package dev.aispace.android.web

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class PageBackgroundTests {
    @Test fun `the shell's theme colour is read as an opaque colour`() {
        assertEquals(0xFF101010.toInt(), WebSession.parseBackground("\"#101010\""))
        assertEquals(0xFFF7F7F7.toInt(), WebSession.parseBackground("\"#f7f7f7\""))
        assertNull(WebSession.parseBackground("null"))
        assertNull(WebSession.parseBackground(null))
    }
}
