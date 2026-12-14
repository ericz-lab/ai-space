package dev.aispace.android.ui.desktop

import android.annotation.SuppressLint
import android.content.Context
import android.graphics.Rect
import android.text.InputType
import android.view.KeyEvent
import android.view.View
import android.view.inputmethod.BaseInputConnection
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputConnection
import android.view.inputmethod.InputMethodManager
import dev.aispace.android.core.DeskComposer
import dev.aispace.android.core.DeskKeys
import kotlin.math.abs

/**
 * An invisible view that takes the keyboard for the remote screen: the soft keyboard's text (through
 * its own input connection) and a hardware keyboard's keys (KeyEvent → DOM code). It keeps no text of
 * its own: what is typed goes to [onText] at once. A word an input method is composing stays here
 * until the composition ends and then goes whole to [onComposed] ([DeskComposer]), so the Latin
 * letters typed for pinyin never reach the host; key events that arrive while it composes belong to
 * the input method and are not sent either.
 */
@SuppressLint("ViewConstructor")
class DeskKeyInput(context: Context) : View(context) {
    /** Text the soft keyboard typed. */
    var onText: (String) -> Unit = {}

    /** A composed word, once its composition ended: sent as one `{type:"text"}`. */
    var onComposed: (String) -> Unit = {}

    /** A key down or up, with its DOM code and the character it types ("" when none). */
    var onKey: (code: String, key: String, down: Boolean) -> Unit = { _, _, _ -> }

    /** The keys a hardware keyboard holds down, let go when the view loses the keyboard. */
    private val held = LinkedHashSet<String>()

    private val composer = DeskComposer()

    init {
        isFocusable = true
        isFocusableInTouchMode = true
    }

    override fun onCheckIsTextEditor(): Boolean = true

    fun showKeyboard() {
        requestFocus()
        (context.getSystemService(Context.INPUT_METHOD_SERVICE) as InputMethodManager).showSoftInput(this, InputMethodManager.SHOW_IMPLICIT)
    }

    fun hideKeyboard() {
        (context.getSystemService(Context.INPUT_METHOD_SERVICE) as InputMethodManager).hideSoftInputFromWindow(windowToken, 0)
    }

    override fun onCreateInputConnection(outAttrs: EditorInfo): InputConnection {
        outAttrs.inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS
        outAttrs.imeOptions = EditorInfo.IME_FLAG_NO_EXTRACT_UI or EditorInfo.IME_FLAG_NO_FULLSCREEN or EditorInfo.IME_ACTION_NONE
        composer.reset()
        return Connection()
    }

    private inner class Connection : BaseInputConnection(this@DeskKeyInput, false) {
        override fun commitText(text: CharSequence?, newCursorPosition: Int): Boolean {
            send(composer.commit(text?.toString() ?: ""))
            return true
        }

        override fun setComposingText(text: CharSequence?, newCursorPosition: Int): Boolean {
            send(composer.compose(text?.toString() ?: ""))
            return true
        }

        /**
         * A word the input method committed, taken back into composition. The base class would mark a
         * span of its own empty text and the composition's result would then be typed after the word
         * the host already has; the composer replaces it instead.
         */
        override fun setComposingRegion(start: Int, end: Int): Boolean {
            send(composer.region(abs(end - start)))
            return true
        }

        override fun finishComposingText(): Boolean {
            send(composer.finish())
            return true
        }

        override fun deleteSurroundingText(beforeLength: Int, afterLength: Int): Boolean {
            composer.deleted(beforeLength)
            repeat(beforeLength.coerceAtMost(64)) { tap("Backspace") }
            repeat(afterLength.coerceAtMost(64)) { tap("Delete") }
            return true
        }

        // The base class would delete from its own empty text and send nothing (an emoji's Backspace).
        override fun deleteSurroundingTextInCodePoints(beforeLength: Int, afterLength: Int): Boolean =
            deleteSurroundingText(beforeLength, afterLength)

        override fun sendKeyEvent(event: KeyEvent): Boolean {
            if (!composer.isComposing) {
                if (event.keyCode == KeyEvent.KEYCODE_DEL && event.action == KeyEvent.ACTION_DOWN) composer.deleted(1)
                key(event)
            }
            return true
        }

        override fun performEditorAction(actionCode: Int): Boolean {
            tap("Enter")
            return true
        }
    }

    private fun send(out: DeskComposer.Out?) {
        when (out) {
            is DeskComposer.Out.Typed -> onText(out.text)
            is DeskComposer.Out.Composed -> {
                // What it replaces on the host goes first (a word taken back into composition).
                repeat(out.erase.coerceAtMost(64)) { tap("Backspace") }
                if (out.text.isNotEmpty()) onComposed(out.text)
            }
            null -> {}
        }
    }

    private fun tap(code: String) {
        onKey(code, "", true)
        onKey(code, "", false)
    }

    override fun onKeyDown(keyCode: Int, event: KeyEvent): Boolean = (composer.isComposing && DeskKeys.code(keyCode) != null) || key(event) || super.onKeyDown(keyCode, event)

    override fun onKeyUp(keyCode: Int, event: KeyEvent): Boolean = (composer.isComposing && DeskKeys.code(keyCode) != null) || key(event) || super.onKeyUp(keyCode, event)

    /** A key event as the host takes it; false for one it has no use for (Back, volume), left to the system. */
    private fun key(event: KeyEvent): Boolean {
        val code = DeskKeys.code(event.keyCode) ?: return false
        val down = when (event.action) {
            KeyEvent.ACTION_DOWN -> true
            KeyEvent.ACTION_UP -> false
            else -> return true
        }
        if (down) held.add(code) else held.remove(code)
        onKey(code, DeskKeys.keyText(event.getUnicodeChar(event.metaState and KeyEvent.META_CTRL_MASK.inv() and KeyEvent.META_ALT_MASK.inv())), down)
        return true
    }

    /** Keys held when the keyboard goes elsewhere would stay pressed on the machine. */
    fun releaseKeys() {
        for (code in held.toList()) onKey(code, "", false)
        held.clear()
    }

    override fun onFocusChanged(gainFocus: Boolean, direction: Int, previouslyFocusedRect: Rect?) {
        super.onFocusChanged(gainFocus, direction, previouslyFocusedRect)
        if (!gainFocus) releaseKeys()
    }
}
