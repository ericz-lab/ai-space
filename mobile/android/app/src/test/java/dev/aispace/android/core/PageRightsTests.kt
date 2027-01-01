package dev.aispace.android.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.net.URI

class PageRightsTests {
    private val space = URI("https://space.example.com/")
    private val entry = URI("https://space.example.com/_space/connections/c1/apps/todo?frame=1")
    private val host = "todo-0123456789abcdef.apps.example.net"
    private val ticket = URI("https://$host/_space/package-session?ticket=x")

    @Test fun `a connected app's host is taken from the Space's own ticket`() {
        val hosts = TicketHosts(space)
        assertFalse(hosts.contains(URI("https://$host/")))
        assertTrue(hosts.take(entry, ticket))
        assertTrue(hosts.contains(URI("https://$host/file.csv")))
        // That origin and no other.
        for (other in listOf("http://$host/", "https://$host:8443/", "https://notes-0123456789abcdef.apps.example.net/", "https://x.$host/")) {
            assertFalse(other, hosts.contains(URI(other)))
        }
        // It does not become a page of the Space.
        assertFalse(SpaceHosts.of(space, null).contains(URI("https://$host/")))
    }

    @Test fun `only the Space's entry, over https, gives one`() {
        for (from in listOf(
            null, "https://evil.example.net/_space/apps/todo", "http://space.example.com/_space/apps/todo", "https://space.example.com/",
            "https://space.example.com/next", "https://space.example.com/_space/apps/todo/more", "https://u@space.example.com/_space/apps/todo",
            "https://space.example.com:8443/_space/apps/todo",
        )) assertFalse("$from", TicketHosts(space).take(from?.let { URI(it) }, ticket))
        val plain = URI("http://192.168.1.5:8700/")
        assertFalse(TicketHosts(plain).take(URI("http://192.168.1.5:8700/_space/apps/todo"), ticket))
    }

    @Test fun `only a ticket at an app's host counts`() {
        for (to in listOf(
            null, "http://$host/_space/package-session?ticket=x", "https://$host/", "https://$host/_space/package-session",
            "https://$host/_space/package-session?ticket=", "https://$host/_space/package-session?ticket=x&next=/", "https://$host/_space/package-session?ticket=x#a",
            "https://u:p@$host/_space/package-session?ticket=x", "https://evil.example.net/_space/package-session?ticket=x",
            "https://todo-0123456789abcdef/_space/package-session?ticket=x",
        )) assertFalse("$to", TicketHosts(space).take(entry, to?.let { URI(it) }))
    }

    @Test fun `a frame's entry is asked for as a tab's`() {
        assertEquals(
            "https://space.example.com/_space/connections/c1/apps/todo?mesh=1",
            TicketHosts.entry("/_space/connections/c1/apps/todo?mesh=1&accent=blue&frame=1&path=%2F_space%2Fpackage-frame", space).toString(),
        )
        assertEquals("https://space.example.com/_space/apps/todo", TicketHosts.entry("https://space.example.com/_space/apps/todo?frame=1", space).toString())
        assertNull(TicketHosts.entry("https://todo.example.com/", space))
        assertNull(TicketHosts.entry("about:blank", space))
    }

    @Test fun `the microphone is off for good once Android asks no more`() {
        fun off(granted: Boolean = false, before: Boolean = false, after: Boolean = false, took: Long = 2_000) =
            MicAccess.isRefusedForGood(granted, before, after, took)
        assertFalse(off(granted = true, took = 5))
        // Refused the first time: it will be asked again.
        assertFalse(off(after = true))
        // Closed without an answer.
        assertFalse(off())
        assertTrue(off(before = true))
        assertTrue(off(took = 20))
        assertTrue(MicAccess.script(granted = false, refusedForGood = true).contains("'data-client-mic','denied'"))
        assertTrue(MicAccess.script(granted = true, refusedForGood = true).contains("'data-client-mic','ok'"))
        assertTrue(MicAccess.isSwitch(URI("aispace://microphone")))
        assertFalse(MicAccess.isSwitch(URI("aispace://restart")))
    }

    @Test fun `the camera is offered where a picture will do`() {
        for (accept in listOf(listOf(), listOf(""), listOf("image/*"), listOf("image/png, application/pdf"), listOf(".JPG"), listOf("*/*"))) {
            assertTrue("$accept", FileInput.takesPhoto(accept))
        }
        for (accept in listOf(listOf("application/pdf"), listOf("video/*"), listOf(".csv,.txt"))) assertFalse("$accept", FileInput.takesPhoto(accept))
    }
}
