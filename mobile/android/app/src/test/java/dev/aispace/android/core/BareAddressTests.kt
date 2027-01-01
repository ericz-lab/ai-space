package dev.aispace.android.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

/** Where an address in running text ends, as on the iPhone (ChatMarkdownTests.swift) and the web (chat-markdown.test.ts). */
class BareAddressTests {
    private fun all(text: String): List<String> {
        val out = ArrayList<String>()
        var i = 0
        while (i < text.length) {
            val end = BareAddress.end(text, i)
            if (end > i) out.add(text.substring(i, end))
            i = maxOf(end, i + 1)
        }
        return out
    }

    @Test fun endsWhereTheSentenceGoesOn() {
        for ((text, address) in listOf(
            "“https://e.com/a”和" to "https://e.com/a",
            "→https://e.com/a" to "https://e.com/a",
            "https://e.com/b——然后" to "https://e.com/b",
            "见 https://e.com/c。好" to "https://e.com/c",
            "见https://e.com/c，还有" to "https://e.com/c",
            "「https://e.com/한」" to "https://e.com/",
            "at https://e.com/a?b=1&c=(2)#d, then" to "https://e.com/a?b=1&c=(2)#d",
            "(https://e.com/wiki/A_(b))." to "https://e.com/wiki/A_(b)",
            "<https://e.com/a>" to "https://e.com/a",
            "\"https://e.com/a\"" to "https://e.com/a",
            "**https://e.com/a**" to "https://e.com/a",
            "HTTP://127.0.0.1:8080/x!" to "HTTP://127.0.0.1:8080/x",
            "https://e.com/a\nb" to "https://e.com/a",
        )) assertEquals(text, listOf(address), all(text))
        assertEquals(listOf("http://a.b", "https://c.d/"), all("http://a.b and https://c.d/"))
    }

    @Test fun onlyTheWebsAddressesWithAHost() {
        for (text in listOf("https://", "https:// e.com", "https://…", "http:/e.com", "xhttps://e.com", "ftp://e.com", "javascript:alert(1)", "file:///etc", "e.com")) {
            assertEquals(text, emptyList<String>(), all(text))
        }
    }

    @Test fun anAddressIsFoundAtEachOfItsCharacters() {
        val text = "see https://e.com/a. ok"
        assertNull(BareAddress.at(text, 3))
        assertEquals("https://e.com/a", BareAddress.at(text, 4).toString())
        assertEquals("https://e.com/a", BareAddress.at(text, 18).toString())
        assertNull(BareAddress.at(text, 19))
        assertNull(BareAddress.at(text, 99))
        assertNull(BareAddress.at(text, -1))
    }
}
