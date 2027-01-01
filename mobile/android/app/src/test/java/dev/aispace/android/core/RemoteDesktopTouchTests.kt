package dev.aispace.android.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class RemoteDesktopTouchTests {
    /** A 1000×500 picture fitted on a 1000×1000 stage: it sits from y 250 to 750. */
    private fun view() = DeskView().also { it.layout(1000f, 1000f, 1000f, 500f) }

    private class Recorder : DeskTouch.Out {
        val sent = ArrayList<String>()
        var changes = 0
        override fun pointer(x: Double, y: Double, buttons: Int) {
            sent.add("p ${fmt(x)} ${fmt(y)} $buttons")
        }

        override fun wheel(dx: Double, dy: Double) {
            sent.add("w ${dx.toInt()} ${dy.toInt()}")
        }

        override fun changed() {
            changes++
        }

        /** What the phone was felt for: d a drag, r a right click. */
        var felt = ""
        override fun held(drag: Boolean) {
            felt += if (drag) "d" else "r"
        }

        private fun fmt(d: Double) = String.format(java.util.Locale.ROOT, "%.2f", d)
    }

    private fun touch(mode: DeskPointer = DeskPointer.touch): Pair<DeskTouch, Recorder> {
        val r = Recorder()
        return DeskTouch(view(), 10f, 24f, r).also { it.mode = mode } to r
    }

    @Test fun viewMapsTheStageToThePicture() {
        val v = view()
        assertEquals(0f, v.left)
        assertEquals(250f, v.top)
        assertEquals(0.5 to 0.5, v.fraction(500f, 500f))
        // Off the picture is clamped to its edge.
        assertEquals(0.0 to 0.0, v.fraction(-5f, 0f))
        assertFalse(v.contains(500f, 100f))
        assertEquals(500f to 500f, v.point(0.5, 0.5))
        // Zooming about a point keeps that point of the picture under it.
        v.zoomBy(2f, 250f, 500f)
        assertEquals(2f, v.zoom)
        assertEquals(0.25, v.fraction(250f, 500f).first, 1e-6)
        v.panBy(10_000f, 0f)
        assertEquals(0f, v.left)
        v.zoomBy(100f, 0f, 0f)
        assertEquals(DeskView.MAX_ZOOM, v.zoom)
        v.reset()
        assertEquals(1f, v.zoom)
    }

    @Test fun touchTapClicksWhereTheFingerIs() {
        val (t, r) = touch()
        t.down(1, 250f, 500f, 0)
        assertEquals(500L, t.untilLongPress(0))
        t.up(1, 80)
        assertEquals(listOf("p 0.25 0.50 0", "p 0.25 0.50 1", "p 0.25 0.50 0"), r.sent)
    }

    @Test fun touchLongPressIsARightClick() {
        val (t, r) = touch()
        t.down(1, 500f, 500f, 0)
        t.longPress(200)
        assertTrue(r.sent.isEmpty() && r.felt.isEmpty())
        t.longPress(600)
        t.up(1, 700)
        assertEquals("r", r.felt)
        assertEquals(listOf("p 0.50 0.50 0", "p 0.50 0.50 2", "p 0.50 0.50 0"), r.sent)
    }

    @Test fun aTremblingFingerDoesNotPutTheLongPressOff() {
        val (t, r) = touch()
        t.down(1, 500f, 500f, 1000)
        t.move(1, 503f, 500f)
        assertEquals(100L, t.untilLongPress(1400))
        t.move(1, 499f, 502f)
        assertEquals(0L, t.untilLongPress(1520))
        t.longPress(1520)
        assertEquals(3, r.sent.size)
        assertNull(t.untilLongPress(1520))
        // View only: there is no long press to wait for.
        val (v, _) = touch()
        v.input = false
        v.down(1, 500f, 500f, 0)
        assertNull(v.untilLongPress(600))
    }

    @Test fun aSecondTapNearTheFirstLandsOnItsSpot() {
        val (t, r) = touch()
        fun tap(x: Float, at: Long): String {
            r.sent.clear()
            t.down(1, x, 500f, at - 60)
            t.up(1, at)
            return r.sent.last()
        }
        assertEquals("p 0.25 0.50 0", tap(250f, 1000))
        assertEquals("p 0.25 0.50 0", tap(270f, 1400))
        // Too late, then too far: each where it is.
        assertEquals("p 0.27 0.50 0", tap(270f, 2000))
        assertEquals("p 0.30 0.50 0", tap(300f, 2300))
    }

    @Test fun touchTwoFingersScrollUntilThePictureIsZoomed() {
        val (t, r) = touch()
        fun drag() {
            t.down(1, 400f, 600f, 0)
            t.down(2, 600f, 600f, 0)
            for (y in listOf(580f, 560f, 540f)) {
                t.move(1, 400f, y)
                t.move(2, 600f, y)
            }
            t.up(1, 400)
            t.up(2, 400)
        }
        drag()
        assertTrue(r.sent.isNotEmpty() && r.sent.all { it.startsWith("w") })
        assertEquals(120, r.sent.sumOf { it.split(" ")[2].toInt() })
        // Zoomed, there is somewhere to pan: the machine hears nothing.
        r.sent.clear()
        t.view.zoomBy(4f, 500f, 500f)
        val top = t.view.top
        drag()
        assertTrue(r.sent.isEmpty())
        assertEquals(top - 60f, t.view.top, 0.5f)
    }

    @Test fun touchDragHoldsTheLeftButton() {
        val (t, r) = touch()
        t.down(1, 100f, 500f, 0)
        t.move(1, 105f, 500f)
        assertTrue(r.sent.isEmpty())
        t.move(1, 300f, 500f)
        t.move(1, 500f, 750f)
        t.up(1, 400)
        assertEquals(listOf("p 0.10 0.50 0", "p 0.10 0.50 1", "p 0.30 0.50 1", "p 0.50 1.00 1", "p 0.50 1.00 0"), r.sent)
    }

    @Test fun twoFingerTapIsARightClick() {
        val (t, r) = touch()
        t.down(1, 400f, 500f, 0)
        t.down(2, 600f, 500f, 20)
        t.up(1, 120)
        t.up(2, 130)
        assertEquals(listOf("p 0.50 0.50 0", "p 0.50 0.50 2", "p 0.50 0.50 0"), r.sent)
    }

    @Test fun touchPinchZoomsTheViewAndSendsNothing() {
        val (t, r) = touch()
        t.down(1, 400f, 500f, 0)
        t.down(2, 600f, 500f, 0)
        t.move(2, 800f, 500f)
        t.move(1, 200f, 500f)
        t.up(1, 500)
        t.up(2, 500)
        assertTrue(r.sent.isEmpty())
        assertTrue(t.view.zoom > 2.9f)
        assertTrue(r.changes > 0)
    }

    @Test fun trackpadMovesTheCursorRelatively() {
        val (t, r) = touch(DeskPointer.trackpad)
        t.placeCursor(0.5, 0.5)
        t.down(1, 900f, 900f, 0)
        t.move(1, 920f, 900f)
        // 20 px at 1.5× over a picture 1000 px wide.
        assertEquals(0.53, t.cursorX, 1e-6)
        t.up(1, 300)
        assertEquals(listOf("p 0.53 0.50 0"), r.sent)
        r.sent.clear()
        // A tap clicks at the cursor, wherever the finger is.
        t.down(1, 10f, 10f, 1000)
        t.up(1, 1050)
        assertEquals(listOf("p 0.53 0.50 0", "p 0.53 0.50 1", "p 0.53 0.50 0"), r.sent)
    }

    @Test fun trackpadLongPressThenMoveDrags() {
        val (t, r) = touch(DeskPointer.trackpad)
        t.down(1, 500f, 500f, 0)
        t.longPress(600)
        t.move(1, 600f, 500f)
        t.up(1, 900)
        assertEquals(listOf("p 0.50 0.50 1", "p 0.65 0.50 1", "p 0.65 0.50 0"), r.sent)
        assertEquals("d", r.felt)
    }

    @Test fun trackpadTwoFingersScroll() {
        val (t, r) = touch(DeskPointer.trackpad)
        t.down(1, 400f, 600f, 0)
        t.down(2, 600f, 600f, 0)
        // Both fingers up by 30 px: the content follows, so the page scrolls down.
        for (y in listOf(590f, 580f, 570f)) {
            t.move(1, 400f, y)
            t.move(2, 600f, y)
        }
        t.up(1, 400)
        t.up(2, 400)
        val wheel = r.sent.filter { it.startsWith("w") }
        assertTrue(wheel.isNotEmpty())
        assertEquals(60, wheel.sumOf { it.split(" ")[2].toInt() })
        assertTrue(r.sent.none { it.startsWith("p") })
        assertEquals(1f, t.view.zoom)
    }

    @Test fun viewOnlyPansInsteadOfSending() {
        val (t, r) = touch()
        t.input = false
        t.view.zoomBy(2f, 500f, 500f)
        val before = t.view.left
        t.down(1, 500f, 500f, 0)
        t.move(1, 600f, 500f)
        t.up(1, 100)
        t.down(1, 500f, 500f, 200)
        t.up(1, 250)
        t.down(1, 500f, 500f, 300)
        t.longPress(900)
        t.up(1, 950)
        assertTrue(r.sent.isEmpty())
        assertEquals(before + 100f, t.view.left)
    }

    @Test fun changingModeLetsGoOfADrag() {
        val (t, r) = touch()
        t.down(1, 100f, 500f, 0)
        t.move(1, 300f, 500f)
        t.mode = DeskPointer.trackpad
        assertEquals("p 0.30 0.50 0", r.sent.last())
        assertNull(t.untilLongPress(0))
    }
}
