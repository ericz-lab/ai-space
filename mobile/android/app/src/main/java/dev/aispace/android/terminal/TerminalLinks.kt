package dev.aispace.android.terminal

import dev.aispace.android.core.BareAddress
import dev.aispace.android.terminal.emulator.TerminalBuffer
import dev.aispace.android.terminal.emulator.WcWidth
import java.net.URI

/** An address longer than this many rows is not looked for. */
private const val MAX_ROWS = 20

/**
 * The http or https address drawn at a cell, or null. A line the terminal wrapped is read as the one line it
 * is; [row] counts as the view does, the scrollback's rows below zero.
 */
internal fun TerminalBuffer.addressAt(column: Int, row: Int, columns: Int, rows: Int): URI? {
    val top = -activeTranscriptRows
    if (row < top || row >= rows || column !in 0 until columns) return null
    var first = row
    while (first > top && row - first < MAX_ROWS && getLineWrap(first - 1)) first--
    var last = row
    while (last < rows - 1 && last - row < MAX_ROWS && getLineWrap(last)) last++
    val line = StringBuilder()
    var index = -1
    for (r in first..last) {
        val text = getSelectedText(0, r, columns, r)
        if (r == row) index = charAt(text, column).let { if (it < 0) return null else line.length + it }
        line.append(text)
    }
    return BareAddress.at(line.toString(), index)
}

/** The character drawn at [column] of a row's [text], or -1: a wide one takes two columns, a combining one none. */
private fun charAt(text: String, column: Int): Int {
    var i = 0
    var at = 0
    while (i < text.length) {
        val cp = text.codePointAt(i)
        val width = WcWidth.width(cp).coerceAtLeast(0)
        if (column < at + width) return i
        at += width
        i += Character.charCount(cp)
    }
    return -1
}
