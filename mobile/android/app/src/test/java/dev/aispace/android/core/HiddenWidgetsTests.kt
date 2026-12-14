package dev.aispace.android.core

import org.junit.Assert.assertEquals
import org.junit.Test

class HiddenWidgetsTests {
    @Test fun hiddenWidgetsAreReadAndShownAgain() {
        assertEquals(listOf("notes/recent", "david/todo/today"), HiddenWidgets.decode("""{"ok":true,"widgets":[],"hidden":["notes/recent","david/todo/today"]}"""))
        assertEquals(emptyList<String>(), HiddenWidgets.decode("""{"ok":true,"widgets":[]}"""))
        assertEquals(emptyList<String>(), HiddenWidgets.decode("not json"))
        val body = HiddenWidgets.showAgain(listOf("notes/recent"))
        assertEquals(false, body.getJSONObject("hiddenWidgets").get("notes/recent"))
    }
}
