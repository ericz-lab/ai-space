package dev.aispace.android.core

import org.junit.Assert.*
import org.junit.Test

/** The reply's Markdown blocks, as the web chat (chat-markdown.test.ts) and the iPhone lay them out. */
class ChatMarkdownTests {
    private fun parse(s: String) = ChatMarkdown.parse(s)

    @Test fun headingsParagraphsAndRules() {
        val b = parse("# Title\n\nFirst line\nsecond line\n\n---\n### Small ###\nafter")
        assertEquals(
            listOf(
                MdBlock.Heading(1, "Title"),
                MdBlock.Paragraph("First line\nsecond line"),
                MdBlock.Rule,
                MdBlock.Heading(3, "Small"),
                MdBlock.Paragraph("after"),
            ),
            b,
        )
    }

    @Test fun unorderedAndOrderedListsNest() {
        val b = parse("- one\n- two\n  - inner a\n  - inner b\n    1. deep\n- three\n\n3. c\n4. d")
        assertEquals(2, b.size)
        val ul = b[0] as MdBlock.ListBlock
        assertFalse(ul.ordered)
        assertEquals(listOf("one", "two", "three"), ul.items.map { it.text })
        val inner = ul.items[1].blocks.single() as MdBlock.ListBlock
        assertEquals(listOf("inner a", "inner b"), inner.items.map { it.text })
        val deep = inner.items[1].blocks.single() as MdBlock.ListBlock
        assertTrue(deep.ordered)
        assertEquals("deep", deep.items.single().text)
        val ol = b[1] as MdBlock.ListBlock
        assertTrue(ol.ordered)
        assertEquals(3, ol.start)
        assertEquals(listOf("c", "d"), ol.items.map { it.text })
    }

    @Test fun aListItemContinuesOnItsNextLineAndHoldsCode() {
        val b = parse("1. first\nstill first\n2. second\n   ```\n   code here\n   ```\nafter")
        val ol = b[0] as MdBlock.ListBlock
        assertEquals("first\nstill first", ol.items[0].text)
        assertEquals(MdBlock.Code("code here"), ol.items[1].blocks.single())
        assertEquals(MdBlock.Paragraph("after"), b[1])
    }

    @Test fun bulletsAndNumbersAtOneIndentAreTwoLists() {
        val b = parse("- a\n1. b")
        assertEquals(2, b.size)
        assertFalse((b[0] as MdBlock.ListBlock).ordered)
        assertTrue((b[1] as MdBlock.ListBlock).ordered)
    }

    @Test fun blankLinesBetweenItemsKeepOneList() {
        val b = parse("- a\n\n- b\n\nafter")
        assertEquals(2, b.size)
        assertEquals(listOf("a", "b"), (b[0] as MdBlock.ListBlock).items.map { it.text })
    }

    @Test fun quotesHoldBlocks() {
        val b = parse("> **Note** this\n> - a\n> - b\nplain")
        val q = b[0] as MdBlock.Quote
        assertEquals(MdBlock.Paragraph("**Note** this"), q.blocks[0])
        assertEquals(listOf("a", "b"), (q.blocks[1] as MdBlock.ListBlock).items.map { it.text })
        assertEquals(MdBlock.Paragraph("plain"), b[1])
    }

    @Test fun fencedCodeKeepsItsLinesAndLanguage() {
        val b = parse("Run:\n```bash\nls -la\n  indented | pipe\n```\n~~~\nx\n~~~")
        assertEquals(MdBlock.Paragraph("Run:"), b[0])
        assertEquals(MdBlock.Code("ls -la\n  indented | pipe", "bash"), b[1])
        assertEquals(MdBlock.Code("x"), b[2])
    }

    @Test fun anUnclosedFenceIsCodeToTheEnd() {
        val b = parse("Here:\n```kotlin\nval x = 1\n# not a heading")
        assertEquals(MdBlock.Code("val x = 1\n# not a heading", "kotlin", open = true), b[1])
        // A shorter fence inside does not close it.
        assertEquals(MdBlock.Code("``", open = true), parse("````\n``").single())
    }

    @Test fun tablesWithAlignmentAndRaggedRows() {
        val b = parse("| Name | Count | Mid |\n|:-----|------:|:---:|\n| a | 1 | x |\n| b \\| c | 2\nafter")
        val t = b[0] as MdBlock.Table
        assertEquals(listOf("Name", "Count", "Mid"), t.header)
        assertEquals(listOf(MdBlock.Align.Start, MdBlock.Align.End, MdBlock.Align.Center), t.align)
        assertEquals(listOf(listOf("a", "1", "x"), listOf("b | c", "2", "")), t.rows)
        assertEquals(MdBlock.Paragraph("after"), b[1])
    }

    @Test fun aTableWhoseSeparatorIsStillComingIsATableAlready() {
        // Streamed piece by piece: the header shows as a table from the separator's first dash on.
        val partial = parse("Totals:\n| A | B |\n|--")
        assertEquals(MdBlock.Table(listOf("A", "B"), listOf(MdBlock.Align.Start, MdBlock.Align.Start), emptyList()), partial[1])
        val more = parse("Totals:\n| A | B |\n|---|---|\n| 1 |")
        assertEquals(listOf(listOf("1", "")), (more[1] as MdBlock.Table).rows)
        // Not at the end any more, an unfinished separator is not a table.
        assertTrue(parse("| A | B |\n|--\nmore").none { it is MdBlock.Table })
        // A header whose separator has a different count is text.
        assertTrue(parse("| A | B |\n|---|\n").none { it is MdBlock.Table })
    }

    @Test fun everyPrefixOfAReplyParses() {
        val reply = """
            # Report

            Some **bold** and `code`.

            1. first
               - nested
            2. second

            > quoted
            > - item

            | Col | N |
            |-----|--:|
            | a   | 1 |

            ```js
            console.log("|")
            ```

            ***
        """.trimIndent()
        for (n in 0..reply.length) {
            val blocks = parse(reply.substring(0, n))
            assertNotNull(blocks)
        }
        val all = parse(reply)
        assertEquals(
            listOf("Heading", "Paragraph", "ListBlock", "Quote", "Table", "Code", "Rule"),
            all.map { it::class.simpleName },
        )
    }

    @Test fun columnWidthsCountWideCharactersTwice() {
        val t = MdBlock.Table(listOf("ab", "名字"), listOf(MdBlock.Align.Start, MdBlock.Align.Start), listOf(listOf("abcde", "x")))
        assertEquals(listOf(5, 4), ChatMarkdown.columnWidths(t))
    }
    @Test fun aPictureOnItsOwnLineIsAnImageBlock() {
        val b = parse(
            "看这张图：\n![贵州 3D 地形图](/home/eric/.ai-space/work/guizhou-terrain.png)\n" +
                "[打开原图（1600 × 1200）](/home/eric/.ai-space/work/guizhou-terrain.png)",
        )
        assertEquals(
            listOf(
                MdBlock.Paragraph("看这张图："),
                MdBlock.Image("贵州 3D 地形图", "/home/eric/.ai-space/work/guizhou-terrain.png"),
                MdBlock.Paragraph("[打开原图（1600 × 1200）](/home/eric/.ai-space/work/guizhou-terrain.png)"),
            ),
            b,
        )
        assertEquals(listOf(MdBlock.Image("", "https://x.test/a.webp")), parse("  ![](https://x.test/a.webp)  "))
        // Inside a line, or with a space in its source, it stays text for the inline pass.
        assertEquals(listOf(MdBlock.Paragraph("see ![a](/a.png) here")), parse("see ![a](/a.png) here"))
        assertEquals(listOf(MdBlock.Paragraph("![a](/my pic.png)")), parse("![a](/my pic.png)"))
        // In a list item it is the item's block.
        val list = parse("- ![a](/a.png)").single() as MdBlock.ListBlock
        assertEquals(listOf(MdBlock.Image("a", "/a.png")), list.items.single().blocks)
        // Half-written, it reads as text until its closing paren comes.
        assertEquals(listOf(MdBlock.Paragraph("![a](/a.pn")), parse("![a](/a.pn"))
    }

    @Test fun picturePathsMapToTheConversationsImageRoute() {
        val path = "/home/eric/.ai-space/work/guizhou-terrain.png"
        assertEquals(
            "/api/agents/assistant/assistant/sessions/s-1/image?path=%2Fhome%2Feric%2F.ai-space%2Fwork%2Fguizhou-terrain.png",
            ReplyImages.source(path, "/api/agents/assistant/assistant", "s-1"),
        )
        // A peer's agent: the hub forwards the same route.
        val peerBase = ChatRoute.base("david/assistant/assistant", "david")!!
        assertEquals(
            "/api/peers/david/agents/assistant/assistant/sessions/a%20b/image?path=%2Ftmp%2F%E5%9B%BE.JPG",
            ReplyImages.source("/tmp/图.JPG", peerBase, "a b"),
        )
        // A web picture as written; nothing to fetch without a conversation, or for another kind of file.
        assertEquals("https://x.test/a.png", ReplyImages.source("https://x.test/a.png", null, null))
        assertNull(ReplyImages.source(path, "/api/agents/a/b", null))
        assertNull(ReplyImages.source(path, null, "s"))
        assertNull(ReplyImages.source("/etc/passwd", "/api/agents/a/b", "s"))
        assertNull(ReplyImages.source("work/a.png", "/api/agents/a/b", "s"))
        assertTrue(listOf("/a.jpeg", "/a.gif", "/a.WebP", "/a.jpg").all { ReplyImages.isPicturePath(it) })
        assertFalse(ReplyImages.isPicturePath("/a.png.txt"))
    }

    @Test fun aCommandBetweenThreeBackticksOnOneLineIsNoCodeBlock() {
        assertEquals(listOf(MdBlock.Paragraph("Run:\n```npm install```\nThen **go**.")), parse("Run:\n```npm install```\nThen **go**."))
    }

    @Test fun oneDashUnderEachColumnMakesATable() {
        val t = parse("|a|b|\n|-|-:|\n|1|2|").single() as MdBlock.Table
        assertEquals(listOf(MdBlock.Align.Start, MdBlock.Align.End), t.align)
        assertEquals(listOf(listOf("1", "2")), t.rows)
    }

    @Test fun aCodeBlockThatOpensOnAnItemsLineLosesTheListsIndent() {
        val ol = parse("1. ```sh\n   if x\n     y\n   ```\n2. b").single() as MdBlock.ListBlock
        assertEquals(MdBlock.Code("if x\n  y", "sh"), ol.items[0].blocks.single())
        assertEquals("b", ol.items[1].text)
        // A line further out than the list keeps all its characters.
        val loose = parse("- a\n  ```\nx = 1\n  ```\n- b").single() as MdBlock.ListBlock
        assertEquals(MdBlock.Code("x = 1"), loose.items[0].blocks.single())
    }

    @Test fun aPictureMayHaveATitleOrAWindowsPath() {
        assertEquals(listOf(MdBlock.Image("a", "/w/a.png")), parse("![a](/w/a.png \"The map\")"))
        assertEquals(listOf(MdBlock.Image("a", "C:\\w\\a.png")), parse("![a](C:\\w\\a.png)"))
        assertTrue(listOf("C:\\w\\a.png", "C:/w/a.png").all { ReplyImages.isPicturePath(it) })
        assertFalse(ReplyImages.isPicturePath("C:a.png"))
    }
}
