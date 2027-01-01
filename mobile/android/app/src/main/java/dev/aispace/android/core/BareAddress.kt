package dev.aispace.android.core

import java.net.URI

/**
 * An http or https address written in running text, in a chat reply and in the terminal. It ends where the
 * iPhone client ends it: at a space, a quote, a dash, Chinese, Japanese or Korean, and before the
 * punctuation of the sentence around it.
 */
object BareAddress {
    private val SCHEMES = listOf("https://", "http://")

    private fun word(c: Char) = c in 'a'..'z' || c in 'A'..'Z' || c in '0'..'9'

    private fun ends(c: Char): Boolean =
        c.isWhitespace() || c.isISOControl() || c in "<>\"`{}|\\^" || c == '«' || c == '»' ||
            c in '\u2013'..'\u2027' || c in '\u2500'..'\u259f' || c in '\u3000'..'\u9fff' || c in '\uac00'..'\ud7af' || c in '\uff00'..'\uffef'

    /** Where the address that begins at [at] ends; [at] itself when none begins there. */
    fun end(text: String, at: Int): Int {
        val scheme = SCHEMES.firstOrNull { text.startsWith(it, at, ignoreCase = true) } ?: return at
        if (at > 0 && word(text[at - 1])) return at
        val host = at + scheme.length
        var end = host
        // Two stars or tildes are the marks of a reply, not an address.
        while (end < text.length && !ends(text[end]) && !(text[end] in "*~" && text.getOrNull(end + 1) == text[end])) end++
        end = trimmed(text, host, end)
        return if (end > host && uri(text.substring(at, end)) != null) end else at
    }

    /** Without the punctuation behind it; a bracket stays when the address opened it (`…/wiki/A_(b)`). */
    private fun trimmed(text: String, from: Int, to: Int): Int {
        var end = to
        while (end > from) {
            val c = text[end - 1]
            val open = when (c) {
                ')' -> '('
                ']' -> '['
                else -> null
            }
            val goes = if (open == null) c in ",.;:!?'*" else (from until end).count { text[it] == c } > (from until end).count { text[it] == open }
            if (!goes) return end
            end--
        }
        return end
    }

    /** The address the character at [index] belongs to, or null. */
    fun at(text: String, index: Int): URI? {
        var i = 0
        while (i <= index && i < text.length) {
            val end = end(text, i)
            if (index in i until end) return uri(text.substring(i, end))
            i = maxOf(end, i + 1)
        }
        return null
    }

    private fun uri(address: String): URI? =
        Urls.parse(address)?.takeIf { !it.host.isNullOrEmpty() && it.scheme?.lowercase() in setOf("http", "https") }
}
