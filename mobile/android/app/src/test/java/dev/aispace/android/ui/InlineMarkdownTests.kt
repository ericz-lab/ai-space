package dev.aispace.android.ui

import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.LinkAnnotation
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import dev.aispace.android.ui.hub.inlineMarkdown
import org.junit.Assert.assertEquals
import org.junit.Test

/** A line's inline styles, as the web chat reads them (src/web/chat-markdown.test.ts). */
class InlineMarkdownTests {
    private fun draw(s: String): AnnotatedString = inlineMarkdown(s, Color.Blue, Color.Gray)
    private fun AnnotatedString.bold() = spanStyles.filter { it.item.fontWeight == FontWeight.Bold }.map { text.substring(it.start, it.end) }
    private fun AnnotatedString.italic() = spanStyles.filter { it.item.fontStyle == FontStyle.Italic }.map { text.substring(it.start, it.end) }
    private fun AnnotatedString.code() = spanStyles.filter { it.item.fontFamily == FontFamily.Monospace }.map { text.substring(it.start, it.end) }

    @Test fun namesAndPathsKeepTheirMarks() {
        for (s in listOf(
            "src/__tests__/x.ts and pkg/__init__.py", "__init__.py", "MY__VAR and OTHER__VAR", "mcp__github__create_issue",
            "src/**/*.ts and test/**/*.ts", "**/*.ts,**/*.js", "src/**,test/**", "src/*.ts and test/*.ts", "*.ts,*.tsx", "2 ** 3 ** 4", "a _b_c",
            "C:\\Users\\dana\\.codex\\config.toml", "\\\\server\\share\\_new", "C:\\src\\__tests__\\a.ts", "C:\\src\\**\\*.ts",
        )) {
            val shown = draw(s)
            assertEquals(s, shown.text)
            assertEquals(s, 0, shown.spanStyles.size)
        }
        assertEquals("C:\\Users\\.x", draw("C:\\\\Users\\\\.x").text)
    }

    @Test fun marksBesideWordsAreEmphasis() {
        assertEquals(listOf("a", "b c", "重点", "src/", "bold"), draw("__a__, __b c__ 这是__重点__内容 **src/** **bold**").bold())
        assertEquals(listOf("a", "文", "b"), draw("*a* 中*文*字 _b_ \\*c\\*").italic())
    }

    @Test fun codeEndsAtAsManyBackticksAsItBegan() {
        val shown = draw("Run ```npm install``` or `a` or ``b`c``")
        assertEquals("Run npm install or a or b`c", shown.text)
        assertEquals(listOf("npm install", "a", "b`c"), shown.code())
        assertEquals("a ` b `` c", draw("a ` b `` c").text)
    }

    @Test fun aLinkMayHaveATitleAndAWindowsFileIsNoAddress() {
        val shown = draw("[Docs](https://e.com/a \"The docs\") [app](C:/w/app.ts)")
        assertEquals("Docs app", shown.text)
        assertEquals(listOf("https://e.com/a"), shown.getLinkAnnotations(0, shown.length).map { (it.item as LinkAnnotation.Url).url })
    }

    @Test fun aBareAddressIsALink() {
        fun links(s: String) = draw(s).let { d -> d.getLinkAnnotations(0, d.length).map { d.text.substring(it.start, it.end) to (it.item as LinkAnnotation.Url).url } }
        for ((s, url) in listOf(
            "“https://e.com/a”和" to "https://e.com/a", "→https://e.com/a" to "https://e.com/a", "https://e.com/b——然后" to "https://e.com/b",
            "见 https://e.com/c。好" to "https://e.com/c", "at https://e.com/__x__/a_b_c." to "https://e.com/__x__/a_b_c",
        )) {
            assertEquals(s, draw(s).text)
            assertEquals(s, listOf(url to url), links(s))
        }
        // Bold around it, and a link whose label is an address: one link, to where it says it goes.
        assertEquals(listOf("https://e.com/a"), draw("see **https://e.com/a**").bold())
        assertEquals(listOf("https://e.com/a" to "https://e.com/a"), links("**https://e.com/a**"))
        assertEquals(listOf("https://e.com" to "https://e.com/x"), links("[https://e.com](https://e.com/x)"))
        // In code it is code.
        assertEquals(emptyList<Pair<String, String>>(), links("`curl https://e.com/a`"))
    }
}
