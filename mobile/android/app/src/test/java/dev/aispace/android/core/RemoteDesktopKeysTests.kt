package dev.aispace.android.core

import dev.aispace.android.core.DeskKeys.Out
import dev.aispace.android.core.DeskKeys.Stroke
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class RemoteDesktopKeysTests {
    @Test fun mapsHardwareKeysToDomCodes() {
        // android.view.KeyEvent numbers.
        assertEquals("KeyA", DeskKeys.code(29))
        assertEquals("KeyZ", DeskKeys.code(54))
        assertEquals("Digit0", DeskKeys.code(7))
        assertEquals("Enter", DeskKeys.code(66))
        assertEquals("Backspace", DeskKeys.code(67))
        assertEquals("Delete", DeskKeys.code(112))
        assertEquals("ControlLeft", DeskKeys.code(113))
        assertEquals("MetaLeft", DeskKeys.code(117))
        assertEquals("F1", DeskKeys.code(131))
        assertEquals("F12", DeskKeys.code(142))
        assertEquals("ArrowLeft", DeskKeys.code(21))
        // Back and the volume keys stay with the phone.
        assertNull(DeskKeys.code(4))
        assertNull(DeskKeys.code(24))
        assertEquals("a", DeskKeys.keyText('a'.code))
        assertEquals("", DeskKeys.keyText(0))
        assertEquals("", DeskKeys.keyText('\n'.code))
    }

    @Test fun typesCharactersAsKeysOnAUsLayout() {
        assertEquals(DeskKeys.Typed("KeyA", "a", false), DeskKeys.typed('a'))
        assertEquals(DeskKeys.Typed("KeyA", "A", true), DeskKeys.typed('A'))
        assertEquals(DeskKeys.Typed("Digit2", "@", true), DeskKeys.typed('@'))
        assertEquals(DeskKeys.Typed("Enter", "", false), DeskKeys.typed('\n'))
        assertNull(DeskKeys.typed('é'))
    }

    @Test fun typesTextAsStrokesAndTextRuns() {
        val out = DeskKeys.type("aB你好.")
        assertEquals(4, out.size)
        assertEquals(Out.Keys(listOf(Stroke("KeyA", "a", true), Stroke("KeyA", "a", false))), out[0])
        assertEquals(
            Out.Keys(listOf(Stroke("ShiftLeft", "", true), Stroke("KeyB", "B", true), Stroke("KeyB", "B", false), Stroke("ShiftLeft", "", false))),
            out[1],
        )
        assertEquals(Out.Text("你好"), out[2])
        assertEquals(Out.Keys(listOf(Stroke("Period", ".", true), Stroke("Period", ".", false))), out[3])
    }

    @Test fun stickyModifiersWrapTheNextKey() {
        assertEquals(
            listOf(Stroke("ControlLeft", "", true), Stroke("KeyC", "c", true), Stroke("KeyC", "c", false), Stroke("ControlLeft", "", false)),
            (DeskKeys.type("c", listOf("ControlLeft"))[0] as Out.Keys).strokes,
        )
        // Shift held already is not pressed twice.
        assertEquals(
            listOf(Stroke("ShiftLeft", "", true), Stroke("KeyC", "C", true), Stroke("KeyC", "C", false), Stroke("ShiftLeft", "", false)),
            (DeskKeys.type("C", listOf("ShiftLeft"))[0] as Out.Keys).strokes,
        )
        assertEquals(
            listOf(Stroke("ControlLeft", "", true), Stroke("AltLeft", "", true), Stroke("Delete", "", true), Stroke("Delete", "", false), Stroke("AltLeft", "", false), Stroke("ControlLeft", "", false)),
            DeskKeys.press("Delete", "", listOf("ControlLeft", "AltLeft")),
        )
        assertEquals(DeskKeys.press("Delete", "", listOf("ControlLeft", "AltLeft")), DeskKeys.combo(listOf("ControlLeft", "AltLeft", "Delete")))
    }

    @Test fun theRowHasThePanelsKeys() {
        val ids = DeskKeys.ROW.map { it.id }
        for (k in listOf("esc", "tab", "ctrl", "alt", "shift", "super", "f1", "f12")) assert(k in ids) { k }
        assertEquals(listOf("ArrowLeft", "ArrowUp", "ArrowDown", "ArrowRight"), DeskKeys.ARROWS.map { (it.kind as DeskKeys.Kind.Code).code })
        assert(DeskKeys.ARROWS.all { (it.kind as DeskKeys.Kind.Code).repeats })
        assertEquals(listOf("cad", "super", "alttab", "esc", "print", "taskmgr"), DeskKeys.COMBOS.map { it.id })
    }

    @Test fun aComposedWordGoesWholeAsTextOnceItsCompositionEnds() {
        val c = DeskComposer()
        // Pinyin: the letters stay on the phone while the input method composes.
        c.compose("n")
        c.compose("ni")
        c.compose("nih")
        assertTrue(c.isComposing)
        assertEquals(DeskComposer.Out.Composed("你好"), c.commit("你好"))
        assertFalse(c.isComposing)
        // Text with no composition before it is typed as keys.
        assertEquals(DeskComposer.Out.Typed("a"), c.commit("a"))
        // An input method that ends the composition keeping the word: the word goes, once.
        c.compose("にほん")
        assertEquals(DeskComposer.Out.Composed("にほん"), c.finish())
        assertNull(c.finish())
        // A composition taken back to nothing, then committed empty, sends nothing.
        c.compose("x")
        c.compose("")
        assertNull(c.commit(""))
        // A keyboard that came back drops a half-composed word.
        c.compose("zh")
        c.reset()
        assertNull(c.finish())
    }

    @Test fun aWordTakenBackIntoCompositionReplacesItselfOnTheHost() {
        val c = DeskComposer()
        // "hello " went out as keys; Backspace took the space away on the host.
        assertEquals(DeskComposer.Out.Typed("hello "), c.commit("hello "))
        c.deleted(1)
        // The keyboard resumes the word it remembers, then Backspace edits it there.
        assertNull(c.region(5))
        assertNull(c.compose("hell"))
        assertEquals(5, c.onHost)
        // The result replaces the five letters the host has: never "hellohell ".
        assertEquals(DeskComposer.Out.Composed("hell ", erase = 5), c.commit("hell "))
        assertEquals(0, c.onHost)

        // Finished as it stands after an edit: the same replacement.
        c.region(3)
        c.compose("the")
        assertEquals(DeskComposer.Out.Composed("the", erase = 3), c.finish())

        // Taken back and left as it was: the host already shows it.
        c.region(4)
        assertNull(c.finish())
        assertNull(c.commit(""))

        // Taken back and emptied: the word goes from the host at once.
        c.region(2)
        c.compose("o")
        assertEquals(DeskComposer.Out.Composed("", erase = 2), c.compose(""))
        assertNull(c.finish())

        // Backspaces on the host while only a region is held shorten it.
        c.region(4)
        c.deleted(1)
        assertEquals(DeskComposer.Out.Composed("ok", erase = 3), c.commit("ok"))

        // A region over a word still being composed: that word goes first, as it stood.
        c.compose("nihao")
        assertEquals(DeskComposer.Out.Composed("nihao"), c.region(3))
        assertEquals(3, c.onHost)
        c.reset()
        assertEquals(0, c.onHost)
        assertEquals(DeskComposer.Out.Typed("a"), c.commit("a"))
    }

    @Test fun keysThatBelongTogetherGoTogether() {
        val combo = DeskKeys.combo(listOf("ControlLeft", "AltLeft", "Delete"))
        assertEquals(listOf(combo), DeskKeys.groups(combo))
        assertTrue(DeskKeys.groups(emptyList()).isEmpty())
        // A long run is cut where nothing is held.
        val long = List(100) { DeskKeys.press("KeyA", "A", listOf("ShiftLeft")) }.flatten()
        val runs = DeskKeys.groups(long)
        assertEquals(long, runs.flatten())
        assertEquals(listOf(128, 128, 128, 16), runs.map { it.size })
        for (run in runs) assertEquals(run.count { it.down }, run.count { !it.down })
        // A key held through all of it: the host's limit still counts.
        val held = listOf(DeskKeys.Stroke("ShiftLeft", "", true)) + List(300) { DeskKeys.Stroke("KeyA", "A", it % 2 == 0) }
        assertEquals(listOf(256, 45), DeskKeys.groups(held).map { it.size })
    }
}
