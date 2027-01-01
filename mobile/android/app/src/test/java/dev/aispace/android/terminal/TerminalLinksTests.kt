package dev.aispace.android.terminal

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Test
import java.net.URI

/** A tap on an address, and a paste in one piece; the view and the phone are not here. */
class TerminalLinksTests {
    private val input = mutableListOf<String>()
    private val opened = mutableListOf<URI>()
    private val session = RemoteTerminalSession(onInput = { input += String(it) }, onResize = { _, _ -> }).also { s ->
        s.updateSize(20, 4)
        s.onLink = { opened += it }
    }

    private fun show(text: String) = text.toByteArray().let { session.emulator.append(it, it.size) }
    private fun at(column: Int, row: Int) = session.emulator.screen.addressAt(column, row, 20, 4)?.toString()

    @Test fun anAddressIsFoundUnderTheFinger() {
        show("go http://a.b/c now\r\n")
        assertNull(at(2, 0))
        assertEquals("http://a.b/c", at(3, 0))
        assertEquals("http://a.b/c", at(14, 0))
        assertNull(at(15, 0))
        assertNull(at(5, 1))
        // Off the screen, and beside what is drawn.
        for ((c, r) in listOf(-1 to 0, 20 to 0, 3 to 4, 3 to -1)) assertNull(at(c, r))
        assertEquals(true, session.openLink(4, 0))
        assertFalse(session.openLink(0, 0))
        assertEquals(listOf(URI("http://a.b/c")), opened)
    }

    @Test fun wideCharactersTakeTwoColumns() {
        show("看这里：http://a.b/c。")
        assertNull(at(7, 0))
        assertEquals("http://a.b/c", at(8, 0))
        // The full stop after it.
        assertNull(at(20, 0))
    }

    @Test fun aWrappedLineIsOneLineAlsoInTheScrollback() {
        val long = "https://example.com/a/long/path/to/some/where"
        show("$long end\r\n")
        for ((c, r) in listOf(0 to 0, 19 to 1, 4 to 2)) assertEquals(long, at(c, r))
        assertNull(at(5, 2))
        // A new line of the shell's own does not go on with the last one.
        show("x\r\ny\r\nz\r\n")
        assertEquals(long, at(0, -2))
        // A line as wide as the screen, then another.
        show("\u001b[2J\u001b[Hhttp://a.b/901234567\r\nabc")
        assertEquals("http://a.b/901234567", at(3, 0))
        assertNull(at(1, 1))
    }

    @Test fun aPasteReachesTheShellInOnePiece() {
        session.paste("a\nb")
        show("\u001b[?2004h")
        session.paste("ls\u001b[201~")
        // An answer of the emulator's own goes on as before.
        show("\u001b[6n")
        assertEquals(listOf("a\rb", "\u001b[200~ls[201~\u001b[201~", "\u001b[1;1R"), input)
    }
}
