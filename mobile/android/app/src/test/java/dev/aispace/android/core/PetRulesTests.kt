package dev.aispace.android.core

import org.junit.Assert.*
import org.junit.Test

/** The desk pet's rules, ported from the iPhone's PetRulesTests.swift (the desktop window's left out). */
class PetRulesTests {
    /** A random source that plays back fixed numbers, the last one again once they run out. */
    private class FixedRandom(values: List<Double>) {
        private val values = ArrayDeque(values)
        fun next(): Double = if (values.size > 1) values.removeFirst() else values.firstOrNull() ?: 0.0
    }

    private fun mood(state: String, move: String = "roam", say: String? = null, open: SpaceMood.Open? = null) =
        SpaceMood(ok = true, state = state, move = move, say = say?.let { SpaceMood.Line(it, "中文") }, open = open)

    @Test fun theMoodDecodesFromTheRoute() {
        val json = """{"ok":true,"state":"waiting","reason":"approval","move":"stay","say":{"en":"Planner is waiting for you","zh":"规划师 在等你"},"open":{"kind":"chat","agent":"ai-todo/planner"},"counts":{"running":1,"waiting":1,"failed":0,"unread":0,"feedback":0},"asOf":"2026-11-13T10:00:00.000Z"}"""
        val m = Json.decode(json, SpaceMood)
        assertEquals("waiting", m.state)
        assertEquals(SpaceMood.Open("chat", "ai-todo/planner"), m.open)
        assertEquals("规划师 在等你", m.say?.text("zh"))
        assertEquals("Planner is waiting for you", m.say?.text("en"))
        // A newer state or a bare answer still decodes.
        assertEquals("dancing", Json.decode("""{"state":"dancing"}""", SpaceMood).state)
    }

    @Test fun claudeShowsEachStateAsThePanelDoes() {
        assertEquals("look", PetMood.shown(mood("working"))?.rest)
        assertEquals(PetMood("hop", stay = true), PetMood.shown(mood("waiting", move = "stay")))
        assertEquals("look", PetMood.shown(mood("waiting"))?.rest)
        assertEquals(true, PetMood.shown(mood("error", move = "stay"))?.stay)
        assertEquals("jump", PetMood.shown(mood("done"))?.once)
        assertEquals("sleep", PetMood.shown(mood("sleep", move = "stay"))?.rest)
        // Idle, an unknown state, a failed read or none: rest as without a mood.
        assertNull(PetMood.shown(mood("idle")))
        assertNull(PetMood.shown(mood("dancing")))
        assertNull(PetMood.shown(SpaceMood(ok = false, state = "working")))
        assertNull(PetMood.shown(null))
        // Every animation the table names is on the sheet.
        val sprite = PetSprite.claude
        val named = sprite.moodRests.values + sprite.moodOnce.values + sprite.rests.map { it.first } + listOf(sprite.walk, sprite.click)
        for (name in named) assertNotNull(name, sprite.anims[name])
    }

    @Test fun aPetThatStaysWalksToItsCornerAndRestsFacingIn() {
        val r = FixedRandom(listOf(0.5))
        val m = PetMotion(width = 80.0, stage = 1000.0, now = 0.0, random = r::next)
        m.set(PetMood.shown(mood("waiting", move = "stay")), now = 0.0)
        assertTrue(m.walking)
        assertEquals("walk", m.animation)
        val corner = 1000.0 - 80 - 24
        assertEquals(corner, m.corner, 0.0)
        // 55 dp a second at its drawn width: from 460 to 896 takes about 8 seconds.
        var t = 0.0
        while (m.walking && t < 20) {
            t += 0.05
            m.advance(t)
        }
        assertEquals(corner, m.x, 0.0)
        assertTrue(m.facingLeft)
        assertEquals("hop", m.animation)
        assertTrue(t > 7 && t < 9)
    }

    @Test fun speedFollowsTheSizeSoTheFeetStayPlanted() {
        val r = FixedRandom(listOf(0.0))
        assertEquals(55.0, PetMotion(width = 80.0, stage = 500.0, now = 0.0, random = r::next).speed, 0.0)
        assertEquals(55.0 * 110 / 80, PetMotion(width = 110.0, stage = 500.0, now = 0.0, random = r::next).speed, 1e-9)
    }

    @Test fun doneSpinsOnceThenRests() {
        // 0.9: no walk, so the pet rests where it is.
        val r = FixedRandom(listOf(0.0, 0.9))
        val m = PetMotion(width = 80.0, stage = 600.0, now = 0.0, random = r::next)
        m.set(PetMood.shown(mood("done")), now = 1.0)
        assertEquals("jump", m.animation)
        // The same mood read again changes nothing.
        m.set(PetMood.shown(mood("done")), now = 1.1)
        assertEquals("jump", m.animation)
        m.advance(1 + 0.72 + 0.01)
        assertEquals("look", m.animation)
        assertEquals(0, m.frame)
    }

    @Test fun framesFollowTheClockAndHoldTheFirstCellAfterAPause() {
        val r = FixedRandom(listOf(0.0, 0.9))
        val m = PetMotion(width = 80.0, stage = 600.0, now = 0.0, random = r::next)
        m.set(PetMood.shown(mood("waiting", move = "stay")), now = 0.0)
        // Walks to the corner first; put it there.
        m.drop(m.corner, now = 0.0)
        assertEquals("hop", m.animation)
        val step = 0.9 / 12
        m.advance(step * 3 + 0.001)
        assertEquals(3, m.frame)
        m.advance(step * 12 + 0.001)
        assertEquals(0, m.frame)
        // The first cell is held 1.4 s longer after each loop.
        m.advance(step * 13 + 0.5)
        assertEquals(0, m.frame)
        m.advance(step * 13 + 1.4 + 0.001)
        assertEquals(1, m.frame)
        assertEquals(3, m.row)
    }

    @Test fun aTapJumpsAndAHeldPetGoesNowhere() {
        val r = FixedRandom(listOf(0.0, 0.9))
        val m = PetMotion(width = 80.0, stage = 600.0, now = 0.0, random = r::next)
        m.click(now = 0.0)
        assertEquals("jump", m.animation)
        m.hold(300.0, now = 0.1)
        assertEquals(300.0, m.x, 0.0)
        assertFalse(m.walking)
        m.advance(60.0)
        assertEquals(300.0, m.x, 0.0)
        m.hold(5000.0, now = 61.0)
        assertEquals(520.0, m.x, 0.0)
    }

    @Test fun aResizedStageKeepsThePetOnIt() {
        val r = FixedRandom(listOf(1.0, 0.9))
        val m = PetMotion(width = 80.0, stage = 1000.0, now = 0.0, random = r::next)
        assertEquals(920.0, m.x, 0.0)
        m.resize(stage = 500.0, now = 1.0)
        assertEquals(420.0, m.x, 0.0)
        m.resize(stage = 500.0, width = 110.0, now = 2.0)
        assertEquals(390.0, m.x, 0.0)
    }

    @Test fun theBubbleComesAndGoes() {
        assertTrue(PetBubble.visible(0.0))
        assertTrue(PetBubble.visible(5.9))
        assertFalse(PetBubble.visible(6.1))
        assertFalse(PetBubble.visible(19.9))
        assertTrue(PetBubble.visible(20.1))
        assertEquals(4.0, PetBubble.untilChange(2.0), 1e-9)
        assertEquals(10.0, PetBubble.untilChange(10.0), 1e-9)
    }

    @Test fun theSizesAndTheirStoredNames() {
        assertEquals(listOf(60.0, 80.0, 110.0), PetSize.entries.map { it.width })
        assertEquals(PetSize.Large, PetSize.of("large"))
        assertEquals(PetSize.Medium, PetSize.of(null))
        assertEquals(PetSize.Medium, PetSize.of("huge"))
    }
}
