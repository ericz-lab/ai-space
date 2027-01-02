package dev.aispace.android.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** The panel's rules (src/web/remote-desktop/desktop-rules.ts and its tests), as the phone keeps them. */
class RemoteDesktopRulesTests {
    private val on = DeskMachine("mac", enabled = true)

    @Test fun saysWhatAMachinesCardShows() {
        assertEquals(DeskState.ready, DeskRules.state(on, DeskStatus(enabled = true)))
        assertEquals(DeskState.ready, DeskRules.state(on, null))
        assertEquals(DeskState.down, DeskRules.state(on.copy(health = "down"), null))
        assertEquals(DeskState.off, DeskRules.state(on.copy(enabled = false), null))
        assertEquals(DeskState.checking, DeskRules.state(on.copy(enabled = false), DeskStatus(probing = true)))
        assertEquals(DeskState.lockedAuto, DeskRules.state(on, DeskStatus(locked = true, unlock = true)))
        assertEquals(DeskState.lockedManual, DeskRules.state(on, DeskStatus(locked = true)))
        assertEquals(DeskState.ready, DeskRules.state(on, DeskStatus(locked = true, lockShown = true)))
        assertEquals(DeskState.unsupported, DeskRules.state(on, DeskStatus(supported = false)))
        // An older host says so only in `missing`.
        assertEquals(DeskState.unsupported, DeskRules.state(on.copy(enabled = false), DeskStatus(missing = listOf("no desktop host for win32 yet"))))
        assertTrue(DeskRules.connectable(DeskState.lockedManual))
        assertFalse(DeskRules.connectable(DeskState.off))
        assertEquals(DeskTone.warn, DeskRules.tone(DeskState.lockedAuto))
        assertEquals(DeskTone.bad, DeskRules.tone(DeskState.down))
    }

    @Test fun saysWhereAMachineIs() {
        assertEquals(DeskWhere.local, DeskRules.where(on))
        assertEquals(DeskWhere.direct, DeskRules.where(DeskMachine("d", "d", link = "mesh-direct")))
        assertEquals(DeskWhere.relay, DeskRules.where(DeskMachine("d", "d", link = "mesh-relay")))
        assertEquals(DeskWhere.hub, DeskRules.where(DeskMachine("d", "d", link = "hub")))
        assertNull(DeskRules.where(DeskMachine("d", "d")))
        assertEquals(DeskOs.mac, DeskRules.os("darwin"))
        assertEquals(DeskOs.unknown, DeskRules.os(null))
        assertEquals("bun", DeskRules.macProgram(DeskStatus(program = "")))
        assertEquals("ai-space", DeskRules.macProgram(DeskStatus(program = "ai-space")))
    }

    @Test fun offersTheQualitiesTheHostLists() {
        val st = DeskStatus(qualities = listOf("smooth", "auto", "sharp"))
        assertEquals(listOf("auto", "sharp", "smooth"), DeskRules.qualities(st))
        assertEquals(listOf("auto", "full", "sharp", "smooth"), DeskRules.qualities(st, "full"))
        assertTrue(DeskRules.qualities(null).isEmpty())
    }

    @Test fun putsEndReasonsInWords() {
        assertEquals(DeskWhy.idle, DeskRules.reason("idle").why)
        assertEquals(DeskWhy.unlockFailed, DeskRules.reason("screen locked: unlock failed").why)
        assertEquals(DeskWhy.declined, DeskRules.reason("the user declined screen sharing").why)
        assertEquals(DeskRules.Why(DeskWhy.helper, "helper exited (1)"), DeskRules.reason("helper exited (1)"))
        assertEquals(DeskWhy.off, DeskRules.reason("desktop is not enabled on this machine").why)
        assertEquals(DeskRules.Why(DeskWhy.unknown), DeskRules.reason(null))
        assertEquals(DeskRules.Why(DeskWhy.unknown, "socket hang up"), DeskRules.reason("socket hang up"))
    }

    @Test fun reconnectsOnlyAfterADrop() {
        assertTrue(DeskRules.reconnects("dropped", false))
        assertTrue(DeskRules.reconnects("", false))
        assertTrue(DeskRules.reconnects("socket hang up", false))
        assertFalse(DeskRules.reconnects("dropped", true))
        assertFalse(DeskRules.reconnects("idle", false))
        assertFalse(DeskRules.reconnects("screen locked", false))
        assertFalse(DeskRules.reconnects("passphrase wrong", false))
        assertFalse(DeskRules.reconnects("helper exited (1)", false))
    }

    @Test fun mergesTheRecentSessionsOfEveryMachine() {
        val rows = DeskRules.mergeRecent(
            listOf(
                "mac" to listOf(DeskRecord("a", startedAt = 100.0), DeskRecord("b", startedAt = 300.0)),
                "david" to listOf(DeskRecord("c", startedAt = 200.0), DeskRecord("a", startedAt = 400.0)),
                "gone" to null,
            ),
            limit = 3,
        )
        assertEquals(listOf("david/a", "mac/b", "david/c"), rows.map { "${it.machine}/${it.record.id}" })
    }

    @Test fun cutsPastedTextByCodePoint() {
        assertEquals(DeskRules.Clip("abc", false), DeskRules.clipText("abc"))
        val long = "😀".repeat(DeskRules.MAX_TEXT + 5)
        val c = DeskRules.clipText(long)
        assertTrue(c.cut)
        assertEquals(DeskRules.MAX_TEXT, c.text.codePointCount(0, c.text.length))
        assertTrue(DeskRules.offersLock(DeskStatus(platform = "linux")))
        assertFalse(DeskRules.offersLock(DeskStatus(platform = "darwin")))
        assertTrue(DeskRules.offersLock(DeskStatus(platform = "darwin", lockable = true)))
    }

    @Test fun sizesThePicture() {
        // Fit: inside the stage, never above 1:1.
        assertEquals(400f to 250f, DeskRules.pictureSize(400f, 800f, 1280, 800, DeskScale.fit))
        assertEquals(640f to 400f, DeskRules.pictureSize(2000f, 2000f, 640, 400, DeskScale.fit))
        // Fill grows a small picture too.
        assertEquals(2000f to 1250f, DeskRules.pictureSize(2000f, 2000f, 640, 400, DeskScale.fill))
        assertEquals(1280f to 800f, DeskRules.pictureSize(400f, 800f, 1280, 800, DeskScale.native))
        assertEquals(0f to 0f, DeskRules.pictureSize(400f, 800f, 0, 0, DeskScale.fit))
    }

    @Test fun choosesTheSource() {
        val both = DeskStatus(sources = listOf("windows", "displays"))
        assertEquals(listOf("displays", "windows"), DeskRules.sourceKinds(both))
        assertTrue(DeskRules.sourceKinds(DeskStatus()).isEmpty())
        val prefs = DeskPrefs(display = 2)
        assertEquals(mapOf("quality" to "auto", "display" to 2L), DeskRules.sessionBody("auto", both, prefs))
        assertEquals(mapOf("quality" to "auto", "window" to 9L), DeskRules.sessionBody("auto", both, prefs, SourceRef.Window(9)))
        assertEquals(mapOf("quality" to "smooth", "display" to 3L), DeskRules.sessionBody("smooth", both, prefs, SourceRef.Display(3)))
        // A host without sources gets only the quality.
        assertEquals(mapOf("quality" to "auto"), DeskRules.sessionBody("auto", DeskStatus(), prefs, SourceRef.Window(9)))
        val ws = listOf(
            SourceWindow(1, "zed", "", 1, 1, false),
            SourceWindow(2, "Safari", "b", 1, 1, true),
            SourceWindow(3, "safari", "a", 1, 1, true),
            SourceWindow(4, "Alacritty", "", 1, 1, true),
        )
        assertEquals(listOf(4L, 2L, 3L, 1L), DeskRules.sortWindows(ws).map { it.id })
        assertNull(DeskRules.sourceReason("resized"))
        assertEquals(DeskSourceWhy.windowClosed, DeskRules.sourceReason("window closed")!!.why)
        assertEquals(DeskSourceWhy.windowGone, DeskRules.sourceReason("no window 9")!!.why)
        assertEquals(DeskRules.SourceWhy(DeskSourceWhy.fellBack, "capture failed"), DeskRules.sourceReason("capture failed"))
    }

    @Test fun writesNumbers() {
        assertEquals("850 kbit/s", DeskRules.rate(850.4))
        assertEquals("2.5 Mbit/s", DeskRules.rate(2500.0))
        assertEquals("x264", DeskRules.encoderName("x264enc"))
        assertEquals("", DeskRules.encoderName(null))
    }

    @Test fun aPathTooThinForVideoSwitchesToPicturesOnce() {
        fun DeskRules.SlowPath.runs(held: List<Double>, kbps: Double = 300.0, remote: Boolean = true) = held.map { feed("video", remote, it, kbps, true) }
        assertEquals(listOf(false, false, false, false, true, false), DeskRules.SlowPath().runs(List(6) { 0.9 }))
        assertFalse(true in DeskRules.SlowPath().runs(List(8) { 0.9 }, remote = false))
        // A path that is only far keeps its video.
        assertFalse(true in DeskRules.SlowPath().runs(List(8) { 0.3 }, kbps = 1500.0))
        assertFalse(true in DeskRules.SlowPath().runs(listOf(0.9, 0.9, 0.9, 0.9, 0.1, 0.9)))
    }

    @Test fun remembersChoicesPerMachine() {
        val p = DeskPrefs(quality = "sharp", viewOnly = true, scale = DeskScale.native, stats = true, display = 4, pointer = DeskPointer.trackpad)
        var stored = DeskPrefs.save(null, "mac", p)
        stored = DeskPrefs.save(stored, "david", DeskPrefs(quality = "smooth"))
        assertEquals(p, DeskPrefs.load(stored, "mac"))
        assertEquals("smooth", DeskPrefs.load(stored, "david").quality)
        assertEquals(DeskPrefs(), DeskPrefs.load(stored, "other"))
        assertEquals(DeskPrefs(), DeskPrefs.load("not json", "mac"))
        // A value it does not know falls back to the default.
        assertEquals(DeskPrefs(), DeskPrefs.load("""{"mac":{"quality":"ultra","scale":"huge","pointer":"pen"}}""", "mac"))
        assertEquals(p, DeskPrefs.load(DeskPrefs.save("broken", "mac", p), "mac"))
    }

    @Test fun aSilentHostsPictureIsNotCalledLive() {
        val open = DeskInfo(state = DeskInfo.State.open, drawn = true)
        assertFalse(DeskRules.stale(open, 3_999))
        assertTrue(DeskRules.stale(open, 4_000))
        // Nothing is on show yet, or the session is said to be closed already.
        assertFalse(DeskRules.stale(open.copy(drawn = false), 9_000))
        assertFalse(DeskRules.stale(open.copy(state = DeskInfo.State.closed), 9_000))
    }
}
