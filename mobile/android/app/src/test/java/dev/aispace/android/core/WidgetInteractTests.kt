package dev.aispace.android.core

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

/**
 * A card's interactions: the web panel's src/web/widgets/widget-rules.test.ts and widget-interact.test.ts case for case (and the
 * iPhone's WidgetInteractTests.swift), then what the phone reads from the payload (views, copy,
 * actions, frames) and how it stays whole when a Space sends none of it or sends it malformed.
 */
class WidgetInteractTests {
    private fun blocks(json: String): List<WidgetBlock> = Json.lossy(JSONArray(json), WidgetBlock)
    private fun widget(json: String): CatalogWidget = CatalogWidget.from(JSONObject(json))!!

    @Test fun nearestIndexIsTheSlotUnderTheFinger() {
        assertEquals(0, WidgetInteract.nearestIndex(0.0, 200.0, 10))
        assertEquals(0, WidgetInteract.nearestIndex(19.9, 200.0, 10))
        assertEquals(1, WidgetInteract.nearestIndex(20.0, 200.0, 10))
        assertEquals(9, WidgetInteract.nearestIndex(199.0, 200.0, 10))
        assertEquals(9, WidgetInteract.nearestIndex(260.0, 200.0, 10))
        assertEquals(0, WidgetInteract.nearestIndex(-5.0, 200.0, 10))
        assertEquals(0, WidgetInteract.nearestIndex(150.0, 200.0, 1))
        assertEquals(-1, WidgetInteract.nearestIndex(10.0, 0.0, 5))
        assertEquals(-1, WidgetInteract.nearestIndex(10.0, 100.0, 0))
    }

    @Test fun pagesOfRows() {
        assertEquals(listOf(listOf(1, 2)), WidgetInteract.pages(listOf(1, 2), 2))
        assertEquals(listOf(emptyList<Int>()), WidgetInteract.pages(emptyList<Int>(), 2))
        assertEquals(listOf(listOf(1, 2), listOf(3, 4), listOf(5)), WidgetInteract.pages(listOf(1, 2, 3, 4, 5), 2))
        assertEquals(listOf(10, 1), WidgetInteract.pages((0 until 11).toList(), 10).map { it.size })
    }

    @Test fun aClearHorizontalSwipeMovesOnePage() {
        assertEquals(1, WidgetInteract.swipePage(0, 3, -80.0, 5.0))
        assertEquals(0, WidgetInteract.swipePage(1, 3, 80.0, 5.0))
        assertEquals(2, WidgetInteract.swipePage(2, 3, -80.0, 0.0))
        assertEquals(0, WidgetInteract.swipePage(0, 3, -20.0, 0.0))
        assertEquals(0, WidgetInteract.swipePage(0, 3, -60.0, 60.0))
        assertEquals(0, WidgetInteract.step(0, 3, forward = false))
        assertEquals(2, WidgetInteract.step(1, 3, forward = true))
        assertEquals(2, WidgetInteract.step(2, 3, forward = true))
    }

    @Test fun blockChangesByPlaceTypeAndLabel() {
        fun m(label: String, v: Double?) = """{"type":"metric","label":"$label","value":${v ?: "null"}}"""
        fun s(label: String, v: String) = """{"type":"status","label":"$label","value":"$v"}"""
        fun tr(vs: List<Double?>) = """{"type":"trend","label":"t","style":"line","points":[${vs.mapIndexed { i, v -> """{"t":"2026-11-0${i + 1}","v":${v ?: "null"}}""" }.joinToString(",")}]}"""
        fun b(vararg xs: String) = blocks("[${xs.joinToString(",")}]")
        assertEquals(listOf(null), WidgetInteract.blockChanges(null, b(m("a", 1.0))))
        assertEquals(
            listOf(BlockChange.up, BlockChange.down, BlockChange.text, null, null),
            WidgetInteract.blockChanges(
                b(m("a", 1.0), m("b", 5.0), s("c", "up"), m("d", 1.0), tr(listOf(1.0, 2.0))),
                b(m("a", 2.0), m("b", 4.0), s("c", "down"), m("other", 9.0), tr(listOf(1.0, 2.0, null))),
            ),
        )
        assertEquals(listOf(BlockChange.text), WidgetInteract.blockChanges(b(m("a", null)), b(m("a", 3.0))))
        assertEquals(listOf(null), WidgetInteract.blockChanges(b(m("a", 3.0)), b(m("a", 3.0))))
        assertEquals(listOf(BlockChange.down), WidgetInteract.blockChanges(b(tr(listOf(1.0, 2.0))), b(tr(listOf(1.0, 2.0, 1.0)))))
        // A block that moved to another place is a different thing there: no mark.
        assertEquals(listOf(null, null), WidgetInteract.blockChanges(b(m("a", 1.0), m("b", 2.0)), b(m("b", 3.0), m("a", 1.0))))
    }

    @Test fun theChosenViewIsKeptPerWidget() {
        var stored: String? = null
        val c = WidgetViewChoice({ stored }, { stored = it })
        assertEquals("today", c.load("usage/spend", listOf("today", "7d")))
        c.save("usage/spend", "7d")
        c.save("other/w", "b")
        assertEquals("7d", c.load("usage/spend", listOf("today", "7d")))
        assertEquals("today", c.load("usage/spend", listOf("today", "30d")))
        assertEquals("b", JSONObject(stored!!).getString("other/w"))
        stored = "not a map"
        assertEquals("today", c.load("usage/spend", listOf("today", "7d")))
    }

    @Test fun aPointsTimeIsShownWhenFinerThanADay() {
        assertFalse(WidgetInteract.isTimed("2026-10-14"))
        assertFalse(WidgetInteract.isTimed("2026-10-14T00:00:00Z"))
        assertFalse(WidgetInteract.isTimed("2026-10-14T00:00:00.000Z"))
        assertFalse(WidgetInteract.isTimed("2026-10-14T00:00+00:00"))
        assertTrue(WidgetInteract.isTimed("2026-10-14T05:00:00Z"))
        assertTrue(WidgetInteract.isTimed("2026-10-14T00:00:30Z"))
    }

    private val todo = """
    {"id":"todo/today","app":"todo","name":"today","title":"Todo","kind":"items","size":"1x2","ok":true,"items":[],
     "frame":{"w":0.5,"h":412},
     "blocks":[
       {"type":"metric","label":"Open","value":3,"copy":"three"},
       {"type":"status","label":"Buy milk","value":"today","action":{"id":"done:1","kind":"check","label":{"en":"Mark done","zh":"标记完成"}}},
       {"type":"status","label":"Odd","value":"x","action":{"id":"x","kind":"input","label":"no input on a block"}},
       {"type":"status","label":"Bad id","value":"x","action":{"id":"has space","kind":"button","label":"b"},"copy":""},
       {"type":"status","label":"Restart","value":"down","action":{"id":"restart:api","kind":"button","label":"Restart","confirm":"Restart now?"}}
     ],
     "views":[
       {"id":"today","label":"Today","blocks":[{"type":"metric","label":"Open","value":3}]},
       {"id":"week","label":{"en":"Week","zh":"本周"},"blocks":[{"type":"metric","label":"Open","value":9,"action":{"id":"done:9","kind":"check","label":"x"}}]},
       {"id":"today","label":"Again","blocks":[{"type":"metric","label":"Open","value":1}]},
       {"id":"Bad","label":"Bad id","blocks":[{"type":"metric","label":"Open","value":1}]},
       {"id":"empty","label":"Empty","blocks":[{"type":"nope","label":"x"}]}
     ],
     "actions":[
       {"id":"add","kind":"input","label":"Add","placeholder":{"en":"Add a task…","zh":"添加待办…"}},
       {"id":"add2","kind":"input","label":"A second input"},
       {"id":"rerun","kind":"button","label":"Run","confirm":{"en":"Run now?"}},
       {"id":"tick","kind":"check","label":"no check on a card"},
       {"id":"later","kind":"teleport","label":"unknown kind"},
       {"id":"b2","kind":"button","label":"Two"},
       {"id":"b3","kind":"button","label":"Three"}
     ]}
    """

    @Test fun viewsCopyActionsAndFrameAreRead() {
        val w = widget(todo)
        assertEquals(WidgetFrame(0.5, 412.0), w.frame)
        val b = w.blocks!!
        assertEquals(5, b.size)
        assertEquals("three", b[0].copy)
        assertEquals(WidgetAction("done:1", WidgetAction.Kind.check, BlockText.ByLanguage(mapOf("en" to "Mark done", "zh" to "标记完成"))), b[1].action)
        // An input is no block's control, an id out of the contract is no action, empty copy is none.
        assertNull(b[2].action)
        assertNull(b[3].action)
        assertNull(b[3].copy)
        assertEquals(BlockText.Plain("Restart now?"), b[4].action?.confirm)
        // Two to four views with unique ids; the repeated, malformed and empty ones are dropped.
        assertEquals(listOf("today", "week"), w.cardViews?.map { it.id })
        assertEquals("本周", w.cardViews!![1].label.text("zh"))
        // One input, buttons, at most three; a check or an unknown kind is no card control.
        assertEquals(listOf("add", "rerun", "b2"), w.cardActions.map { it.id })
        assertEquals("添加待办…", w.cardActions[0].placeholder?.text("zh"))
        assertEquals(setOf("add", "rerun", "b2", "done:1", "restart:api", "done:9"), w.declaredActions)
    }

    @Test fun aPeersCardHasNoActionsWhateverItsPayloadSays() {
        val w = widget(todo.replace("\"id\":\"todo/today\",", "\"id\":\"lab/todo/today\",\"peer\":\"lab\","))
        assertTrue(w.cardActions.isEmpty())
        assertTrue(w.declaredActions.isEmpty())
        assertEquals(2, w.cardViews?.size)
    }

    @Test fun malformedNewFieldsLeaveTheCardAsItWas() {
        val w = widget(
            """{"id":"a/w","app":"a","name":"w","title":"A","kind":"items","size":"2x1","ok":true,"items":[{"text":"one"}],
             "frame":{"w":"wide","h":300},"views":"nope","actions":{"id":"x"},
             "blocks":[{"type":"metric","label":"M","value":1,"action":"click me","copy":42},{"type":"hologram","label":"?"}]}""",
        )
        assertNull(w.frame)
        assertNull(w.cardViews)
        assertTrue(w.cardActions.isEmpty())
        assertEquals(1, w.blocks?.size)
        assertNull(w.blocks!![0].action)
        assertNull(w.blocks!![0].copy)
        assertNull(widget("""{"id":"b/w","app":"b","name":"w","title":"B","ok":true,"items":[],"frame":{"w":0.5,"h":-1}}""").frame)
    }

    @Test fun theAnswerOfAnActionOrARefresh() {
        val fresh = """{"ok":true,"message":{"en":"Added","zh":"已添加"},"widget":{"id":"todo/today","app":"todo","name":"today","title":"Todo","ok":true,"items":[]}}"""
        val ok = WidgetAnswer.decode(200, fresh) as WidgetAnswer.Ok
        assertEquals("todo/today", ok.widget.id)
        assertEquals("已添加", ok.message?.text("zh"))
        assertEquals(WidgetAnswer.Failed("the bank list is read-only"), WidgetAnswer.decode(502, """{"ok":false,"error":"the bank list is read-only"}"""))
        assertEquals(WidgetAnswer.Failed("HTTP 404"), WidgetAnswer.decode(404, "Not Found"))
        assertEquals(WidgetAnswer.Failed("HTTP 200"), WidgetAnswer.decode(200, """{"ok":true}"""))
    }

    @Test fun aConfirmedActionGoesOnlyWhileTheCardAsItIsNowStillOffersIt() {
        val before = widget(todo)
        val rerun = before.cardActions.first { it.id == "rerun" }
        assertTrue(WidgetInteract.stillOffered(before, rerun))
        // The card was read again while its confirm was asked: the action is gone, or the card fails.
        val after = widget(todo.replace("""{"id":"rerun","kind":"button","label":"Run","confirm":{"en":"Run now?"}},""", ""))
        assertFalse(WidgetInteract.stillOffered(after, rerun))
        val failing = widget(todo.replaceFirst("\"ok\":true", "\"ok\":false"))
        assertFalse(WidgetInteract.stillOffered(failing, rerun))
        // A block's action counts, in any view.
        val week = before.cardViews!!.first { it.id == "week" }.blocks.first().action!!
        assertTrue(WidgetInteract.stillOffered(before, week))
    }
}
