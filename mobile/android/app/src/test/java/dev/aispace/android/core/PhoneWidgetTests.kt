package dev.aispace.android.core

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import java.net.URI
import java.time.Instant
import java.time.ZoneId
import java.util.UUID

/** What the Space's widgets are on the phone's home screen: what is kept, what shows, what a tap may send and open. */
class PhoneWidgetTests {
    private val now = Instant.parse("2026-10-12T12:00:00Z")
    private val space = UUID.randomUUID()

    private fun check(id: String, label: String, done: Boolean? = null) =
        """{"type":"status","label":"$label","value":"today","action":{"id":"$id","kind":"check","label":"Done"${done?.let { ",\"done\":$it" } ?: ""}}}"""

    private fun row(id: String = "space/made-a", extra: String = "", blocks: String? = check("t1", "Milk")) =
        """{"id":"$id","app":"${id.substringBefore('/')}","name":"${id.substringAfter('/')}","title":"List","kind":"items","ok":true$extra${blocks?.let { ",\"blocks\":[$it]" } ?: ""}}"""

    private fun body(vararg rows: String) = """{"ok":true,"widgets":[${rows.joinToString(",")}]}"""

    private fun known(vararg rows: String, at: Instant = now): SpaceWidgets {
        val ids = rows.map { JSONObject(it).getString("id") }.toSet()
        return SpaceWidgets().read(body(*rows), ids, at)!!
    }

    private fun face(known: SpaceWidgets?, id: String = "space/made-a", at: Instant = now, isSaved: Boolean = true) =
        WidgetFace.of(WidgetPlacement(space, id), isSaved, known, at)

    // Reading

    @Test fun onlyThePlacedWidgetsAreKept() {
        val s = SpaceWidgets().read(body(row("todo/a"), row("todo/b")), setOf("todo/b"), now)!!
        assertEquals(setOf("todo/b"), s.kept.keys)
    }

    @Test fun whatTheSpaceDoesNotHaveIsGoneAndComesBack() {
        val gone = known(row()).read(body(row("todo/b")), setOf("space/made-a"), now)!!
        assertEquals(WidgetFace.Gone, face(gone))
        assertTrue(face(gone.read(body(row()), setOf("space/made-a"), now)) is WidgetFace.Shown)
    }

    @Test fun anAppThatFailsLeavesWhatItSentBefore() {
        val failed = """{"id":"space/made-a","app":"space","name":"made-a","title":"List","ok":false,"error":"source down"}"""
        val after = known(row()).read(body(failed), setOf("space/made-a"), now.plusSeconds(4000))!!
        val shown = face(after, at = now.plusSeconds(4000)) as WidgetFace.Shown
        assertEquals(now, shown.age?.at)
        assertEquals(WidgetFace.Failed("source down"), face(SpaceWidgets().read(body(failed), setOf("space/made-a"), now)))
    }

    @Test fun anAnswerThatIsNotTheSpacesIsNone() {
        for (b in listOf("<html>", "{}", """{"ok":false,"widgets":[]}""")) assertNull(b, SpaceWidgets().read(b, setOf("x"), now))
    }

    // Faces

    @Test fun aPlainSentenceWhereThereIsNothingToShow() {
        assertEquals(WidgetFace.Choose, WidgetFace.of(null, false, null, now))
        assertEquals(WidgetFace.SpaceRemoved, face(known(row()), isSaved = false))
        assertEquals(WidgetFace.Loading, face(null))
        assertEquals(WidgetFace.Away, face(SpaceWidgets().away()))
        assertEquals(WidgetFace.SignIn, face(known(row()).shut(SpaceWidgets.Access.SignIn)))
        assertEquals(WidgetFace.Unpaired, face(known(row()).shut(SpaceWidgets.Access.Unpaired)))
    }

    @Test fun shutKeepsNothingOfWhatTheSpaceSent() {
        assertFalse(known(row()).shut(SpaceWidgets.Access.SignIn).toJson().toString().contains("Milk"))
    }

    @Test fun unreachableKeepsTheLastContentAndSaysItsAgeOnceItIsOld() {
        val away = known(row()).away()
        assertNull((face(away, at = now.plusSeconds(3600)) as WidgetFace.Shown).age)
        assertEquals(WidgetFace.Age(now), (face(away, at = now.plusSeconds(3601)) as WidgetFace.Shown).age)
    }

    @Test fun aContentsOwnLimitComesFirst() {
        val own = known(row(extra = ""","asOf":"2026-10-12T11:00:00Z","staleAfterMs":1800000"""))
        assertEquals(WidgetFace.Age(Instant.parse("2026-10-12T11:00:00Z")), (face(own) as WidgetFace.Shown).age)
        val long = known(row(extra = ""","asOf":"2026-10-12T11:00:00Z","staleAfterMs":86400000"""))
        assertNull((face(long, at = now.plusSeconds(7200)) as WidgetFace.Shown).age)
    }

    @Test fun aConnectedSpaceThatDoesNotAnswerIsOldEvenWithoutATime() {
        assertEquals(WidgetFace.Age(null), (face(known(row(extra = ""","peer":"david","stale":true"""))) as WidgetFace.Shown).age)
    }

    // Acting

    @Test fun aTapShowsAtOnceAndIsNotTakenTwice() {
        val tapped = known(row()).tap("space/made-a", "t1", now)!!
        assertEquals(mapOf("t1" to true), (face(tapped) as WidgetFace.Shown).pending)
        assertNull(tapped.tap("space/made-a", "t1", now))
    }

    @Test fun aTickedOneIsUnticked() {
        val tapped = known(row(blocks = check("t1", "Milk", done = true))).tap("space/made-a", "t1", now)!!
        assertEquals(mapOf("t1" to false), (face(tapped) as WidgetFace.Shown).pending)
    }

    @Test fun whatMayNotBeSentIsNot() {
        fun button(extra: String) = """{"type":"status","label":"Job","value":"today","action":{"id":"run","kind":"button","label":"Run"$extra}}"""
        assertNotNull(known(row(blocks = button(""))).tap("space/made-a", "run", now))
        assertNull("asks first", known(row(blocks = button(""","confirm":"Sure?""""))).tap("space/made-a", "run", now))
        assertNull("not offered", known(row()).tap("space/made-a", "other", now))
        assertNull("another machine's", known(row(extra = ""","peer":"david"""")).tap("space/made-a", "t1", now))
        assertNull("signed out", known(row()).shut(SpaceWidgets.Access.SignIn).tap("space/made-a", "t1", now))
        assertNull("not here", known(row()).tap("space/made-b", "t1", now))
    }

    @Test fun eachActionIsTakenToBeSentOnce() {
        val two = known(row(blocks = check("t1", "Milk") + "," + check("t2", "Bread")))
            .tap("space/made-a", "t1", now)!!.tap("space/made-a", "t2", now)!!
        val (one, first) = two.next()!!
        val (none, second) = one.next()!!
        assertEquals(listOf("t1", "t2"), listOf(first.action, second.action))
        assertNull(none.next())
        // So it is after the process ended, too.
        assertNull(SpaceWidgets.from(JSONObject(none.toJson().toString())).next())
    }

    @Test fun anActionThatArrivedLeavesTheFreshContentAndTheAppsWord() {
        val (sent, tick) = known(row()).tap("space/made-a", "t1", now)!!.next()!!
        val done = sent.done(tick, row(blocks = check("t1", "Milk", done = true)), "Saved", now)
        val shown = face(done) as WidgetFace.Shown
        assertTrue(shown.pending.isEmpty())
        assertTrue(shown.widget.blocks!!.first().action!!.done)
        assertEquals(WidgetNote(false, "Saved"), shown.note)
    }

    @Test fun anActionThatFailedIsPutBackWithAWord() {
        val (sent, tick) = known(row()).tap("space/made-a", "t1", now)!!.next()!!
        val shown = face(sent.failed(tick, "Not saved.")) as WidgetFace.Shown
        assertTrue(shown.pending.isEmpty())
        assertFalse(shown.widget.blocks!!.first().action!!.done)
        assertEquals(WidgetNote(true, "Not saved."), shown.note)
        // Trying again takes the word away.
        assertNull((face(sent.failed(tick, "Not saved.").tap("space/made-a", "t1", now)) as WidgetFace.Shown).note)
    }

    @Test fun whetherAnUnansweredActionArrivedIsReadFromTheContent() {
        val tick = WidgetTick("space/made-a", "t1", done = true, at = now, sent = true)
        assertTrue(known(row(blocks = check("t1", "Milk", done = true))).shows(tick))
        assertFalse(known(row()).shows(tick))
        // An app that drops the row it was done with.
        assertTrue(known(row(blocks = check("t2", "Bread"))).shows(tick))
        assertFalse(SpaceWidgets().shows(tick))
    }

    @Test fun whatIsKeptComesBackTheSame() {
        val s = known(row()).tap("space/made-a", "t1", now)!!.copy(
            gone = setOf("todo/x"), errors = mapOf("todo/y" to "down"), notes = mapOf("todo/z" to WidgetNote(true, "no")), isAway = true,
        )
        assertEquals(s, SpaceWidgets.from(JSONObject(s.toJson().toString())))
        assertEquals(SpaceWidgets(), SpaceWidgets.from(JSONObject()))
    }

    // Where a tap leads

    private fun widget(json: String) = CatalogWidget.from(JSONObject(json))!!

    @Test fun aTapOpensTheConversationElseTheAppElseThePlace() {
        assertEquals("aispace://talk?id=c-1", WidgetLinks.tap(widget(row(extra = ""","conversation":"c-1","link":"/#/talk/c-1""""))))
        assertEquals(DeepLink.parse(URI("aispace://open?app=todo")), DeepLink.parse(URI(WidgetLinks.tap(widget(row("todo/a"))))))
        assertEquals(DeepLink.parse(URI("aispace://open?app=david%2Ftodo")), DeepLink.parse(URI(WidgetLinks.tap(widget(row("todo/a", ""","peer":"david""""))))))
        assertEquals(DeepLink.parse(URI("aispace://open?place=%2F%23%2Fwork")), DeepLink.parse(URI(WidgetLinks.tap(widget(row("space/work", ""","link":"/#/work""""))))))
        // A link that is no place of the shell is not followed.
        assertEquals("aispace://show", WidgetLinks.tap(widget(row("space/x", ""","link":"https://elsewhere.example/""""))))
    }

    @Test fun aRowOpensTheWebOnly() {
        val base = URI("https://space.example.com/")
        assertEquals(URI("https://space.example.com/a"), WidgetLinks.row("/a", base))
        assertEquals(URI("https://todo.example.com/1"), WidgetLinks.row("https://todo.example.com/1", base))
        for (u in listOf("intent://x#Intent;end", "javascript:alert(1)", "aispace://chat?text=x&send=1", "tel:112", "file:///etc", "https://a:b@c.example/", "", null)) {
            assertNull(u, WidgetLinks.row(u, base))
        }
    }

    @Test fun addingOneIsNoLinkOtherAppsCanSend() {
        val link = URI("aispace://widget?id=space%2Fmade-abc")
        assertEquals("space/made-abc", WidgetLinks.adding(link))
        assertNull(DeepLink.parse(link))
        for (u in listOf("aispace://widget", "aispace://widget?id=", "https://widget/?id=a", "aispace://open?id=a")) assertNull(u, WidgetLinks.adding(URI(u)))
    }

    // Times

    @Test fun aTimeIsWrittenOutSinceNobodyDrawsTheWidgetAgain() {
        val zone = ZoneId.of("UTC")
        val at = Instant.parse("2026-10-12T09:05:00Z")
        assertEquals("09:05", WidgetClock.string(at, now, zone, "en"))
        assertEquals("10月12日 09:05", WidgetClock.string(at, now.plusSeconds(86_400), zone, "zh"))
        assertEquals("Oct 12 09:05", WidgetClock.string(at, now.plusSeconds(86_400), zone, "en"))
        assertEquals("Oct 12, 2026", WidgetClock.string(at, now.plusSeconds(86_400L * 365), zone, "en"))
    }

    // What fits

    private fun plan(blocks: List<String>, w: Int, h: Int, scale: Float = 1f, extra: String = "", hasNote: Boolean = false) =
        WidgetPlan.of(widget(row("todo/a", extra, blocks.joinToString(","))), w, h, scale, hasNote = hasNote)

    private val metric = """{"type":"metric","label":"Spent","value":12,"unit":"$"}"""
    private val trend = """{"type":"trend","label":"Week","points":[{"t":"1","v":1},{"t":"2","v":2},{"t":"3","v":null},{"t":"4","v":3}]}"""

    @Test fun theSizeIsTheRoomTheLauncherGives() {
        assertEquals(PhoneWidgetSize.small, PhoneWidgetSize.of(170, 180))
        assertEquals(PhoneWidgetSize.small, PhoneWidgetSize.of(350, 90))
        assertEquals(PhoneWidgetSize.medium, PhoneWidgetSize.of(350, 180))
        assertEquals(PhoneWidgetSize.large, PhoneWidgetSize.of(350, 380))
    }

    @Test fun aSmallOneShowsTheFirstBlockAlone() {
        val p = plan(listOf(trend, metric), 160, 160)
        assertEquals(WidgetBlock.Kind.trend, p.hero?.type)
        assertTrue(p.rows.isEmpty())
        assertTrue(p.chart >= 24)
        assertEquals(0, p.more)
    }

    @Test fun moreRoomShowsMoreRowsAndSaysHowManyAreLeft() {
        val blocks = listOf(trend) + List(12) { metric }
        val medium = plan(blocks, 350, 180)
        val large = plan(blocks, 350, 400)
        assertTrue(medium.isBeside)
        assertTrue("${medium.rows.size}", medium.rows.size in 3..5)
        assertTrue("${large.rows.size}", large.rows.size in 7..10)
        for (p in listOf(medium, large)) assertEquals(12, p.rows.size + p.more)
    }

    @Test fun nothingIsTallerThanItsRoom() {
        val checks = List(11) { check("t$it", "Row $it") }
        for (h in 90..500 step 7) for (scale in listOf(0.9f, 1f, 1.3f)) for (hasNote in listOf(false, true)) {
            val p = plan(checks, 320, h, scale, hasNote = hasNote)
            val used = 2 * WidgetPlan.PAD + WidgetPlan.header(false, scale) + p.rows.sumOf { WidgetPlan.row(it, scale).toDouble() } + (if (hasNote || p.more > 0) 18 * scale else 0f)
            assertTrue("$h × $scale: $used", p.rows.size == 1 || used <= h)
            assertNull(p.hero)
        }
    }

    @Test fun aCheckOverADrawingHasRoomForBoth() {
        val check = ""","action":{"id":"a","kind":"check","label":"Done"}}"""
        for (type in listOf("gauge", "progress")) {
            val plain = """{"type":"$type","label":"Load","value":3,"max":10}"""
            val both = plain.dropLast(1) + check
            val (p, c) = WidgetFace.blocks(widget(row("todo/a", "", "$plain,$both"))).map { WidgetPlan.row(it, 1f) }
            // The line grows from 24 to the 36 a finger needs, and the drawing is under it as before.
            assertEquals(p + 12, c)
        }
    }

    @Test fun aButtonUnderTheFirstBlockTakesItsRoomFromTheRows() {
        val button = metric.dropLast(1) + ""","action":{"id":"a","kind":"button","label":"Run"}}"""
        val rows = List(8) { metric }
        val without = plan(listOf(metric) + rows, 350, 300)
        val with = plan(listOf(button) + rows, 350, 300)
        assertTrue("${with.rows.size} < ${without.rows.size}", with.rows.size < without.rows.size)
    }

    @Test fun aNoteDoesNotPushTheTappedRowOut() {
        val checks = List(11) { check("t$it", "Row $it") }
        assertEquals(plan(checks, 320, 220).rows.size, plan(checks, 320, 220, hasNote = true).rows.size)
    }

    @Test fun aWidgetWithoutBlocksIsItsList() {
        val items = JSONArray(List(9) { JSONObject().put("text", "Item $it") })
        val p = WidgetPlan.of(widget(row("todo/a", ""","items":$items""", null)), 350, 180)
        assertNull(p.hero)
        assertEquals(9, p.items.size + p.more)
        assertTrue(p.items.size >= 3)
    }

    @Test fun aTallListShowsAllThatFits() {
        fun tall(height: Int) = JSONArray(List(20) { JSONObject().put("text", "Item $it") }).let { items ->
            WidgetPlan.of(widget(row("todo/a", ""","items":$items""", null)), 350, height)
        }
        assertEquals(0, tall(590).more)
        assertEquals(18, tall(540).items.size)
    }

    @Test fun aSmallListHasRoomForMoreShortItems() {
        fun small(text: String): Int {
            val items = JSONArray(List(9) { JSONObject().put("text", text) })
            return WidgetPlan.of(widget(row("todo/a", ""","items":$items""", null)), 170, 216).items.size
        }
        assertTrue(small("给植物浇水") > small("给房东打电话说暖气的事情，周五以前"))
    }

    @Test fun theTextSizeIsFollowedWithinReason() {
        assertEquals(0.9f, WidgetPlan.textScale(0.85f))
        assertEquals(1.15f, WidgetPlan.textScale(1.15f))
        assertEquals(1.3f, WidgetPlan.textScale(2f))
    }
}
