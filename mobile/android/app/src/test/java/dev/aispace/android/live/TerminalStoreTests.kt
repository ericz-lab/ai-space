package dev.aispace.android.live

import dev.aispace.android.core.CookieSource
import dev.aispace.android.core.SpaceApi
import dev.aispace.android.core.TerminalKept
import dev.aispace.android.core.TerminalKeptTab
import dev.aispace.android.core.TerminalMachine
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.net.URI

/** The shells the phone remembers (the iPhone client's TerminalShelfTests). */
@OptIn(ExperimentalCoroutinesApi::class)
class TerminalStoreTests {
    @get:Rule val dir = TemporaryFolder()
    private val api = SpaceApi(URI("https://space.invalid"), CookieSource.none)
    private val rows = listOf(
        TerminalKeptTab(TerminalKept("a", "k1"), "seoul", null, "seoul #1"),
        TerminalKeptTab(TerminalKept("b", "k2"), "david", "david", "david #1"),
    )

    private fun shelf() = File(dir.root, "terminals/S.json")
    private fun read(f: File) = TerminalKeptTab.read(f.takeIf { it.exists() }?.readText()).map { "${it.kept.id} ${it.kept.key} ${it.machine} ${it.peer} ${it.title}" }

    @Test fun aNewLaunchFindsTheShellsAndEndingThemForgetsThem() = runTest {
        val shelf = shelf().also { it.parentFile!!.mkdirs(); it.writeText(TerminalKeptTab.write(rows)) }
        val store = TerminalStore(api, backgroundScope, shelf)
        assertEquals(listOf("seoul #1", "david #1"), store.tabs.map { it.title })
        assertEquals(store.tabs.last().id, store.current)
        assertEquals(listOf(null, "david"), store.tabs.map { it.session.machine.peer })
        // A new shell takes no name that is there already, and is not written down before it has a key.
        store.open(TerminalMachine("seoul"))
        assertEquals("seoul #2", store.tabs.last().title)
        store.close(store.tabs[0])
        assertEquals(listOf("b k2 david david david #1"), read(shelf))
        store.closeAll()
        assertFalse(shelf.exists())
        assertTrue(store.tabs.isEmpty())
        assertNull(store.current)
    }

    @Test fun signingOutForgetsTheKeysOfATerminalThatWasNotOpened() {
        val shelf = shelf().also { it.parentFile!!.mkdirs(); it.writeText(TerminalKeptTab.write(rows)) }
        val cut = File(shelf.parentFile, ".S.json.1.tmp").also { it.writeText("half") }
        val other = File(shelf.parentFile, "T.json").also { it.writeText("other") }
        TerminalStore.forget(shelf)
        assertTrue(!shelf.exists() && !cut.exists() && other.exists())
    }

    @Test fun whatCannotBeReadIsNoShell() = runTest {
        for (text in listOf("", "no json", "[]", """{"tabs":[{"id":"a"},{"key":"k","machine":"m"},{"id":"","key":"k","machine":"m"}]}""")) {
            val shelf = shelf().also { it.parentFile!!.mkdirs(); it.writeText(text) }
            assertTrue(TerminalStore(api, backgroundScope, shelf).tabs.isEmpty())
        }
        assertTrue(TerminalStore(api, backgroundScope).tabs.isEmpty())
        // Its key is never in a text that may end in a log.
        assertFalse(rows[0].toString().contains("k1") || rows[0].kept.toString().contains("k1"))
    }
}
