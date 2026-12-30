package dev.aispace.android.terminal

import dev.aispace.android.terminal.emulator.TerminalEmulator
import dev.aispace.android.terminal.emulator.TerminalOutput
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** What a Space sends to a screen that missed too much is a reset, the modes, then output (docs/terminal.md). */
class TerminalResetTests {
    private val nobody = object : TerminalOutput() {
        override fun write(data: ByteArray, offset: Int, count: Int) {}
        override fun titleChanged(oldTitle: String?, newTitle: String?) {}
        override fun onCopyTextToClipboard(text: String?) {}
        override fun onPasteTextFromClipboard() {}
        override fun onBell() {}
        override fun onColorsChanged() {}
    }
    private val e = TerminalEmulator(nobody, 20, 4, 100, null)
    private fun feed(text: String) = text.toByteArray().let { e.append(it, it.size) }

    @Test fun aResetLeavesTheScreenOfAProgram() {
        feed("$ vim\r\n\u001b[?1049h\u001b[?1hfull screen")
        assertTrue(e.isAlternateBufferActive)
        // The window changed while the program had the screen.
        e.resize(24, 5)
        // The program ended while nobody listened.
        feed("\u001bc")
        assertFalse(e.isAlternateBufferActive || e.isCursorKeysApplicationMode)
        assertEquals("", e.screen.transcriptText.trim())
        feed((1..9).joinToString("\r\n") { "line $it" })
        // Output scrolls back again, which the program's screen never does.
        assertEquals((1..9).joinToString("\n") { "line $it" }, e.screen.transcriptText.trim())
    }

    @Test fun andGoesBackToItWhenTheProgramStillRuns() {
        feed("$ vim\r\n\u001b[?1049hold")
        feed("\u001bc\u001b[?1049h\u001b[?2004hnew")
        assertTrue(e.isAlternateBufferActive)
        assertEquals("new", e.screen.transcriptText.trim())
        feed("\u001b[?1049l")
        assertFalse(e.isAlternateBufferActive)
        assertEquals("", e.screen.transcriptText.trim())
    }
}
