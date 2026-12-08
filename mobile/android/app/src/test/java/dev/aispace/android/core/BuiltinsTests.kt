package dev.aispace.android.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class BuiltinsTests {
    @Test fun knowsThePanelsBuiltInsAndDrawsSixOfThem() {
        assertEquals(listOf("store", "orders", "inbox", "shortcuts", "terminal", "desktop", "settings"), Builtins.all)
        assertEquals(listOf("store", "orders", "inbox", "shortcuts", "terminal", "desktop"), Builtins.entries(emptyMap()).map { it.ref })
        assertEquals(Screens.builtins, Builtins.all)
        // Recognised but not drawn: the phone has no page for them yet.
        assertEquals("App Store", Builtins.entry("store")?.title)
        assertEquals("快捷指令", Builtins.entry("shortcuts")?.i18n?.get("zh")?.title)
        assertEquals("口谕", Builtins.entry("orders")?.i18n?.get("zh")?.title)
        assertNull(Builtins.entry("settings"))
        assertNull(Builtins.entry("nope"))
    }

    @Test fun takesTheSpacesIconsFromTheAppsList() {
        val icons = Builtins.icons("""{"ok":true,"apps":[],"builtins":{"inbox":"/_space/icons/inbox.svg","desktop":"/_space/icons/desktop.svg","store":"","terminal":null}}""")
        assertEquals(mapOf("inbox" to "/_space/icons/inbox.svg", "desktop" to "/_space/icons/desktop.svg"), icons)
        assertTrue(Builtins.icons("""{"ok":true,"apps":[]}""").isEmpty())
        assertTrue(Builtins.icons(null).isEmpty())
        val entries = Builtins.entries(icons)
        val desktop = entries.first { it.ref == "desktop" }
        assertEquals(EntryKind.builtin, desktop.kind)
        assertEquals("builtin:desktop", desktop.key)
        assertEquals("/_space/icons/desktop.svg", desktop.icon)
        assertEquals("Remote Desktop", desktop.title)
        assertEquals("远程桌面", desktop.i18n?.get("zh")?.title)
        assertNull(entries.first { it.ref == "terminal" }.icon)
    }
}
