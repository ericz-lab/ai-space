package dev.aispace.android.core

import kotlin.math.abs
import kotlin.math.hypot

/**
 * Where the remote picture sits on the phone's stage: its size for the scale ([DeskRules.pictureSize])
 * times the phone's own zoom, centred along an axis where it is smaller than the stage and panned
 * (within its edges) where it is larger. Pixels of the stage. Pointer positions go to the host as
 * fractions of the picture, so they are right at any scale and zoom.
 */
class DeskView(
    var stageW: Float = 0f,
    var stageH: Float = 0f,
    var baseW: Float = 0f,
    var baseH: Float = 0f,
) {
    var zoom = 1f
        private set
    private var offX = 0f
    private var offY = 0f

    val width: Float get() = baseW * zoom
    val height: Float get() = baseH * zoom
    val left: Float get() = if (width <= stageW) (stageW - width) / 2 else offX.coerceIn(stageW - width, 0f)
    val top: Float get() = if (height <= stageH) (stageH - height) / 2 else offY.coerceIn(stageH - height, 0f)

    /** A new stage or picture size; the zoom stays, the offsets are clamped again. */
    fun layout(stageW: Float, stageH: Float, baseW: Float, baseH: Float) {
        val keepCentre = this.baseW == 0f || this.stageW == 0f
        this.stageW = stageW
        this.stageH = stageH
        this.baseW = baseW
        this.baseH = baseH
        if (keepCentre) reset() else clamp()
    }

    fun reset() {
        zoom = 1f
        offX = 0f
        offY = 0f
    }

    /** The point of the picture at a point of the stage, as fractions clamped to the picture. */
    fun fraction(x: Float, y: Float): Pair<Double, Double> {
        val fx = if (width > 0) ((x - left) / width).toDouble() else 0.0
        val fy = if (height > 0) ((y - top) / height).toDouble() else 0.0
        return fx.coerceIn(0.0, 1.0) to fy.coerceIn(0.0, 1.0)
    }

    /** Whether the picture reaches past the stage, so there is somewhere to pan it. */
    val overflows: Boolean get() = width > stageW + 1 || height > stageH + 1

    /** Whether a point of the stage is on the picture. */
    fun contains(x: Float, y: Float): Boolean = x >= left && x <= left + width && y >= top && y <= top + height

    /** The point of the stage that shows a fraction of the picture. */
    fun point(fx: Double, fy: Double): Pair<Float, Float> = (left + (fx * width).toFloat()) to (top + (fy * height).toFloat())

    /** Zooms by [factor] about a point of the stage, which keeps showing the same part of the picture. */
    fun zoomBy(factor: Float, fx: Float, fy: Float) {
        if (baseW <= 0f || baseH <= 0f) return
        val ux = (fx - left) / width
        val uy = (fy - top) / height
        zoom = (zoom * factor).coerceIn(MIN_ZOOM, MAX_ZOOM)
        offX = fx - ux * width
        offY = fy - uy * height
        clamp()
    }

    fun panBy(dx: Float, dy: Float) {
        offX = left + dx
        offY = top + dy
        clamp()
    }

    /** Pans just enough that a point of the stage is inside it, with [margin] to spare. */
    fun reveal(x: Float, y: Float, margin: Float) {
        var dx = 0f
        var dy = 0f
        if (x < margin) dx = margin - x else if (x > stageW - margin) dx = stageW - margin - x
        if (y < margin) dy = margin - y else if (y > stageH - margin) dy = stageH - margin - y
        if (dx != 0f || dy != 0f) panBy(dx, dy)
    }

    private fun clamp() {
        offX = if (width <= stageW) (stageW - width) / 2 else offX.coerceIn(stageW - width, 0f)
        offY = if (height <= stageH) (stageH - height) / 2 else offY.coerceIn(stageH - height, 0f)
    }

    companion object {
        const val MIN_ZOOM = 1f
        const val MAX_ZOOM = 8f
    }
}

/**
 * A second tap close to the first, soon after it, lands on the first's spot, so the host counts a double
 * click (its own tolerance is 4 pixels, finer than a finger). The iPhone client's `DesktopTapSnap`.
 */
class DeskTapSnap(private val within: Float) {
    private class Tap(val at: Pair<Double, Double>, val x: Float, val y: Float, val t: Long)

    private var last: Tap? = null

    /** Where a tap at the stage's [x] and [y], the picture's fractions [at], clicks. */
    fun place(at: Pair<Double, Double>, x: Float, y: Float, t: Long): Pair<Double, Double> {
        val l = last
        val spot = if (l != null && t - l.t <= INTERVAL_MS && hypot(x - l.x, y - l.y) <= within) l.at else at
        last = Tap(spot, x, y, t)
        return spot
    }

    companion object {
        const val INTERVAL_MS = 500L

        /** In dp. */
        const val WITHIN_DP = 24
    }
}

/**
 * Touch on the remote picture, in the two ways phone viewers such as RustDesk offer (docs/desktop.md,
 * "touch as a trackpad on a phone"):
 *
 * - [DeskPointer.touch]: the pointer is where the finger is. A tap clicks there, a long press is a
 *   right click, a drag moves with the left button held.
 * - [DeskPointer.trackpad]: the finger moves a cursor drawn on the picture by as much as it moves, from
 *   wherever it is. A tap clicks at the cursor, a long press then a move drags, two fingers moving
 *   together scroll (the wheel).
 *
 * In both, a two-finger tap is a right click (at the cursor, or between the fingers), and two fingers
 * pinch to zoom the phone's view. In touch mode two fingers moving together scroll the machine too, or pan
 * the picture while it reaches past the stage. Pure: the page feeds it the
 * fingers with their times and calls [longPress] when a finger has rested long enough; what it means
 * comes out through [Out], positions already as fractions of the picture.
 */
class DeskTouch(
    val view: DeskView,
    /** How far a finger moves before it is a drag rather than a tap, in stage pixels. */
    private val slop: Float,
    /** How far a second tap may be from the first and still land on its spot ([DeskTapSnap]), in stage pixels. */
    snapWithin: Float,
    private val out: Out,
) {
    interface Out {
        /** The remote pointer, at fractions of the picture, with the DOM buttons held (1 left, 2 right). */
        fun pointer(x: Double, y: Double, buttons: Int)

        /** Pixels of the wheel, a browser's sign: dy > 0 scrolls down. */
        fun wheel(dx: Double, dy: Double)

        /** The phone's view moved or zoomed, or the trackpad's cursor moved: draw again. */
        fun changed()

        /** A long press took: the phone is felt, for a [drag] that begins (trackpad) or a right click (touch). */
        fun held(drag: Boolean)
    }

    var mode: DeskPointer = DeskPointer.touch
        set(value) {
            if (field != value) cancel()
            field = value
        }

    /**
     * Whether touches go to the host. Off (view only, or a host that takes no input), one finger pans
     * the phone's view instead and taps do nothing.
     */
    var input: Boolean = true
        set(value) {
            if (field != value) cancel()
            field = value
        }

    /** The trackpad's cursor, as fractions of the picture. */
    var cursorX = 0.5
        private set
    var cursorY = 0.5
        private set

    private enum class Phase { idle, pending, dragging, pressed, two, done }

    private class Finger(val id: Long, var x: Float, var y: Float)

    private val fingers = LinkedHashMap<Long, Finger>()
    private val snap = DeskTapSnap(snapWithin)
    private var phase = Phase.idle
    private var downAt = 0L
    private var startX = 0f
    private var startY = 0f
    private var lastX = 0f
    private var lastY = 0f

    // Two fingers
    private var twoAt = 0L
    private var twoMoved = false
    private var lastSpan = 0f
    private var lastCx = 0f
    private var lastCy = 0f
    private var twoZoom = false
    private var twoScrolls = false
    private var startSpan = 0f
    private var wheelX = 0.0
    private var wheelY = 0.0

    /** A finger is down on the stage at [t] (milliseconds). */
    fun down(id: Long, x: Float, y: Float, t: Long) {
        fingers[id] = Finger(id, x, y)
        when (fingers.size) {
            1 -> {
                if (phase != Phase.idle) return
                phase = Phase.pending
                downAt = t
                startX = x
                startY = y
                lastX = x
                lastY = y
            }
            2 -> {
                // A drag that was under way lets go first.
                if (holding) release()
                phase = Phase.two
                twoAt = t
                twoMoved = false
                twoZoom = false
                twoScrolls = input && (mode == DeskPointer.trackpad || !view.overflows)
                wheelX = 0.0
                wheelY = 0.0
                val (cx, cy, span) = centre()
                lastCx = cx
                lastCy = cy
                lastSpan = span
                startSpan = span
            }
        }
    }

    fun move(id: Long, x: Float, y: Float) {
        val f = fingers[id] ?: return
        f.x = x
        f.y = y
        when (phase) {
            Phase.pending -> {
                if (hypot(x - startX, y - startY) < slop) return
                if (!input) {
                    phase = Phase.dragging
                    view.panBy(x - lastX, y - lastY)
                    out.changed()
                } else if (mode == DeskPointer.touch) {
                    // A drag: the button goes down where the finger first was.
                    phase = Phase.dragging
                    val (sx, sy) = view.fraction(startX, startY)
                    out.pointer(sx, sy, 0)
                    out.pointer(sx, sy, 1)
                    val (fx, fy) = view.fraction(x, y)
                    out.pointer(fx, fy, 1)
                } else {
                    phase = Phase.dragging
                    moveCursor(x - lastX, y - lastY, 0)
                }
                lastX = x
                lastY = y
            }
            Phase.dragging -> {
                if (!input) {
                    view.panBy(x - lastX, y - lastY)
                    out.changed()
                } else if (mode == DeskPointer.touch) {
                    val (fx, fy) = view.fraction(x, y)
                    out.pointer(fx, fy, 1)
                } else {
                    moveCursor(x - lastX, y - lastY, 0)
                }
                lastX = x
                lastY = y
            }
            Phase.pressed -> {
                // Trackpad: a long press then a move drags with the left button held.
                if (mode == DeskPointer.trackpad) moveCursor(x - lastX, y - lastY, 1)
                lastX = x
                lastY = y
            }
            Phase.two -> two()
            else -> {}
        }
    }

    fun up(id: Long, t: Long) {
        fingers.remove(id) ?: return
        when (phase) {
            Phase.pending -> {
                if (fingers.isEmpty() && input) {
                    // A tap: a click where the finger was, or at the trackpad's cursor.
                    val (fx, fy) = if (mode == DeskPointer.touch) snap.place(view.fraction(startX, startY), startX, startY, t) else cursorX to cursorY
                    click(fx, fy, 1)
                }
            }
            Phase.dragging, Phase.pressed -> if (holding) release()
            Phase.two -> {
                if (!twoMoved && t - twoAt < TAP_MS && input) {
                    val (fx, fy) = if (mode == DeskPointer.touch) view.fraction(lastCx, lastCy) else cursorX to cursorY
                    click(fx, fy, 2)
                }
                flushWheel(force = true)
                phase = Phase.done
            }
            else -> {}
        }
        // The fingers still down do nothing more until every one is lifted.
        phase = if (fingers.isEmpty()) Phase.idle else Phase.done
    }

    /** The finger has rested since [down] without moving: a right click (touch) or the start of a drag (trackpad). */
    fun longPress(t: Long) {
        if (!input || phase != Phase.pending || fingers.size != 1 || t - downAt < LONG_PRESS_MS) return
        if (mode == DeskPointer.touch) {
            out.held(drag = false)
            val (fx, fy) = view.fraction(startX, startY)
            click(fx, fy, 2)
            phase = Phase.done
        } else {
            out.held(drag = true)
            phase = Phase.pressed
            out.pointer(cursorX, cursorY, 1)
        }
    }

    /** Every finger is gone (the gesture was taken away): a button held is let go. */
    fun cancel() {
        if (holding) release()
        fingers.clear()
        phase = Phase.idle
    }

    /**
     * How long after [now] the finger will have rested for a long press, counted from when it went down: the
     * page arms its timer with it after every event. Null while no long press is possible.
     */
    fun untilLongPress(now: Long): Long? =
        if (input && phase == Phase.pending && fingers.size == 1) (downAt + LONG_PRESS_MS - now).coerceAtLeast(0) else null

    /** Puts the trackpad's cursor at a fraction of the picture (a new session starts it in the middle). */
    fun placeCursor(x: Double, y: Double) {
        cursorX = x.coerceIn(0.0, 1.0)
        cursorY = y.coerceIn(0.0, 1.0)
    }

    /** Whether the remote left button is held: a touch drag, or a trackpad's long press. */
    private val holding: Boolean
        get() = input && (phase == Phase.pressed || (phase == Phase.dragging && mode == DeskPointer.touch))

    private fun release() {
        val (fx, fy) = if (mode == DeskPointer.touch) view.fraction(lastX, lastY) else cursorX to cursorY
        out.pointer(fx, fy, 0)
        phase = Phase.done
    }

    private fun click(fx: Double, fy: Double, button: Int) {
        out.pointer(fx, fy, 0)
        out.pointer(fx, fy, button)
        out.pointer(fx, fy, 0)
    }

    private fun moveCursor(dx: Float, dy: Float, buttons: Int) {
        if (view.width <= 0f || view.height <= 0f) return
        // The cursor moves over the picture as far as the finger moves over the screen, a little faster.
        cursorX = (cursorX + dx * TRACKPAD_SPEED / view.width).coerceIn(0.0, 1.0)
        cursorY = (cursorY + dy * TRACKPAD_SPEED / view.height).coerceIn(0.0, 1.0)
        out.pointer(cursorX, cursorY, buttons)
        // Zoomed in, the view follows the cursor.
        val (px, py) = view.point(cursorX, cursorY)
        view.reveal(px, py, slop * 3)
        out.changed()
    }

    private data class Centre(val x: Float, val y: Float, val span: Float)

    private fun centre(): Centre {
        val fs = fingers.values.take(2)
        if (fs.isEmpty()) return Centre(lastCx, lastCy, lastSpan)
        if (fs.size == 1) return Centre(fs[0].x, fs[0].y, 0f)
        return Centre((fs[0].x + fs[1].x) / 2, (fs[0].y + fs[1].y) / 2, hypot(fs[0].x - fs[1].x, fs[0].y - fs[1].y))
    }

    private fun two() {
        if (fingers.size < 2) return
        val (cx, cy, span) = centre()
        val dx = cx - lastCx
        val dy = cy - lastCy
        if (!twoMoved && (abs(span - lastSpan) > slop || hypot(dx, dy) > slop)) twoMoved = true
        if (!twoMoved) return
        if (!twoScrolls) {
            // Pinch zooms the view, the two fingers together pan it.
            if (lastSpan > 0f && span > 0f) view.zoomBy(span / lastSpan, cx, cy)
            view.panBy(dx, dy)
            out.changed()
        } else {
            // A pinch zooms the view; two fingers moving together scroll.
            if (!twoZoom && abs(span - startSpan) > slop * 2) {
                twoZoom = true
                wheelX = 0.0
                wheelY = 0.0
            }
            if (twoZoom && lastSpan > 0f && span > 0f) {
                view.zoomBy(span / lastSpan, cx, cy)
                if (mode == DeskPointer.touch) view.panBy(dx, dy)
                out.changed()
            } else if (!twoZoom) {
                // Content follows the fingers: moving them up scrolls down.
                wheelX -= dx * WHEEL_SPEED
                wheelY -= dy * WHEEL_SPEED
                flushWheel(force = false)
            }
        }
        lastCx = cx
        lastCy = cy
        lastSpan = span
    }

    /** The wheel goes in steps of [WHEEL_STEP] pixels, so a host that turns each message into a notch is not flooded. */
    private fun flushWheel(force: Boolean) {
        val sx = if (abs(wheelX) >= WHEEL_STEP || (force && abs(wheelX) >= 1)) wheelX else 0.0
        val sy = if (abs(wheelY) >= WHEEL_STEP || (force && abs(wheelY) >= 1)) wheelY else 0.0
        if (sx == 0.0 && sy == 0.0) return
        out.wheel(Math.round(sx).toDouble(), Math.round(sy).toDouble())
        wheelX -= sx
        wheelY -= sy
    }

    companion object {
        const val LONG_PRESS_MS = 500L
        const val TAP_MS = 300L
        const val TRACKPAD_SPEED = 1.5f
        const val WHEEL_SPEED = 2.0
        const val WHEEL_STEP = 40.0
    }
}
