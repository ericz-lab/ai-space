package dev.aispace.android.core

/**
 * The block structure of an agent's Markdown reply, as the web chat lays it out
 * (src/web/chat-markdown.ts `mdHtml`) and the iPhone client draws it (ChatMarkdownText.swift):
 * headings, paragraphs, ordered and unordered lists (nested by indent), block quotes, fenced code,
 * tables, rules and pictures on a line of their own (`![alt](src)`). Inline styles stay in the text of each block; the view draws them.
 *
 * A reply is parsed again on every streamed piece, so a half-written one must read as what it
 * will become: an unclosed fence is a code block to the end (marked [MdBlock.Code.open]), and a
 * table whose separator row is still being written is a table with its header only, not a
 * paragraph that turns into a table a moment later. Nothing here throws on any input.
 */
sealed class MdBlock {
    data class Paragraph(val text: String) : MdBlock()
    data class Heading(val level: Int, val text: String) : MdBlock()

    /** A fenced block: [language] is the fence's info word; [open] while its closing fence has not come. */
    data class Code(val text: String, val language: String = "", val open: Boolean = false) : MdBlock()
    data class Quote(val blocks: List<MdBlock>) : MdBlock()

    /** A list: [start] is the first number of an ordered one. */
    data class ListBlock(val ordered: Boolean, val start: Int, val items: List<Item>) : MdBlock()

    /** A list item: its first paragraph's text and what is nested under it (lists, code, more paragraphs). */
    data class Item(val text: String, val blocks: List<MdBlock> = emptyList())

    enum class Align { Start, Center, End }

    /** A table: every row has as many cells as [header]. */
    data class Table(val header: List<String>, val align: List<Align>, val rows: List<List<String>>) : MdBlock()
    data object Rule : MdBlock()

    /**
     * A picture on a line of its own, `![alt](src)`: [src] as written, an http(s) URL or a path on
     * the agent's machine; [ReplyImages.source] says where it is fetched from.
     */
    data class Image(val alt: String, val src: String) : MdBlock()
}

/**
 * Where a picture a reply names is fetched from, as the panel's chat does (src/web/chat-markdown.ts
 * `imageSrc`): an http(s) URL as written; an absolute path (`/w/a.png`, `C:/w/a.png`) to a PNG, JPEG, GIF or WebP on the
 * agent's machine through the conversation's image route,
 * `<agent base>/sessions/:sid/image?path=` (src/space/agents/reply-images.ts), which the hub
 * forwards for a peer's agent since the base is then `/api/peers/<peer>/agents/...`.
 */
object ReplyImages {
    private val picturePath = Regex("^(?:/|[a-z]:[\\\\/])[^\\x00]*\\.(?:png|jpe?g|gif|webp)$", RegexOption.IGNORE_CASE)

    fun isWeb(src: String): Boolean = src.startsWith("http://", ignoreCase = true) || src.startsWith("https://", ignoreCase = true)

    /** Whether [path] is an absolute path to a picture the image route may serve. */
    fun isPicturePath(path: String): Boolean = path.length <= 1024 && picturePath.matches(path)

    /** The image route of [path] in the conversation [session] of the agent at [base] (`/api[/peers/<p>]/agents/<app>/<name>`). */
    fun route(base: String, session: String, path: String): String =
        "$base/sessions/${SpacePath.escape(session)}/image?path=${SpacePath.escape(path)}"

    /**
     * Where [src] is fetched from: the URL itself for http(s), the image route for a picture path
     * when the agent's [base] and the conversation's [session] are known, else null (the
     * Markdown then shows as written).
     */
    fun source(src: String, base: String?, session: String?): String? = when {
        isWeb(src) -> src
        isPicturePath(src) && !base.isNullOrEmpty() && !session.isNullOrEmpty() -> route(base, session, src)
        else -> null
    }
}

object ChatMarkdown {
    /** With a backtick after them, three are inline code (```` ```npm install``` ````). */
    private val fence = Regex("^(`{3,}(?=[^`]*$)|~{3,})\\s*([^`\\s]*).*$")
    private val heading = Regex("^(#{1,6})\\s+(.*?)\\s*#*\\s*$")
    private val rule = Regex("^(?:-[ \\t]*){3,}$|^(?:\\*[ \\t]*){3,}$|^(?:_[ \\t]*){3,}$")
    private val listItem = Regex("^(\\s*)([-+*]|\\d{1,9}[.)])\\s+(.*)$")
    /** An empty list item (`-` or `1.` alone on its line), the way one is written before its words come. */
    private val emptyItem = Regex("^(\\s*)([-+*]|\\d{1,9}[.)])\\s*$")
    private val separatorCell = Regex("^:?-+:?$")
    /** A separator row still being written: only pipes, colons, dashes and spaces, with a pipe and a dash. */
    private val partialSeparator = Regex("^[\\s|:\\-]*$")
    /** A picture alone on its line: `![alt](src)`, the source without spaces, a title after it left out. */
    private val image = Regex("^!\\[([^\\]]*)\\]\\(([^)\\s]+)(?:\\s+(?:\"[^\"]*\"|'[^']*'))?\\s*\\)$")

    fun parse(source: String): List<MdBlock> = try {
        blocks(source.replace("\r\n", "\n").replace('\r', '\n').split("\n"), atEnd = true)
    } catch (e: RuntimeException) {
        // Never lose a reply to a parsing slip: it shows as written.
        listOf(MdBlock.Paragraph(source))
    }

    private fun indentOf(line: String): Int {
        var n = 0
        for (c in line) {
            when (c) {
                ' ' -> n += 1
                '\t' -> n += 4
                else -> return n
            }
        }
        return n
    }

    /** The table's cells of one row: outer pipes dropped, escaped pipes kept as text. */
    fun cells(line: String): List<String> {
        var s = line.trim()
        if (s.startsWith("|")) s = s.substring(1)
        if (s.endsWith("|") && !s.endsWith("\\|")) s = s.substring(0, s.length - 1)
        val out = ArrayList<String>()
        val cell = StringBuilder()
        var i = 0
        while (i < s.length) {
            val c = s[i]
            if (c == '\\' && i + 1 < s.length && s[i + 1] == '|') {
                cell.append('|')
                i += 2
                continue
            }
            if (c == '|') {
                out.add(cell.toString().trim())
                cell.setLength(0)
            } else {
                cell.append(c)
            }
            i += 1
        }
        out.add(cell.toString().trim())
        return out
    }

    private fun align(cell: String): MdBlock.Align = when {
        cell.startsWith(":") && cell.endsWith(":") -> MdBlock.Align.Center
        cell.endsWith(":") -> MdBlock.Align.End
        else -> MdBlock.Align.Start
    }

    private fun isSeparator(line: String): Boolean {
        if (!line.contains('-')) return false
        val c = cells(line)
        return c.isNotEmpty() && c.all { separatorCell.matches(it) }
    }

    /**
     * Whether [lines] from [at] start a block other than a paragraph, so a paragraph ends before it.
     * [last] says the source ends at the line after [at] (a streamed reply's last line).
     */
    private fun startsBlock(lines: List<String>, at: Int, atEnd: Boolean): Boolean {
        val line = lines[at]
        val t = line.trim()
        if (t.isEmpty()) return true
        if (fence.matches(t) || heading.matches(t) || rule.matches(t) || image.matches(t) || t.startsWith(">")) return true
        if (listItem.matches(line)) return true
        return tableAt(lines, at, atEnd) != null
    }

    /** The table that starts at [at]: its header, its separator, and whether the separator is still being written. */
    private fun tableAt(lines: List<String>, at: Int, atEnd: Boolean): Pair<List<String>, List<MdBlock.Align>>? {
        val line = lines[at]
        if (!line.contains('|')) return null
        val next = lines.getOrNull(at + 1) ?: return null
        val header = cells(line)
        if (isSeparator(next)) {
            val sep = cells(next)
            if (sep.size == header.size) return header to sep.map { align(it) }
            // Fewer cells on the source's last line: the separator is still being written.
            if (!(atEnd && at + 2 == lines.size && sep.size < header.size && header.size > 1)) return null
        }
        // The separator is the source's last line and still coming: the header shows as the table it starts.
        val streaming = atEnd && at + 2 == lines.size && next.trim().isNotEmpty() && next.contains('|') &&
            next.contains('-') && partialSeparator.matches(next)
        if (streaming && header.size > 1) return header to header.map { MdBlock.Align.Start }
        return null
    }

    private fun blocks(lines: List<String>, atEnd: Boolean): List<MdBlock> {
        val out = ArrayList<MdBlock>()
        var i = 0
        while (i < lines.size) {
            val line = lines[i]
            val t = line.trim()
            if (t.isEmpty()) {
                i += 1
                continue
            }
            // Fenced code: everything up to a closing fence of the same mark, at least as long.
            fence.matchEntire(t)?.let { m ->
                val mark = m.groupValues[1]
                val code = ArrayList<String>()
                val indent = indentOf(line)
                var j = i + 1
                var closed = false
                while (j < lines.size) {
                    val c = lines[j].trim()
                    if (c.length >= mark.length && c.all { it == mark[0] }) {
                        closed = true
                        break
                    }
                    // A fence inside a list keeps its lines' own indent past the fence's.
                    val raw = lines[j]
                    code.add(if (indent > 0 && indentOf(raw) >= indent) raw.drop(dropFor(raw, indent)) else raw)
                    j += 1
                }
                out.add(MdBlock.Code(code.joinToString("\n"), m.groupValues[2], open = !closed))
                i = if (closed) j + 1 else lines.size
                return@let
            } ?: run {
                heading.matchEntire(t)?.let { m ->
                    out.add(MdBlock.Heading(m.groupValues[1].length, m.groupValues[2]))
                    i += 1
                    return@run
                }
                if (rule.matches(t)) {
                    out.add(MdBlock.Rule)
                    i += 1
                    return@run
                }
                image.matchEntire(t)?.let { m ->
                    out.add(MdBlock.Image(m.groupValues[1], m.groupValues[2]))
                    i += 1
                    return@run
                }
                tableAt(lines, i, atEnd)?.let { (header, align) ->
                    val rows = ArrayList<List<String>>()
                    var j = i + 2
                    while (j < lines.size && lines[j].contains('|') && lines[j].trim().isNotEmpty()) {
                        val row = cells(lines[j])
                        rows.add(header.indices.map { row.getOrNull(it) ?: "" })
                        j += 1
                    }
                    out.add(MdBlock.Table(header, align, rows))
                    i = j
                    return@run
                }
                if (t.startsWith(">")) {
                    val quoted = ArrayList<String>()
                    var j = i
                    while (j < lines.size && lines[j].trim().startsWith(">")) {
                        val q = lines[j].trim().removePrefix(">")
                        quoted.add(if (q.startsWith(" ")) q.substring(1) else q)
                        j += 1
                    }
                    out.add(MdBlock.Quote(blocks(quoted, atEnd && j == lines.size)))
                    i = j
                    return@run
                }
                if (listItem.matches(line) || (emptyItem.matches(line) && i == lines.size - 1 && atEnd)) {
                    i = list(lines, i, atEnd, out)
                    return@run
                }
                // A paragraph: the lines up to a blank one or the start of another block, breaks kept.
                val para = ArrayList<String>()
                var j = i
                while (j < lines.size && (j == i || !startsBlock(lines, j, atEnd))) {
                    para.add(lines[j].trim())
                    j += 1
                }
                out.add(MdBlock.Paragraph(para.joinToString("\n")))
                i = j
            }
        }
        return out
    }

    /** How many characters of [line] make [indent] columns of its leading space, or all there is of it. */
    private fun dropFor(line: String, indent: Int): Int {
        var cols = 0
        var n = 0
        while (n < line.length && cols < indent && (line[n] == ' ' || line[n] == '\t')) {
            cols += if (line[n] == '\t') 4 else 1
            n += 1
        }
        return n
    }

    /**
     * One list from [start]: items at its indent, each with the lines indented deeper (or a lazy
     * continuation of its text) parsed as its own blocks. Returns the line after the list.
     */
    private fun list(lines: List<String>, start: Int, atEnd: Boolean, out: MutableList<MdBlock>): Int {
        val first = listItem.matchEntire(lines[start]) ?: emptyItem.matchEntire(lines[start])!!
        val base = indentOf(lines[start])
        val ordered = first.groupValues[2][0].isDigit()
        val number = if (ordered) first.groupValues[2].dropLast(1).toIntOrNull() ?: 1 else 1
        val items = ArrayList<MdBlock.Item>()
        var i = start
        while (i < lines.size) {
            val m = listItem.matchEntire(lines[i]) ?: (if (atEnd && i == lines.size - 1) emptyItem.matchEntire(lines[i]) else null) ?: break
            val indent = indentOf(lines[i])
            if (indent < base || indent > base + 1) break
            // A switch between numbers and bullets at the same indent starts another list.
            if (m.groupValues[2][0].isDigit() != ordered) break
            val text = if (m.groupValues.size > 3) m.groupValues[3] else ""
            val body = ArrayList<String>()
            body.add(text)
            // What belongs to this item: deeper lines, and blank lines followed by a deeper one.
            var openFence: Char? = fence.matchEntire(text.trim())?.let { it.groupValues[1][0] }
            // The code of a block that opens on the item's own line stands under the fence, past the marker.
            val inner = if (openFence != null) indentOf(lines[i]) + lines[i].trimStart().length - text.length else indent + 2
            var j = i + 1
            var deepSeen = false
            while (j < lines.size) {
                val l = lines[j]
                val lt = l.trim()
                if (openFence != null) {
                    body.add(l.drop(dropFor(l, inner)))
                    if (lt.length >= 3 && lt.all { it == openFence }) openFence = null
                    j += 1
                    continue
                }
                if (lt.isEmpty()) {
                    val next = (j + 1 until lines.size).firstOrNull { lines[it].trim().isNotEmpty() }
                    if (next != null && indentOf(lines[next]) >= inner) {
                        body.add("")
                        deepSeen = true
                        j += 1
                        continue
                    }
                    break
                }
                val deeper = indentOf(l) >= inner
                // A line under the item's text that starts nothing new continues it.
                val lazy = !deeper && !deepSeen && !startsBlock(lines, j, atEnd)
                if (!deeper && !lazy) break
                if (deeper) deepSeen = true
                fence.matchEntire(lt)?.let { openFence = it.groupValues[1][0] }
                body.add(if (deeper) l.drop(dropFor(l, inner)) else lt)
                j += 1
            }
            val nested = blocks(body, atEnd && j == lines.size)
            val lead = nested.firstOrNull() as? MdBlock.Paragraph
            items.add(
                if (lead != null && text.isNotBlank()) MdBlock.Item(lead.text, nested.drop(1))
                else MdBlock.Item("", nested),
            )
            i = j
            // Blank lines between two items of this list keep it one list.
            if (i < lines.size && lines[i].trim().isEmpty()) {
                val next = (i until lines.size).firstOrNull { lines[it].trim().isNotEmpty() } ?: break
                val nm = listItem.matchEntire(lines[next]) ?: break
                if (indentOf(lines[next]) !in base..base + 1 || nm.groupValues[2][0].isDigit() != ordered) break
                i = next
            }
        }
        out.add(MdBlock.ListBlock(ordered, number, items))
        return i
    }

    /**
     * How wide each column wants to be, in characters on one line: its longest cell, a CJK
     * character or an emoji counting as two (ChatMarkdown.swift `tableColumnWidths`).
     */
    fun columnWidths(table: MdBlock.Table): List<Int> = table.header.indices.map { index ->
        (listOf(table.header) + table.rows).maxOf { row -> width(row.getOrNull(index) ?: "") }
    }

    fun width(text: String): Int {
        var n = 0
        var i = 0
        while (i < text.length) {
            val cp = text.codePointAt(i)
            n += if (cp >= 0x2E80) 2 else 1
            i += Character.charCount(cp)
        }
        return n
    }
}

/** Which marks inside a line are emphasis and which belong to a name or a path, as the panel reads them (src/web/chat-markdown.ts). */
object InlineMarks {
    /** A path on Windows up to its last backslash: a drive or `\\server`, a folder's name of a few words too. */
    private val windowsPath = Regex(
        "(?:[A-Za-z]:|\\\\\\\\(?:\\\\\\\\)?[A-Za-z0-9][\\w.$-]*)\\\\(?:(?:\\*{1,2}|[^\\\\\\s:*?|`]*(?: [^\\\\\\s:*?|\\[\\]`]+){0,3})\\\\)*",
    ).toPattern()
    private val title = Regex("\\s+(?:\"[^\"]*\"|'[^']*')$")

    private fun slash(c: Char?) = c == '/' || c == '\\'
    private fun word(c: Char?) = c != null && (c in 'a'..'z' || c in 'A'..'Z' || c in '0'..'9')
    private fun space(c: Char?) = c == null || c.isWhitespace()

    /** Whether the [mark] (`**`, `__`, `*` or `_`) at [at] may begin emphasis. */
    fun opens(text: String, at: Int, mark: String): Boolean {
        val before = text.getOrNull(at - 1)
        val after = text.getOrNull(at + mark.length)
        val next = text.getOrNull(at + mark.length + 1)
        if (space(after)) return false
        return when (mark) {
            "**" -> !(slash(before) && (slash(after) || after!! in ".,;:)]|，。、；：）")) && !(slash(after) && next == '*')
            "__" -> !word(before) && !slash(before)
            "*" -> !slash(before) && !(after == '.' && word(next))
            else -> before == null || !before.isLetterOrDigit()
        }
    }

    private fun closes(text: String, at: Int, mark: String): Boolean {
        val before = text.getOrNull(at - 1)
        val after = text.getOrNull(at + mark.length)
        if (space(before)) return false
        return when (mark) {
            "**" -> !(slash(before) && slash(after))
            "__" -> !word(after) && !slash(after) && !(after == '.' && word(text.getOrNull(at + 3)))
            "*" -> !slash(before) && before != '*' && after != '*'
            else -> before != '_' && (after == null || !after.isLetterOrDigit() && after != '_')
        }
    }

    /** Where the emphasis a [mark] at [at] begins ends, or -1. */
    fun end(text: String, at: Int, mark: String): Int {
        if (!opens(text, at, mark)) return -1
        var end = text.indexOf(mark, at + mark.length + 1)
        while (end >= 0 && !closes(text, end, mark)) end = text.indexOf(mark, end + 1)
        return end
    }

    /** Whether [path] begins with a drive (`C:/`), so it names a file and no address. */
    fun isDrive(path: String): Boolean = word(path.getOrNull(0)) && path.getOrNull(1) == ':' && slash(path.getOrNull(2))

    /** Where the Windows path at [at] ends, after its last backslash; [at] itself when none begins there. */
    fun pathEnd(text: String, at: Int): Int {
        val drive = text[at] != '\\' && text.getOrNull(at + 1) == ':'
        if (!drive && !(text[at] == '\\' && text.getOrNull(at + 1) == '\\')) return at
        val before = text.getOrNull(at - 1)
        if (word(before) || before == '\\') return at
        val m = windowsPath.matcher(text).region(at, text.length)
        return if (m.lookingAt()) m.end() else at
    }

    /** A Windows path with two backslashes written for one read as one, save the pair a server's name begins with. */
    fun path(written: String): String {
        val start = written.takeWhile { it == '\\' }.length
        return (if (start >= 2) "\\\\" else "") + written.drop(if (start >= 2) start else 0).replace("\\\\", "\\")
    }

    /** A link's target without the title after it (`https://… "The docs"`). */
    fun target(written: String): String {
        val url = written.trim().replace(title, "")
        return if (url.isNotEmpty() && pathEnd(url, 0) > 0) path(url) else url
    }
}
