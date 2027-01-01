package dev.aispace.android.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.net.URI

class ShellRulesTests {
    private val space = URI("https://space.example.com/")
    private fun page(link: String, catalogue: Catalogue? = Fixture.catalogue) =
        (ShellAddress.target(DeepLink.parse(link)!!, catalogue) as ShellAddress.Target.Page).fragment

    @Test fun `a Space has the shell when it lists conversations`() {
        assertEquals(ShellSupport.Answer.Listed, ShellSupport.read(200, """{"ok":true,"conversations":[],"machines":[]}"""))
        assertEquals(ShellSupport.Answer.NoRoute, ShellSupport.read(404, """{"ok":false,"error":"not found"}"""))
    }

    /** What stands in front of a Space (a tunnel, an access layer) must not take the shell away. */
    @Test fun `any other answer leaves what was known`() {
        val nothing = listOf(404 to "<html>", 200 to "<html>", 502 to "", 200 to """{"ok":true}""", 401 to """{"ok":false}""")
        for ((status, body) in nothing) assertEquals(ShellSupport.Answer.Nothing, ShellSupport.read(status, body))
        for (known in ShellSupport.entries) assertEquals(known, known.after(ShellSupport.Answer.Nothing))
        assertEquals(ShellSupport.No, ShellSupport.Yes.after(ShellSupport.Answer.NoRoute))
        assertEquals(ShellSupport.Yes, ShellSupport.No.after(ShellSupport.Answer.Listed))
        assertEquals(ShellSupport.Yes, ShellSupport.of("Yes"))
        assertEquals(ShellSupport.Unknown, ShellSupport.of(null))
    }

    @Test fun `the shell is at next, never at the panel's root`() {
        assertEquals("https://space.example.com/next", ShellAddress.home(space).toString())
        assertEquals("https://space.example.com/next#/inbox", ShellAddress.at(space, "#/inbox").toString())
        assertTrue(ShellAddress.isShell(URI("https://space.example.com/next?interface=default#/all"), space))
        assertFalse(ShellAddress.isShell(URI("https://space.example.com/#/all"), space))
        assertFalse(ShellAddress.isShell(URI("https://other.example.com/next"), space))
    }

    @Test fun `links lead to pages of the shell`() {
        assertEquals("#/inbox", page("aispace://inbox"))
        assertEquals("#/", page("aispace://chat"))
        assertEquals("#chat=ai-todo%2Fplanner&text=a%20%2B%20b%20%26%20%E4%BD%A0", page("aispace://chat?agent=ai-todo/planner&text=a%20%2B%20b%20%26%20你"))
        assertEquals("#chat=&text=hi", page("aispace://chat?text=hi"))
        assertEquals("#/app/todo", page("aispace://open?app=todo"))
        // By its bare name, as the launcher finds it; one the catalogue does not hold is the shell's to say.
        assertEquals("#/app/david%2Fvoice-studio", page("aispace://open?app=voice-studio"))
        assertEquals("#/app/new-one", page("aispace://open?app=new-one", null))
        assertEquals(ShellAddress.Target.Stay, ShellAddress.target(DeepLink.Show, null))
        assertEquals("#/settings", page("aispace://settings"))
        assertEquals("#/talk/c_1-a", page("aispace://talk?id=c_1-a"))
        assertEquals("#/dashboard/home", page("aispace://open?place=/%23/dashboard/home"))
        assertEquals("#/work", page("aispace://open?place=/%23/work", null))
    }

    @Test fun `a built-in comes before an app of its name`() {
        val todo = Fixture.catalogue.apps.first()
        val same = Fixture.catalogue.copy(apps = listOf(todo.copy(ref = "orders", peer = null), todo.copy(ref = "clock", peer = null)))
        assertEquals("#/tool/orders", page("aispace://open?app=orders", same))
        assertEquals("#/app/clock", page("aispace://open?app=clock", same))
    }

    @Test fun `the screen does not change under a person in the middle of something`() {
        val (unknown, yes, no) = ShellSupport.entries
        assertFalse(no.mayBecome(yes, isSelected = true, covered = true))
        assertTrue(no.mayBecome(yes, isSelected = true, covered = false))
        assertTrue(yes.mayBecome(no, isSelected = false, covered = true))
        // The first answer always counts.
        assertTrue(unknown.mayBecome(no, isSelected = true, covered = true))
    }

    @Test fun `an app's tab leads back to the shell`() {
        fun of(url: String, main: Boolean = true, window: Boolean = false, download: Boolean = false) =
            ShellWindow.backToShell(NavigationRequest(URI(url), main, false, window, download, true), space)
        assertEquals("#/", of("https://space.example.com/", main = false, window = true))
        assertEquals("#order=12", of("https://space.example.com/#order=12"))
        assertEquals("#/talk/7", of("https://space.example.com/#/talk/7"))
        assertEquals("#chat=a/b&text=two%20words", of("https://space.example.com/#chat=a/b&text=two%20words"))
        assertNull(of("https://space.example.com/#order=12", main = false))
        assertNull(of("https://space.example.com/", download = true))
        assertNull(of("https://space.example.com/?next=%2Fnext"))
        assertNull(of("https://space.example.com/_space/apps/todo"))
        assertNull(of("https://todo.example.com/", window = true))
    }

    @Test fun `a built-in opens by name, the terminal and the remote desktop in the app`() {
        assertEquals("#/tool/orders", page("aispace://open?app=orders"))
        assertEquals("#/tool/store", page("aispace://open?app=builtin:store"))
        assertEquals("#/settings", page("aispace://open?app=settings"))
        for (link in listOf("aispace://terminal", "aispace://open?app=terminal", "aispace://open?app=builtin:terminal")) {
            assertEquals(ShellAddress.Target.Terminal, ShellAddress.target(DeepLink.parse(link)!!, Fixture.catalogue))
        }
        assertEquals(ShellAddress.Target.Desktop, ShellAddress.target(DeepLink.parse("aispace://desktop")!!, null))
        assertEquals(ShellAddress.Target.Spaces, ShellAddress.target(DeepLink.parse("aispace://spaces")!!, null))
    }

    @Test fun `the panel's own addresses are pages of the shell`() {
        fun of(text: String) = ShellAddress.fragment(URI(text), space)
        assertEquals("#order=12", of("https://space.example.com/#order=12"))
        assertEquals("#page=orders&order=12", of("https://space.example.com/?page=orders&order=12"))
        assertEquals("#/", of("https://space.example.com"))
        // The Space's sign-in and an app are pages of their own.
        assertNull(of("https://space.example.com/?next=%2Fnext"))
        assertNull(of("https://space.example.com/_space/apps/todo"))
        assertNull(of("https://todo.example.com/#order=12"))
    }

    @Test fun `the app on show is read from the address`() {
        assertEquals("david/voice-studio", ShellAddress.app(URI("https://space.example.com/next#/app/david%2Fvoice-studio")))
        assertNull(ShellAddress.app(URI("https://space.example.com/next#/inbox")))
        assertNull(ShellAddress.app(URI("https://space.example.com/#/app/todo")))
    }

    @Test fun `a new window is the shell's, a tab, the browser's or the app's`() {
        val hosts = SpaceHosts.of(space, Fixture.catalogue)
        fun of(text: String) = ShellWindow.of(URI(text), hosts, space)
        assertEquals(ShellWindow.shell, of("https://space.example.com/next#/talk/c1"))
        assertEquals(ShellWindow.tab, of("https://space.example.com/_space/apps/todo?lang=en"))
        assertEquals(ShellWindow.tab, of("https://todo.example.com/1"))
        assertEquals(ShellWindow.tab, of("https://space.example.com/classic#screen=2"))
        assertEquals(ShellWindow.browser, of("https://bun.sh/docs"))
        assertEquals(ShellWindow.app, of("aispace://spaces"))
        assertEquals(ShellWindow.none, of("javascript:void(0)"))
    }

    @Test fun `an app at its own address is known by its ticket`() {
        assertEquals("todo-1f.apps.example.com", ShellAddress.appHost(URI("https://todo-1f.apps.example.com/_space/package-session?ticket=x")))
        assertNull(ShellAddress.appHost(URI("https://login.example.com/")))
    }

    @Test fun `the rail's pins are read in order`() {
        assertEquals(listOf("dashboard:home", "app:todo"), ShellRail.read("""{"ok":true,"dashboards":[],"rail":["dashboard:home",3,"app:todo"]}"""))
        assertNull(ShellRail.read("<html>"))
    }
}
