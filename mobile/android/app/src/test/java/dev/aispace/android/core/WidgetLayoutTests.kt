package dev.aispace.android.core

import dev.aispace.android.core.WidgetLayout as L
import org.junit.Assert.*
import org.junit.Test
import kotlin.math.abs
import kotlin.math.min
import kotlin.math.round

/**
 * The stepless widget layout, case for case as the web panel's src/web/widgets/widget-layout.test.ts (and the
 * iPhone's WidgetLayoutTests.swift), so the web and the phone place the same cards in the same boxes.
 */
class WidgetLayoutTests {
    private fun F(w: Double, h: Double) = WidgetFrame(w, h)
    private fun near(a: Double, b: Double, eps: Double = 1e-6) = assertTrue("$a ≉ $b", abs(a - b) < eps)

    /** Every invariant of a placement: rows fit, cards never overlap, gaps are exactly the gap, rows line up. */
    private fun checkPlaced(p: WidgetPlaced, frames: List<WidgetFrame>, W: Double) {
        for (row in p.rows) {
            assertTrue(row.sumOf { frames[it].w } <= 1 + 1e-4)
            val boxes = row.map { p.boxes[it] }
            for (k in 1 until boxes.size) near(boxes[k].x - (boxes[k - 1].x + boxes[k - 1].width), L.GAP)
            assertEquals(1, boxes.map { it.height }.toSet().size)
            assertEquals(1, boxes.map { it.y }.toSet().size)
            assertTrue(boxes[0].x >= -1e-9)
            assertTrue(boxes.last().x + boxes.last().width <= W + 0.2)
            for (b in boxes) assertTrue(b.width >= min(L.MIN_W, W) - 1e-6)
        }
        for (r in 1 until p.rows.size) {
            val above = p.boxes[p.rows[r - 1][0]]
            near(p.boxes[p.rows[r][0]].y - (above.y + above.height), L.GAP)
        }
    }

    @Test fun fractionsAndPixels() {
        for (W in listOf(320.0, 720.0, 1100.0, 1440.0, 2560.0)) {
            near(L.pxOf(1.0, W), W)
            near(L.fracOf(L.pxOf(0.37, W), W), 0.37)
            near(L.pxOf(0.5, W) * 2 + L.GAP, W)
            near(L.pxOf(1.0 / 3, W) * 3 + 2 * L.GAP, W)
            near(L.pxOf(0.25, W) + L.pxOf(0.75, W) + L.GAP, W)
        }
    }

    @Test fun minimumWidthAndBounds() {
        near(L.pxOf(L.minFrac(1100.0), 1100.0), L.MIN_W)
        assertEquals(1.0, L.minFrac(180.0), 0.0)
        assertEquals(1.0, L.minFrac(200.0), 0.0)
        assertEquals(0.1, L.minFrac(4000.0), 0.0)
        assertEquals(F(L.minFrac(1100.0), L.MIN_H), L.effective(F(0.05, 50.0), 1100.0))
        assertEquals(F(1.0, L.MAX_H), L.effective(F(3.0, 5000.0), 1100.0))
    }

    @Test fun defaultsFromSizes() {
        assertEquals(2, L.oldColumns(952.0))
        assertEquals(3, L.oldColumns(1100.0))
        assertEquals(1, L.oldColumns(300.0))
        assertEquals(F(1.0 / 3, 300.0), L.defaultFrame("1x1", 1100.0))
        assertEquals(F(2.0 / 3, 300.0), L.defaultFrame("2x1", 1100.0))
        assertEquals(F(1.0, 620.0), L.defaultFrame("2x2", 952.0))
        assertEquals(F(1.0, 300.0), L.defaultFrame("2x1", 300.0))
        assertEquals(F(1.0 / 3, 300.0), L.defaultFrame("weird", 1100.0))
        // A stored frame wins over the default.
        assertEquals(listOf(F(0.5, 400.0), F(2.0 / 3, 300.0)), L.resolveFrames(listOf("1x1" to F(0.5, 400.0), "2x1" to null), 1100.0))
    }

    @Test fun rowsWrapWithRoundingSlack() {
        assertEquals(listOf(listOf(0, 1), listOf(2)), L.breakRows(listOf(0.5, 0.5, 0.5)))
        assertEquals(listOf(listOf(0, 1, 2), listOf(3)), L.breakRows(listOf(1.0 / 3, 1.0 / 3, 1.0 / 3, 1.0)))
        assertEquals(listOf(listOf(0, 1, 2)), L.breakRows(listOf(0.333334, 0.333334, 0.333334)))
        assertEquals(listOf(listOf(0), listOf(1, 2)), L.breakRows(listOf(0.6, 0.5, 0.4)))
        assertEquals(emptyList<List<Int>>(), L.breakRows(emptyList()))
    }

    @Test fun placementAtAnyWidth() {
        val frames = listOf(F(0.5, 300.0), F(0.25, 420.0), F(0.6, 200.0), F(0.4, 260.0), F(1.0, 500.0), F(0.3, 140.0))
        for (W in listOf(400.0, 720.0, 952.0, 1100.0, 1440.0)) {
            val eff = frames.map { L.effective(it, W) }
            for (align in WidgetAlign.entries) {
                val p = L.place(eff, W, align)
                checkPlaced(p, eff, W)
                near(p.height, p.rows.sumOf { p.boxes[it[0]].height } + L.GAP * (p.rows.size - 1))
            }
        }
        val p = L.place(frames, 1100.0)
        assertEquals(listOf(listOf(0, 1), listOf(2, 3), listOf(4), listOf(5)), p.rows)
        assertEquals(420.0, p.boxes[0].height, 0.0)
        // Centred: the free space of a short row is split on both sides.
        val c = L.place(frames, 1100.0, WidgetAlign.center)
        near(c.boxes[0].x, (1100 - (0.75 * 1120 - 20)) / 2)
        near(c.boxes[2].x, 0.0)
    }

    @Test fun aBoundaryMovesBetweenTwoCards() {
        val W = 1100.0
        val frames = listOf(F(0.5, 300.0), F(0.5, 300.0), F(1.0, 300.0))
        val out = L.setWidth(frames, W, 0, L.pxOf(0.5, W) + 112)
        near(out[0].w, 0.6)
        near(out[1].w, 0.4)
        assertEquals(frames[2], out[2])
        checkPlaced(L.place(out, W), out, W)
        near(L.pxOf(L.setWidth(frames, W, 0, 5000.0)[1].w, W), L.MIN_W)
        val tiny = L.setWidth(frames, W, 0, 10.0)
        near(L.pxOf(tiny[0].w, W), L.MIN_W)
        near(tiny[0].w + tiny[1].w, 1.0)
    }

    @Test fun theLastCardGrowsIntoTheFreeSpaceOnly() {
        val W = 1100.0
        val frames = listOf(F(0.5, 300.0), F(0.25, 300.0))
        near(L.setWidth(frames, W, 1, 5000.0)[1].w, 0.5)
        near(L.setWidth(frames, W, 1, L.pxOf(0.4, W))[1].w, 0.4)
        near(L.pxOf(L.setWidth(frames, W, 1, 0.0)[1].w, W), L.MIN_W)
        assertEquals(frames[0], L.setWidth(frames, W, 1, 5000.0)[0])
    }

    @Test fun reflowChangesOnlyThisCard() {
        val W = 1100.0
        val frames = listOf(F(0.5, 300.0), F(0.5, 300.0))
        val out = L.setWidth(frames, W, 0, L.pxOf(0.7, W), reflow = true)
        near(out[0].w, 0.7)
        assertEquals(0.5, out[1].w, 0.0)
        assertEquals(listOf(listOf(0), listOf(1)), L.breakRows(out.map { it.w }))
        assertEquals(1.0, L.setWidth(frames, W, 0, 99999.0, reflow = true)[0].w, 0.0)
    }

    @Test fun aRowsHeightIsSetOnEveryCardOfTheRow() {
        val frames = listOf(F(0.5, 300.0), F(0.5, 200.0), F(1.0, 250.0))
        assertEquals(listOf(412.0, 412.0, 250.0), L.setRowHeight(frames, 1, 412.4).map { it.h })
        assertEquals(listOf(L.MIN_H, L.MIN_H, 250.0), L.setRowHeight(frames, 0, 10.0).map { it.h })
        assertEquals(L.MAX_H, L.setRowHeight(frames, 2, 9999.0)[2].h, 0.0)
    }

    @Test fun snappingToTheNearestCandidate() {
        assertEquals(105.0, L.snapTo(100.0, listOf(93.0, 105.0, 200.0)))
        assertNull(L.snapTo(100.0, listOf(91.0, 109.0)))
        assertEquals(92.0, L.snapTo(100.0, listOf(92.0, 108.0)))
    }

    @Test fun edgeCandidatesAreDivisionsAndOtherRowsEdges() {
        val W = 1100.0
        val frames = listOf(F(0.5, 300.0), F(0.5, 300.0), F(0.3, 300.0), F(0.7, 300.0))
        val c = L.edgeCandidates(L.place(frames, W), W, 0)
        for (f in L.DIVISIONS) assertTrue(c.any { abs(it - L.pxOf(f, W)) < 1e-6 })
        // The other row's boundary: its right edge, and its neighbour's left edge less the gap (the same line).
        assertTrue(c.any { abs(it - L.pxOf(0.3, W)) < 1e-6 })
        // Not the card's own row.
        assertEquals(1, c.count { abs(it - L.pxOf(0.5, W)) < 1e-6 })
        assertEquals(listOf(444.0), L.heightCandidates(L.place(L.setRowHeight(frames, 2, 444.0), W), 0))
    }

    private val messy = listOf(F(0.47, 310.0), F(0.51, 296.0), F(0.29, 500.0), F(0.33, 330.0), F(0.31, 480.0), F(0.9, 200.0))

    @Test fun alignSnapsBoundariesToTwelfths() {
        val W = 1100.0
        val a = L.alignTwelfths(messy, W)
        for (row in L.breakRows(a.map { it.w })) {
            var cum = 0.0
            for (i in row) {
                cum += a[i].w
                near(cum * 12, round(cum * 12))
                assertTrue(a[i].w >= L.minFrac(W) - 1e-9)
            }
        }
        assertEquals(listOf(310.0, 310.0, 500.0, 500.0, 500.0, 200.0), a.map { it.h })
        checkPlaced(L.place(a, W), a, W)
        assertEquals(a, L.alignTwelfths(a, W))
        assertEquals(a.map(L::tidy), L.alignTwelfths(a.map(L::tidy), W).map(L::tidy))
    }

    @Test fun alignKeepsACardAtTheMinimum() {
        val W = 720.0
        val lo = L.minFrac(W)
        val a = L.alignTwelfths(listOf(F(lo, 300.0), F(lo, 300.0), F(1 - 2 * lo, 300.0)), W)
        for (f in a) assertTrue(f.w >= lo - 1e-9)
        assertEquals(a, L.alignTwelfths(a, W))
    }

    @Test fun splitEvenlyFillsRowsWithTheMedianHeight() {
        val W = 1100.0
        val s = L.splitEvenly(messy)
        assertEquals(L.breakRows(messy.map { it.w }), L.breakRows(s.map { it.w }))
        for (row in L.breakRows(s.map { it.w })) for (i in row) near(s[i].w, 1.0 / row.size)
        assertEquals(setOf(310.0), s.map { it.h }.toSet())
        assertEquals(s, L.splitEvenly(s))
        checkPlaced(L.place(s, W), s, W)
        assertEquals(emptyList<WidgetFrame>(), L.splitEvenly(emptyList()))
    }

    @Test fun nearestClassicSizeIn1100() {
        assertEquals("1x1", L.nearestSize(F(1.0 / 3, 300.0)))
        assertEquals("2x1", L.nearestSize(F(L.fracOf(560.0, 1100.0), 479.0)))
        assertEquals("1x2", L.nearestSize(F(L.fracOf(559.0, 1100.0), 480.0)))
        assertEquals("2x2", L.nearestSize(F(1.0, 900.0)))
    }

    @Test fun sizeClassWithHysteresis() {
        assertEquals("1x1", L.sizeClass(null, 559.0, 479.0))
        assertEquals("2x2", L.sizeClass(null, 560.0, 480.0))
        assertEquals("2x2", L.sizeClass("2x2", 550.0, 470.0))
        assertEquals("1x1", L.sizeClass("2x2", 543.0, 463.0))
        assertEquals("1x1", L.sizeClass("1x1", 555.0, 475.0))
        assertEquals("2x1", L.sizeClass("2x1", 550.0, 475.0))
    }

    @Test fun onlyChangedCardsAreWrittenWithTheirUndo() {
        val cards = listOf(LayoutCard("a/w", "1x1"), LayoutCard("b/w", "1x1", F(0.5, 300.0)), LayoutCard("c/w", "2x1"))
        val before = listOf(F(0.5, 300.0), F(0.5, 300.0), F(1.0, 300.0))
        val after = L.setWidth(before, 1100.0, 0, L.pxOf(0.7, 1100.0))
        val (write, undo) = L.framesWrite(cards, before, after)!!
        assertEquals(setOf("a/w", "b/w"), write.frames!!.keys)
        assertEquals(mapOf("a/w" to "2x1", "b/w" to "1x1"), write.sizes)
        assertEquals(LayoutWrite(mapOf("a/w" to null, "b/w" to F(0.5, 300.0)), mapOf("a/w" to "1x1", "b/w" to "1x1")), undo)
        assertNull(L.framesWrite(cards, before, before))
        val applied = L.applyWrite(cards, write)
        assertEquals("2x1", applied[0].size)
        assertEquals(F(0.7, 300.0), applied[0].frame)
        assertEquals(cards, L.applyWrite(applied, undo))
        // A size alone drops the frame, as the server does.
        assertEquals(LayoutCard("a/w", "1x2"), L.applyWrite(applied, LayoutWrite(sizes = mapOf("a/w" to "1x2")))[0])
    }

    @Test fun storedFramesAreRoundedAndBounded() {
        assertEquals(F(0.123457, 334.0), L.tidy(F(0.123456789, 333.6)))
        assertEquals(F(0.1, L.MIN_H), L.tidy(F(0.01, 50.0)))
    }

    @Test fun rowsPerPage() {
        assertEquals(5, L.rowsThatFit(234.0, listOf(32.0, 32.0, 32.0, 32.0, 56.0), 2.0, 1, 26.0))
        assertEquals(5, L.rowsThatFit(200.0, List(9) { 30.0 }, 2.0, 1, 26.0))
        // Mixed heights: a page must fit with its tallest rows.
        assertEquals(2, L.rowsThatFit(130.0, listOf(30.0, 30.0, 30.0, 60.0, 30.0, 30.0), 2.0, 1, 26.0))
        // Two columns: a grid row is as tall as its taller cell.
        assertEquals(10, L.rowsThatFit(200.0, List(20) { 30.0 }, 2.0, 2, 26.0))
        assertEquals(1, L.rowsThatFit(10.0, List(4) { 30.0 }, 2.0, 1, 26.0))
        assertEquals(2, L.rowsThatFit(-50.0, List(4) { 30.0 }, 2.0, 2, 26.0))
        assertEquals(1, L.rowsThatFit(100.0, emptyList(), 2.0, 1, 26.0))
    }

    private val two = listOf(F(0.5, 300.0), F(0.5, 300.0), F(1.0 / 3, 400.0))

    @Test fun theRightEdgeMovesTheBoundaryFreeStopsTheSnapReflowWraps() {
        val W = 1100.0
        val s = L.startResize(two, W, WidgetAlign.start, 0, L.Edge.x)
        val (snapped, guides) = L.resizeTo(s, 5.0, 0.0)
        // The edge starts on the area's half: a 5 move stays within 8 of it and snaps back.
        near(snapped[0].w, 0.5)
        assertEquals(1, guides.x.size)
        val (free, freeGuides) = L.resizeTo(s, 5.0, 0.0, free = true)
        near(L.pxOf(free[0].w, W), L.pxOf(0.5, W) + 5)
        near(free[0].w + free[1].w, 1.0)
        assertTrue(freeGuides.x.isEmpty())
        val (reflow, _) = L.resizeTo(s, 100.0, 0.0, reflow = true, free = true)
        near(L.pxOf(reflow[0].w, W), L.pxOf(0.5, W) + 100)
        near(reflow[1].w, 0.5)
    }

    @Test fun theBottomEdgeSetsTheRowsHeightAndSnapsToAnotherRows() {
        val s = L.startResize(two, 1100.0, WidgetAlign.start, 1, L.Edge.y)
        val (frames, guides) = L.resizeTo(s, 0.0, 96.0)
        assertEquals(listOf(400.0, 400.0, 400.0), frames.map { it.h })
        assertEquals(2, guides.y.size)
        assertEquals(396.0, L.resizeTo(s, 0.0, 96.0, free = true).first[1].h, 0.0)
    }

    @Test fun theLastCardOfACentredRowGrowsTwiceThePointersTravel() {
        val W = 1100.0
        val s = L.startResize(two, W, WidgetAlign.center, 2, L.Edge.x)
        near(L.pxOf(L.resizeTo(s, 50.0, 0.0, free = true).first[2].w, W), L.pxOf(1.0 / 3, W) + 100)
    }

    @Test fun theKeysMoveAHandleAlongItsOwnAxis() {
        assertEquals(8.0 to 0.0, L.keyStep(L.Edge.x, L.Key.right, false))
        assertEquals(0.0 to 0.0, L.keyStep(L.Edge.x, L.Key.down, false))
        assertEquals(0.0 to -1.0, L.keyStep(L.Edge.y, L.Key.up, true))
        assertEquals(-1.0 to 0.0, L.keyStep(L.Edge.xy, L.Key.left, true))
        val f = L.nudge(two, 1100.0, WidgetAlign.start, 0, 8.0, 8.0)
        near(L.pxOf(f[0].w, 1100.0), L.pxOf(0.5, 1100.0) + 8)
        assertEquals(308.0, f[1].h, 0.0)
    }

    @Test fun theWriteAsTheLayoutRouteTakesIt() {
        val w = LayoutWrite(linkedMapOf("a/w" to F(0.5, 300.0), "b/w" to null), mapOf("a/w" to "1x1"), WidgetAlign.center)
        val o = w.json()
        assertEquals(0.5, o.getJSONObject("frames").getJSONObject("a/w").getDouble("w"), 0.0)
        assertTrue(o.getJSONObject("frames").isNull("b/w"))
        assertEquals("1x1", o.getJSONObject("sizes").getString("a/w"))
        assertEquals("center", o.getString("widgetAlign"))
        assertNull(WidgetFrame.from(org.json.JSONObject("""{"w":0,"h":300}""")))
        assertEquals(F(0.5, 300.0), WidgetFrame.from(org.json.JSONObject("""{"w":0.5,"h":300}""")))
    }
}
