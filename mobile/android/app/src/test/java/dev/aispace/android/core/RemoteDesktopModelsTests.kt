package dev.aispace.android.core

import org.json.JSONObject
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.net.URI

class RemoteDesktopModelsTests {
    private val status = """
        {"ok":true,"enabled":true,"probing":false,"encoder":"x264enc","modes":["video","pictures"],"missing":[],
         "viewOnly":false,"passphrase":true,"platform":"darwin","supported":true,"locked":false,"unlock":false,
         "qualities":["auto","sharp","smooth"],"here":true,"sources":["displays","windows"],"program":"ai-space",
         "machines":[{"name":"mac","enabled":true,"health":"ok"},{"name":"david","peer":"david","enabled":false,"health":"ok","link":"mesh-direct"},{"peer":"x"}],
         "recent":[{"id":"s1","startedAt":1000,"endedAt":61000,"reason":"closed","path":"local","mode":"video","frames":12,"bytes":3400},{"startedAt":5}]}
    """.trimIndent()

    @Test fun readsTheStatus() {
        val st = Json.decode(status, DeskStatus)!!
        assertTrue(st.enabled && st.passphrase && st.here)
        assertEquals("x264enc", st.encoder)
        assertEquals(listOf("video", "pictures"), st.modes)
        assertEquals("darwin", st.platform)
        assertEquals(listOf("auto", "sharp", "smooth"), st.qualities)
        assertEquals(listOf("displays", "windows"), st.sources)
        // A machine without a name and a record without an id are left out.
        assertEquals(listOf("mac", "david"), st.machines.map { it.name })
        assertEquals(DeskMachine("david", "david", false, "ok", "mesh-direct"), st.machines[1])
        assertEquals(listOf("s1"), st.recent.map { it.id })
        assertEquals(61000.0, st.recent[0].endedAt!!, 0.0)
        // An older host sends none of the optional fields.
        val old = Json.decode("""{"enabled":false}""", DeskStatus)!!
        assertNull(old.supported)
        assertNull(old.qualities)
        assertTrue(old.machines.isEmpty())
    }

    @Test fun buildsTheRoutes() {
        val here = DeskMachine("mac")
        val peer = DeskMachine("david w", peer = "david w")
        assertEquals("/api/desktop/sessions", DesktopRoute.sessions(here))
        assertEquals("/api/peers/david%20w/desktop/sessions/a%2Fb", DesktopRoute.session(peer, "a/b"))
        assertEquals(
            URI("wss://space.example.com/api/peers/david%20w/desktop/ws?ticket=t%2B1"),
            DesktopRoute.socket(peer, "t+1", URI("https://space.example.com/some/page")),
        )
        assertEquals(URI("ws://10.0.2.2:4100/api/desktop/ws?ticket=abc"), DesktopRoute.socket(here, "abc", URI("http://10.0.2.2:4100")))
    }

    @Test fun readsTheTicketAnswer() {
        assertEquals(
            DeskTicket.Ticket("s1", "t1", "sharp"),
            DeskTicket.read(200, """{"ok":true,"id":"s1","ticket":"t1","expiresIn":30,"modes":["video"],"quality":"sharp"}"""),
        )
        assertEquals(DeskTicket.Passphrase("passphrase required"), DeskTicket.read(401, """{"ok":false,"error":"passphrase required"}"""))
        assertEquals(DeskTicket.Passphrase("passphrase wrong"), DeskTicket.read(401, """{"ok":false,"error":"passphrase wrong"}"""))
        assertEquals(DeskTicket.SignIn, DeskTicket.read(401, """{"error":"unauthorized"}"""))
        assertEquals(DeskTicket.SignIn, DeskTicket.read(302, ""))
        assertEquals(DeskTicket.Away("too many tries"), DeskTicket.read(429, """{"ok":false,"error":"too many tries"}"""))
        assertEquals(DeskTicket.Away("HTTP 500"), DeskTicket.read(500, "oops"))
        assertEquals(DeskTicket.Refused("desktop is not enabled"), DeskTicket.read(404, """{"ok":false,"error":"desktop is not enabled"}"""))
        assertEquals(DeskTicket.Refused("no ticket"), DeskTicket.read(200, """{"ok":true}"""))
    }

    @Test fun decodesAndEncodesFrames() {
        val payload = byteArrayOf(0, 0, 0, 1, 0x65, 1, 2)
        val bytes = DeskFrame.encode(DeskFrame.VIDEO, true, 4_000_000_000L, 1234.5, payload)
        assertEquals(DeskFrame.HEADER + payload.size, bytes.size)
        // The layout protocol.ts writes: kind, flags, a big-endian u32, a big-endian float64.
        assertEquals(1, bytes[0].toInt())
        assertEquals(1, bytes[1].toInt())
        assertEquals(0xEE.toByte(), bytes[2])
        val f = DeskFrame.decode(bytes)!!
        assertEquals(DeskFrame.VIDEO, f.kind)
        assertTrue(f.key)
        assertEquals(4_000_000_000L, f.num)
        assertEquals(1234.5, f.time, 0.0)
        assertArrayEquals(payload, f.data)
        val picture = DeskFrame.decode(DeskFrame.encode(DeskFrame.PICTURE, false, 7, 0.0, byteArrayOf(-1, -40)))!!
        assertEquals(DeskFrame.PICTURE, picture.kind)
        assertFalse(picture.key)
        assertNull(DeskFrame.decode(ByteArray(10)))
    }

    @Test fun readsTheHostsMessages() {
        val ready = DeskHostMessage.read(
            """{"type":"ready","mode":"video","modes":["video","pictures"],"width":1280,"height":800,"encoder":"vtenc","input":true,"quality":"auto","path":"direct","unlocked":true,"sourceWidth":2560,"sourceHeight":1600,"display":2}""",
        ) as DeskHostMessage.Ready
        assertEquals(1280, ready.width)
        assertTrue(ready.input)
        assertEquals(SourceRef.Display(2), ready.source)
        assertEquals(2560, ready.sourceWidth)
        assertEquals(DeskHostMessage.Mode("pictures", "slow path"), DeskHostMessage.read("""{"type":"mode","mode":"pictures","reason":"slow path"}"""))
        val sources = DeskHostMessage.read(
            """{"type":"sources","displays":[{"id":1,"name":"Built-in","width":1440,"height":900,"pixelWidth":2880,"pixelHeight":1800,"main":true}],"windows":[{"id":9,"app":"Safari","title":"Docs","width":800,"height":600,"onScreen":true}]}""",
        ) as DeskHostMessage.Sources
        assertEquals("2880×1800", DeskRules.displayHint(sources.displays[0]))
        assertEquals(listOf(9L), sources.windows!!.map { it.id })
        assertNull((DeskHostMessage.read("""{"type":"sources","displays":[],"windowsNeed":"screen"}""") as DeskHostMessage.Sources).windows)
        assertEquals(
            DeskHostMessage.Source(SourceRef.Window(9), 800, 600, null, null, null),
            DeskHostMessage.read("""{"type":"source","window":9,"width":800,"height":600}"""),
        )
        assertEquals(DeskHostMessage.Stats(30.0, 2500.0, 42.0, 0.0, null), DeskHostMessage.read("""{"type":"stats","fps":30,"kbps":2500,"delayMs":42,"held":0}"""))
        assertEquals(DeskHostMessage.Closed("idle"), DeskHostMessage.read("""{"type":"closed","reason":"idle"}"""))
        assertEquals(DeskHostMessage.Error("helper: gone"), DeskHostMessage.read("""{"type":"error","error":"helper: gone"}"""))
        assertNull(DeskHostMessage.read("""{"type":"pong"}"""))
        assertNull(DeskHostMessage.read("not json"))
    }

    @Test fun writesTheViewersMessages() {
        fun o(s: String) = JSONObject(s)
        assertEquals(5L, o(DeskSend.ack(5, 100)).getLong("num"))
        assertEquals("ack", o(DeskSend.ack(5, 100)).getString("type"))
        val p = o(DeskSend.pointer(1.5, -0.2, 2))
        assertEquals(1.0, p.getDouble("x"), 0.0)
        assertEquals(0.0, p.getDouble("y"), 0.0)
        assertEquals(2, p.getInt("buttons"))
        assertEquals(-40.0, o(DeskSend.wheel(0.0, -40.0)).getDouble("dy"), 0.0)
        val k = o(DeskSend.key("KeyA", "a", true))
        assertEquals("KeyA", k.getString("code"))
        assertTrue(k.getBoolean("down"))
        assertEquals("你好", o(DeskSend.text("你好")).getString("text"))
        assertEquals(3L, o(DeskSend.source(SourceRef.Display(3))).getLong("display"))
        assertEquals(9L, o(DeskSend.source(SourceRef.Window(9))).getLong("window"))
        assertEquals("bye", o(DeskSend.bye()).getString("type"))
        assertEquals("pictures", o(DeskSend.mode("pictures")).getString("mode"))
        assertEquals("sharp", DeskSend.sessionBody(mapOf("quality" to "sharp", "display" to 2L)).getString("quality"))
    }

    @Test fun foldsTheHostsMessagesIntoTheInfo() {
        var info = DeskInfo()
        info = info.apply(DeskHostMessage.read("""{"type":"ready","mode":"video","modes":["video","pictures"],"width":1280,"height":800,"input":true,"quality":"sharp","display":1}""")!!, 0)
        assertEquals("video", info.mode)
        assertEquals("sharp", info.quality)
        info = info.apply(DeskHostMessage.Stats(25.0, 900.0, 60.0, 0.0, 1200.0), 0)
        assertEquals(60.0, info.delayMs!!, 0.0)
        assertEquals(1200.0, info.targetKbps!!, 0.0)
        val mode = DeskHostMessage.Mode("pictures", "slow path")
        assertTrue(info.isNotice(mode))
        info = info.apply(mode, 2)
        assertEquals(DeskInfo.Notice("mode", "slow path", 3), info.notice)
        // A mode change the viewer asked for is no notice.
        assertFalse(info.isNotice(DeskHostMessage.Mode("video", null)))
        info = info.apply(DeskHostMessage.Source(SourceRef.Window(4), 640, 480, null, null, null), 3)
        assertEquals(640, info.width)
        assertEquals(SourceRef.Window(4), info.source)
        assertEquals("pictures", info.mode)
        info = info.apply(DeskHostMessage.Closed("idle"), 3)
        assertTrue(info.answered)
        assertEquals("idle", info.note)
    }

    @Test fun theHostSaysWhetherItTakesKeysTogether() {
        fun keys(more: String) = (DeskHostMessage.read("""{"type":"ready","mode":"video","input":true$more}""") as DeskHostMessage.Ready).keys
        assertTrue(keys(""","keys":true"""))
        // An older host says nothing of it.
        assertFalse(keys(""))
        assertFalse(keys(""","keys":1"""))
        val o = JSONObject(DeskSend.keys(DeskKeys.press("KeyH", "H", listOf("ShiftLeft"))))
        assertEquals("keys", o.getString("type"))
        val a = o.getJSONArray("keys")
        assertEquals(
            listOf("ShiftLeft::true", "KeyH:H:true", "KeyH:H:false", "ShiftLeft::false"),
            (0 until a.length()).map { a.getJSONObject(it) }.map { "${it.getString("code")}:${it.getString("key")}:${it.getBoolean("down")}" },
        )
    }
}
