package dev.aispace.android.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class PageRoomTests {
    private val bars = Edges(top = 84, bottom = 63)

    @Test fun `a page that takes the insets fills the screen`() {
        val room = PageRoom.of(bars, keyboard = 0, takesInsets = true)
        assertEquals(Edges(), room.outside)
        assertEquals(bars, room.inside)
    }

    @Test fun `the keyboard cuts it, and the bar under the keyboard is no room to keep`() {
        val room = PageRoom.of(bars, keyboard = 900, takesInsets = true)
        assertEquals(Edges(bottom = 900), room.outside)
        assertEquals(Edges(top = 84), room.inside)
    }

    @Test fun `every other page stands between the bars`() {
        assertEquals(PageRoom(bars, Edges()), PageRoom.of(bars, keyboard = 0, takesInsets = false))
        assertEquals(PageRoom(bars.copy(bottom = 900), Edges()), PageRoom.of(bars, keyboard = 900, takesInsets = false))
    }

    /** Three buttons at the side and a cutout on the other, the phone lying down. */
    @Test fun `all four edges count`() {
        val lying = Edges(left = 90, top = 72, right = 144, bottom = 0)
        assertEquals(lying, PageRoom.of(lying, keyboard = 0, takesInsets = true).inside)
        assertEquals(Edges(bottom = 500), PageRoom.of(lying, keyboard = 500, takesInsets = true).outside)
    }

    @Test fun `the page is told in its own pixels`() {
        assertEquals(
            "(function(s){s.setProperty('--client-top','32px');s.setProperty('--client-right','0px');" +
                "s.setProperty('--client-bottom','24px');s.setProperty('--client-left','0.381px');})(document.documentElement.style)",
            PageRoom.script(Edges(left = 1, top = 84, bottom = 63), 2.625f),
        )
    }

    @Test fun `a page is dark by the iPhone client's measure`() {
        assertTrue(PageTone.isDark(0f))
        assertFalse(PageTone.isDark(0.2f))
        assertFalse(PageTone.isDark(0.3f))
    }

    @Test fun `a failure says whose it is`() {
        assertEquals(PageFault.stopped, PageFault.of(isOffline = true, isPaired = false, verifiesSpace = false, isBeside = true))
        assertEquals(PageFault.offline, PageFault.of(isOffline = true, isPaired = true, verifiesSpace = true))
        assertEquals(PageFault.computer, PageFault.of(isOffline = false, isPaired = true, verifiesSpace = true))
        assertEquals(PageFault.space, PageFault.of(isOffline = false, isPaired = false, verifiesSpace = true))
        assertEquals(PageFault.page, PageFault.of(isOffline = false, isPaired = false, verifiesSpace = false))
    }
}
