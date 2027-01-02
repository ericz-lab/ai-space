package dev.aispace.android.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.net.URI
import java.util.UUID

class LocalPagesTests {
    private val here = URI("http://127.0.0.1:8700/")
    private val away = URI("https://space.example.com/")

    private fun beside(url: String, space: URI = here) = LocalPages.isBeside(URI(url), space)
    private fun own(url: String, space: URI = here) = LocalPages.own(URI(url), space)?.toString()

    @Test fun anotherPortOfThisPhoneIsBesideTheSpace() {
        assertTrue(beside("http://127.0.0.1:8765"))
        assertTrue(beside("http://localhost:5173/a?b=1#c"))
        assertTrue(beside("http://[::1]:5173/"))
        assertTrue(beside("http://site.localhost:5173/"))
        assertTrue(beside("https://localhost/"))
    }

    @Test fun otherSitesAndOtherSchemesAreNot() {
        assertFalse(beside("http://127.0.0.1:8700/x"))
        assertFalse(beside("https://example.org/"))
        assertFalse(beside("http://192.168.1.4:8765/"))
        assertFalse(beside("http://localhost.example.org:8765/"))
        assertFalse(beside("http://127.0.0.1@example.org:8765/"))
        assertFalse(beside("http://me@127.0.0.1:8765/"))
        assertFalse(beside("ftp://127.0.0.1:8765/"))
        assertFalse(beside("mailto:someone@localhost"))
    }

    /** There a loopback address is the other machine's, and nothing this phone can open. */
    @Test fun aSpaceElsewhereHasNothingBesideItHere() {
        assertFalse(beside("http://127.0.0.1:8765", away))
        assertFalse(beside("http://10.0.2.2:8765", URI("http://10.0.2.2:8700/")))
        assertNull(own("http://localhost:8700/", away))
    }

    @Test fun theSpaceByAnotherNameIsTheSpace() {
        assertEquals("http://127.0.0.1:8700/next#/talk/7", own("http://localhost:8700/next#/talk/7"))
        assertEquals("http://127.0.0.1:8700/?page=orders", own("http://localhost:8700?page=orders"))
        assertNull(own("http://localhost:8765/"))
        assertNull(own("http://app.localhost:8700/"))
        assertNull(own("https://localhost:8700/"))
    }

    @Test fun itsStorageIsItsOwn() {
        val space = UUID.randomUUID()
        assertNotEquals(space, LocalPages.profile(space))
        assertEquals(LocalPages.profile(space), LocalPages.profile(space))
        assertNotEquals(LocalPages.profile(space), LocalPages.profile(UUID.randomUUID()))
    }

    /** The shell and an app's tab both hand it to the app, which opens it in a tab; neither shows it as the Space's. */
    @Test fun itIsNoPageOfTheSpace() {
        val url = URI("http://127.0.0.1:8765")
        val hosts = SpaceHosts(here)
        assertEquals(ShellWindow.browser, ShellWindow.of(url, hosts, here))
        assertEquals(MobileNavigation.ExternalRoute.browser, MobileNavigation.external(url, hosts))
    }
}
