package dev.aispace.android.core

/**
 * Keys for the remote screen: a hardware key or a typed character as the DOM `code` and `key` the
 * host injects (docs/desktop.md#the-socket, desktop-player.ts), and the key row above the soft
 * keyboard. The host types by `code` (a physical key); a character with no key on a US layout goes
 * as `{type:"text"}`, which the host types by its keysym.
 */
object DeskKeys {
    /** One key event to the host. */
    data class Stroke(val code: String, val key: String, val down: Boolean)

    // ------------------------------------------------------------ hardware keys

    /** Android `KeyEvent` key codes (the same numbers as `android.view.KeyEvent.KEYCODE_*`) → DOM codes. */
    val ANDROID: Map<Int, String> = buildMap {
        for (i in 0..9) put(7 + i, "Digit$i")
        for (i in 0 until 26) put(29 + i, "Key${'A' + i}")
        put(19, "ArrowUp"); put(20, "ArrowDown"); put(21, "ArrowLeft"); put(22, "ArrowRight")
        put(55, "Comma"); put(56, "Period")
        put(57, "AltLeft"); put(58, "AltRight"); put(59, "ShiftLeft"); put(60, "ShiftRight")
        put(61, "Tab"); put(62, "Space"); put(66, "Enter"); put(67, "Backspace")
        put(68, "Backquote"); put(69, "Minus"); put(70, "Equal")
        put(71, "BracketLeft"); put(72, "BracketRight"); put(73, "Backslash")
        put(74, "Semicolon"); put(75, "Quote"); put(76, "Slash")
        put(82, "ContextMenu"); put(92, "PageUp"); put(93, "PageDown")
        put(111, "Escape"); put(112, "Delete"); put(113, "ControlLeft"); put(114, "ControlRight")
        put(115, "CapsLock"); put(116, "ScrollLock"); put(117, "MetaLeft"); put(118, "MetaRight")
        put(120, "PrintScreen"); put(121, "Pause"); put(122, "Home"); put(123, "End"); put(124, "Insert")
        for (i in 1..12) put(130 + i, "F$i")
        put(143, "NumLock")
        for (i in 0..9) put(144 + i, "Numpad$i")
        put(154, "NumpadDivide"); put(155, "NumpadMultiply"); put(156, "NumpadSubtract"); put(157, "NumpadAdd")
        put(158, "NumpadDecimal"); put(159, "NumpadComma"); put(160, "NumpadEnter"); put(161, "NumpadEqual")
    }

    /** The DOM code of an Android key code, or null for a key the host has no use for (Back, volume…). */
    fun code(androidKeyCode: Int): String? = ANDROID[androidKeyCode]

    /** The `key` sent with a hardware key: its character when it types one, else empty (as the panel's viewer does). */
    fun keyText(unicodeChar: Int): String =
        if (unicodeChar > 0 && !Character.isISOControl(unicodeChar)) String(Character.toChars(unicodeChar)) else ""

    // ------------------------------------------------------------ typed characters

    /** A character as a key on a US layout: its code and whether Shift makes it. */
    data class Typed(val code: String, val key: String, val shift: Boolean)

    private val UNSHIFTED = mapOf(
        '`' to "Backquote", '-' to "Minus", '=' to "Equal", '[' to "BracketLeft", ']' to "BracketRight",
        '\\' to "Backslash", ';' to "Semicolon", '\'' to "Quote", ',' to "Comma", '.' to "Period", '/' to "Slash",
        ' ' to "Space",
    )
    private val SHIFTED = mapOf(
        '~' to "Backquote", '!' to "Digit1", '@' to "Digit2", '#' to "Digit3", '$' to "Digit4", '%' to "Digit5",
        '^' to "Digit6", '&' to "Digit7", '*' to "Digit8", '(' to "Digit9", ')' to "Digit0", '_' to "Minus",
        '+' to "Equal", '{' to "BracketLeft", '}' to "BracketRight", '|' to "Backslash", ':' to "Semicolon",
        '"' to "Quote", '<' to "Comma", '>' to "Period", '?' to "Slash",
    )

    /** The key that types [c] on a US layout, or null (then it goes as text). */
    fun typed(c: Char): Typed? = when {
        c in 'a'..'z' -> Typed("Key${c.uppercaseChar()}", c.toString(), false)
        c in 'A'..'Z' -> Typed("Key$c", c.toString(), true)
        c in '0'..'9' -> Typed("Digit$c", c.toString(), false)
        c == '\n' || c == '\r' -> Typed("Enter", "", false)
        c == '\t' -> Typed("Tab", "", false)
        UNSHIFTED.containsKey(c) -> Typed(UNSHIFTED.getValue(c), c.toString(), false)
        SHIFTED.containsKey(c) -> Typed(SHIFTED.getValue(c), c.toString(), true)
        else -> null
    }

    /** What typing [text] sends: key strokes for what has a key, text for the runs that have none. */
    sealed class Out {
        data class Keys(val strokes: List<Stroke>) : Out()
        data class Text(val text: String) : Out()
    }

    /**
     * [text] typed with the [held] modifiers (sticky ones from the key row, codes such as
     * `ControlLeft`): each character with a key goes as its strokes, wrapped in the modifiers and in
     * Shift where the character needs it; runs without a key go as one text message (the modifiers
     * cannot apply to them).
     */
    fun type(text: String, held: List<String> = emptyList()): List<Out> {
        val out = ArrayList<Out>()
        val run = StringBuilder()
        fun flush() {
            if (run.isNotEmpty()) out.add(Out.Text(run.toString()))
            run.setLength(0)
        }
        for (c in text) {
            val t = typed(c)
            if (t == null) {
                run.append(c)
                continue
            }
            flush()
            val mods = if (t.shift && "ShiftLeft" !in held && "ShiftRight" !in held) held + "ShiftLeft" else held
            out.add(Out.Keys(press(t.code, t.key, mods)))
        }
        flush()
        return out
    }

    /** A key pressed and let go with [mods] held around it. */
    fun press(code: String, key: String, mods: List<String> = emptyList()): List<Stroke> =
        mods.map { Stroke(it, "", true) } + Stroke(code, key, true) + Stroke(code, key, false) + mods.reversed().map { Stroke(it, "", false) }

    /**
     * [strokes] as the messages of a host that takes `keys`: one for all of them as a rule. The host takes
     * at most 256 at once, so a longer run is cut, where nothing is held if it can be.
     */
    fun groups(strokes: List<Stroke>): List<List<Stroke>> {
        val out = ArrayList<List<Stroke>>()
        var run = ArrayList<Stroke>()
        val down = HashSet<String>()
        for (k in strokes) {
            run.add(k)
            if (k.down) down.add(k.code) else down.remove(k.code)
            if (run.size >= GROUP_MAX || (run.size >= GROUP_MAX / 2 && down.isEmpty())) {
                out.add(run)
                run = ArrayList()
            }
        }
        if (run.isNotEmpty()) out.add(run)
        return out
    }

    /** The most key events of one `keys` message (src/space/desktop/protocol.ts). */
    const val GROUP_MAX = 256

    /** Keys pressed together and let go in reverse, as the panel's toolbar sends Ctrl+Alt+Del. */
    fun combo(codes: List<String>): List<Stroke> = codes.map { Stroke(it, "", true) } + codes.reversed().map { Stroke(it, "", false) }

    // ------------------------------------------------------------ the key row

    sealed interface Kind {
        /** One key, pressed and let go with the sticky modifiers; [repeats] while held (the arrows). */
        data class Code(val code: String, val repeats: Boolean = false) : Kind
        /** Ctrl, Alt, Shift or Super: arms the next key (sticky). */
        data class Modifier(val code: String) : Kind
        /** A combination the panel's Keyboard menu sends. */
        data class Combo(val codes: List<String>) : Kind
    }

    class Key(val id: String, val label: String, val kind: Kind)

    /** The modifiers of the row, in its order. */
    val MODIFIERS = listOf(
        Key("ctrl", "Ctrl", Kind.Modifier("ControlLeft")),
        Key("alt", "Alt", Kind.Modifier("AltLeft")),
        Key("shift", "Shift", Kind.Modifier("ShiftLeft")),
        Key("super", "Super", Kind.Modifier("MetaLeft")),
    )

    /** The row that scrolls: Esc and Tab, the modifiers, the editing keys, the function keys. */
    val ROW: List<Key> = listOf(
        Key("esc", "Esc", Kind.Code("Escape")),
        Key("tab", "Tab", Kind.Code("Tab")),
    ) + MODIFIERS + listOf(
        Key("del", "Del", Kind.Code("Delete")),
        Key("home", "Home", Kind.Code("Home")),
        Key("end", "End", Kind.Code("End")),
        Key("pageUp", "PgUp", Kind.Code("PageUp", repeats = true)),
        Key("pageDown", "PgDn", Kind.Code("PageDown", repeats = true)),
    ) + (1..12).map { Key("f$it", "F$it", Kind.Code("F$it")) }

    /** The arrows, which stay at the right of the row and repeat while held. */
    val ARROWS: List<Key> = listOf(
        Key("left", "←", Kind.Code("ArrowLeft", repeats = true)),
        Key("up", "↑", Kind.Code("ArrowUp", repeats = true)),
        Key("down", "↓", Kind.Code("ArrowDown", repeats = true)),
        Key("right", "→", Kind.Code("ArrowRight", repeats = true)),
    )

    /** The combinations a phone keyboard cannot make, as the panel's Keyboard menu offers them (`SPECIAL_KEYS`). */
    val COMBOS: List<Key> = listOf(
        Key("cad", "Ctrl+Alt+Del", Kind.Combo(listOf("ControlLeft", "AltLeft", "Delete"))),
        Key("super", "Super", Kind.Combo(listOf("MetaLeft"))),
        Key("alttab", "Alt+Tab", Kind.Combo(listOf("AltLeft", "Tab"))),
        Key("esc", "Esc", Kind.Combo(listOf("Escape"))),
        Key("print", "Print Screen", Kind.Combo(listOf("PrintScreen"))),
        Key("taskmgr", "Ctrl+Shift+Esc", Kind.Combo(listOf("ControlLeft", "ShiftLeft", "Escape"))),
    )

    /** A held key repeats after this long, then at this interval (milliseconds), as the terminal's row does. */
    const val REPEAT_DELAY_MS = TerminalKeys.REPEAT_DELAY_MS
    const val REPEAT_INTERVAL_MS = TerminalKeys.REPEAT_INTERVAL_MS
}

/**
 * What the soft keyboard's input connection turns into for the host. A word an input method is still
 * composing (pinyin before it becomes 你好, a kana run before conversion) stays on the phone: nothing is
 * sent while it changes, so the Latin letters typed for it never reach the host. Once the composition
 * ends, by a commit or by the input method finishing it, the result goes as one `{type:"text"}`. Text
 * committed with no composition before it is typed as keys where it has them ([DeskKeys.type]).
 *
 * The phone keeps no text, but an input method keeps its own copy of what it committed and can take a
 * word of it back into composition (`setComposingRegion`: a keyboard that resumes suggestions when
 * Backspace reaches a word, or that corrects one). That word is already on the host, so whatever the
 * composition ends as must replace it there ([Out.Composed.erase] Backspaces first), not be typed after
 * it: otherwise the word arrives twice. The region is taken to end at the cursor, as such a keyboard's
 * does.
 */
class DeskComposer {
    /** The word being composed now; "" when none. */
    var composing: String = ""
        private set

    /** How many characters of the composition are already on the host (a region taken back); 0 when none. */
    var onHost: Int = 0
        private set

    val isComposing: Boolean get() = composing.isNotEmpty()

    /** What the host is sent for one input connection call. */
    sealed class Out {
        /** Typed as keys where it can be, as text where not. */
        data class Typed(val text: String) : Out()
        /** A composed result, sent whole as text after [erase] Backspaces take away what it replaces. */
        data class Composed(val text: String, val erase: Int = 0) : Out()
    }

    /** `setComposingText`: the word changed; nothing goes yet, unless a word taken back was emptied. */
    fun compose(text: String): Out? {
        composing = text
        if (text.isNotEmpty() || onHost == 0) return null
        val erase = onHost
        onHost = 0
        return Out.Composed("", erase)
    }

    /**
     * `setComposingRegion`: the input method takes [length] characters it committed before back into
     * composition. A word it was composing until now stays as it was, so that one goes first.
     */
    fun region(length: Int): Out? {
        val before = finish()
        onHost = length.coerceAtLeast(0)
        return before
    }

    /** Backspace or `deleteSurroundingText` reached the host while a region is held: it is that much shorter. */
    fun deleted(before: Int) {
        if (!isComposing) onHost = (onHost - before.coerceAtLeast(0)).coerceAtLeast(0)
    }

    /** `commitText`: the composition's result as text, or text typed without one. */
    fun commit(text: String): Out? {
        val composed = isComposing || onHost > 0
        val erase = onHost
        composing = ""
        onHost = 0
        if (text.isEmpty()) return if (erase > 0) Out.Composed("", erase) else null
        return if (composed) Out.Composed(text, erase) else Out.Typed(text)
    }

    /** `finishComposingText`: the input method keeps the word as it stands; it goes as text. */
    fun finish(): Out? {
        val word = composing
        val erase = onHost
        composing = ""
        onHost = 0
        // A region taken back and left as it was is on the host already.
        return if (word.isEmpty()) null else Out.Composed(word, erase)
    }

    /** The connection was made again (the keyboard came back): a word left half composed is dropped. */
    fun reset() {
        composing = ""
        onHost = 0
    }
}
