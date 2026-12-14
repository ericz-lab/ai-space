package dev.aispace.android.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class SpaceStatusTests {
    private val mesh = """
    {"ok":true,"available":true,"suffix":"ts.internal",
     "self":{"name":"seoul","dnsName":"seoul.ts.internal","addresses":["fd7a:115c:a1e0::1","100.64.0.1"],"online":true,"os":"linux","tags":["tag:hub"]},
     "nodes":[
      {"name":"macbook","dnsName":"macbook.ts.internal","addresses":["100.64.0.2"],"online":true,"os":"macOS","tags":[],"path":"direct","relay":"seoul"},
      {"name":"thinkbook","dnsName":"thinkbook.ts.internal","addresses":["100.64.0.3"],"online":true,"tags":[],"path":"relay"},
      {"name":"phone","dnsName":"phone.ts.internal","addresses":["100.64.0.4"],"online":true,"tags":[],"path":"idle"},
      {"name":"laptop","dnsName":"","addresses":[],"online":false,"tags":[],"path":"idle"},
      {"dnsName":"broken"}
     ],
     "connections":[{"id":"c1","name":"seoul","host":"seoul.ts.internal","onMesh":true,"node":"seoul","path":"direct"}]}
    """.trimIndent()

    @Test fun readsTheMeshThisMachineFirst() {
        val m = MeshInfo.decode(mesh)!!
        assertEquals(listOf("seoul", "macbook", "thinkbook", "phone", "laptop"), m.all.map { it.name })
        assertEquals("100.64.0.1", m.self!!.address)
        assertEquals("laptop", m.nodes.last().id)
        assertEquals("macOS", m.nodes[0].os)
        assertEquals(listOf("tag:hub"), m.self!!.tags)
    }

    @Test fun aMeshThatIsNotAvailableIsLeftOut() {
        assertNull(MeshInfo.decode("""{"ok":true,"available":false,"reason":"no mesh client","nodes":[]}"""))
        assertNull(MeshInfo.decode("""{"ok":false,"error":"unauthorized"}"""))
        assertNull(MeshInfo.decode("<html>"))
        assertNull(MeshInfo.decode(null))
    }

    @Test fun meshWordsAndDotsFollowThePanel() {
        val m = MeshInfo.decode(mesh)!!
        val self = m.self!!
        assertEquals(MeshNode.State.online, self.state(true))
        assertEquals(StatusTone.ok, self.tone(true))
        val (direct, relay, idle, offline) = m.nodes
        assertEquals(MeshNode.State.direct, direct.state(false))
        assertEquals(StatusTone.ok, direct.tone(false))
        assertEquals(MeshNode.State.relay, relay.state(false))
        assertEquals(StatusTone.paused, relay.tone(false))
        assertEquals(MeshNode.State.idle, idle.state(false))
        assertEquals(StatusTone.idle, idle.tone(false))
        // Offline is grey, not red: a laptop that sleeps is not a fault.
        assertEquals(MeshNode.State.offline, offline.state(false))
        assertEquals(StatusTone.idle, offline.tone(false))
        // A node whose path the client does not say reads up.
        assertEquals(MeshNode.State.online, MeshNode("x", online = true).state(false))
    }

    private val connections = """
    {"ok":true,"spaceId":"s0","connections":[
      {"id":"c1","remoteSpaceId":"aaaaaaaa-1","direction":"outgoing","url":"http://seoul.ts.internal:8700","enabled":true,"connected":true,"remoteName":"seoul","via":"endpoint","mesh":{"node":"seoul","path":"direct"}},
      {"id":"c2","remoteSpaceId":"bbbbbbbb-2","direction":"outgoing","url":"http://box.ts.internal:8700","fallback":"https://box.example.com","enabled":true,"connected":true,"alias":"box","via":"fallback"},
      {"id":"c3","remoteSpaceId":"cccccccc-3","direction":"outgoing","url":"http://tb.ts.internal:8700","enabled":true,"connected":true,"peer":{"name":"thinkbook","state":"ok"},"via":"endpoint","mesh":{"node":"thinkbook","path":"relay"}},
      {"id":"c4","remoteSpaceId":"dddddddd-4","direction":"outgoing","url":"http://idle.ts.internal:8700","enabled":true,"remoteName":"idle","mesh":{"node":"idle"}},
      {"id":"c5","remoteSpaceId":"eeeeeeee-5","direction":"incoming","enabled":true,"remoteName":"david"},
      {"id":"c6","remoteSpaceId":"ffffffff-6","direction":"outgoing","url":"https://off.example.com","enabled":false,"remoteName":"off","via":"fallback","fallback":"https://x.example.com"},
      {"remoteName":"no id"}
    ]}
    """.trimIndent()

    @Test fun saysHowEachPeerIsReached() {
        val c = PeerConnection.decode(connections)!!
        assertEquals(6, c.size)
        assertEquals(PeerReach.MeshDirect, PeerReach.of("seoul", c))
        // A channel on its fallback goes through the public edge, whatever its endpoint is.
        assertEquals(PeerReach.Fallback("box.example.com"), PeerReach.of("box", c))
        // The peer's own name wins over the connection's label.
        assertEquals(PeerReach.MeshRelay, PeerReach.of("thinkbook", c))
        assertEquals(PeerReach.Mesh, PeerReach.of("idle", c))
        // An incoming connection, a disabled one, an unknown peer: nothing is claimed.
        assertNull(PeerReach.of("david", c))
        assertNull(PeerReach.of("off", c))
        assertNull(PeerReach.of("nobody", c))
        assertEquals("bbbbbbbb", PeerConnection(id = "x", remoteSpaceId = "bbbbbbbb-2").label)
        assertNull(PeerConnection.decode("""{"ok":false}"""))
    }

    @Test fun readsTheUptime() {
        val u = SpaceUptime.decode("""{"ok":true,"uptime":{"startedAt":"2026-12-08T01:00:00.000Z","currentMs":3723000,"totalMs":90061000,"firstStartedAt":"2026-11-01T00:00:00.000Z","restarts":4}}""")!!
        assertEquals(3723000.0, u.currentMs, 0.0)
        assertEquals("2026-11-01T00:00:00.000Z", u.firstStartedAt)
        assertEquals(4, u.restarts)
        assertNull(SpaceUptime.decode("""{"ok":false,"error":"not started"}"""))
    }

    @Test fun durationsReadAsThePanelWritesThem() {
        assertEquals("250 ms", StatusWords.duration(250.0, "en"))
        assertEquals("45s", StatusWords.duration(45_000.0, "en"))
        assertEquals("5m", StatusWords.duration(300_000.0, "en"))
        assertEquals("1h 2m", StatusWords.duration(3_723_000.0, "en"))
        assertEquals("1d 1h", StatusWords.duration(90_061_000.0, "en"))
        assertEquals("2d", StatusWords.duration(172_800_000.0, "en"))
        assertEquals("1 小时 2 分", StatusWords.duration(3_723_000.0, "zh"))
        assertEquals("1 天 1 小时", StatusWords.duration(90_061_000.0, "zh"))
        assertEquals("3 分 5 秒", StatusWords.duration(185_000.0, "zh"))
    }

    private val model = """
    {"ok":true,"backend":"cli","runtimes":[],"fallback":{"codex/basic":["bare:codex/basic","box:codex/basic"]},"servesPeers":["box"],
     "machines":[
      {"machine":"","runtime":"claude","kind":"claude","installed":true,"signedIn":true,"checkedAt":"2026-12-08T00:00:00.000Z","lastOkAt":"2026-12-08T00:00:00.000Z","used":true},
      {"machine":"box","runtime":"codex","kind":"codex","reachable":false,"used":true,"problem":"unreachable"},
      {"machine":"","runtime":"dsh","kind":"api","limitedUntil":"2026-12-09T00:00:00.000Z","restKind":"quota","used":true,"problem":"limited"},
      {"machine":"","runtime":"gemini","kind":"gemini","installed":false,"used":false},
      {"machine":"","runtime":"kimi","kind":"kimi","probeTimedOut":true,"used":false},
      {"machine":"","runtime":"bare","kind":"codex","used":false},
      {"machine":"x"}
     ]}
    """.trimIndent()

    @Test fun readsRuntimesAndTheirStates() {
        val r = RuntimeStatus.decode(model)!!
        assertEquals(6, r.cells.size)
        assertEquals(listOf("box"), r.servesPeers)
        assertEquals(listOf(FallbackList("codex/basic", listOf("bare:codex/basic", "box:codex/basic"))), r.fallback)
        assertEquals("codex/basic → bare:codex/basic, box:codex/basic", StatusWords.fallbacks(r.fallback))
        val states = r.cells.map { it.state }
        assertEquals(CellState(StatusTone.ok, CellWord.ready), states[0])
        assertEquals(CellState(StatusTone.down, CellWord.unreachable), states[1])
        // A resting cell says why it rests.
        assertEquals(CellState(StatusTone.paused, CellWord.limited, "quota"), states[2])
        // Unused and not installed is grey, not red.
        assertEquals(CellState(StatusTone.idle, CellWord.notInstalled), states[3])
        assertEquals(CellWord.probeTimedOut, states[4].word)
        assertEquals(CellWord.unchecked, states[5].word)
        assertEquals("|claude", r.cells[0].id)
        assertNull(RuntimeStatus.decode("nope"))
    }

    private val speech = """
    {"ok":true,"configured":true,"source":"providers.yaml","warnings":["a warning"],
     "default":{"asr":"voice-studio","tts":"voice-studio"},"fallback":{"asr":["openai"],"tts":[]},
     "voices":{},"terms":[],
     "providers":[
      {"provider":"voice-studio","kind":"speech-server","capabilities":["transcribe","speak"],"selfHosted":true,"where":"david","located":true,"reachable":true,"lastOkAt":"2026-12-08T00:00:00.000Z","roles":["asr","tts"],"used":true},
      {"provider":"openai","kind":"openai","capabilities":["transcribe"],"selfHosted":false,"where":"api.openai.com","off":"OPENAI_API_KEY is not set","located":true,"roles":["asr fallback"],"used":true,"problem":"off"},
      {"provider":"local","kind":"whisper","capabilities":["transcribe"],"selfHosted":true,"where":"","located":false,"roles":[],"used":false},
      {"kind":"broken"}
     ],
     "usage24h":{"calls":12,"errors":1,"audioSeconds":90,"chars":3400,"costUsd":0.012,"unpriced":2,"durationMs":1000}}
    """.trimIndent()

    @Test fun readsSpeechProvidersAndTheirStates() {
        val s = SpeechStatus.decode(speech)!!
        assertTrue(s.shown)
        assertEquals(listOf("voice-studio", "openai", "local"), s.providers.map { it.provider })
        assertEquals(listOf("asr" to "voice-studio", "tts" to "voice-studio"), s.defaults)
        assertEquals("asr → voice-studio; tts → voice-studio", StatusWords.pairs(s.defaults))
        // An empty fallback list is no fallback.
        assertEquals(listOf(FallbackList("asr", listOf("openai"))), s.fallback)
        assertEquals(SpeechStatus.Usage(12, 90.0, 3400, 0.012, 2), s.usage)
        assertEquals(listOf("a warning"), s.warnings)
        assertEquals(CellState(StatusTone.ok, CellWord.ready), s.providers[0].state)
        assertEquals(CellState(StatusTone.down, CellWord.off), s.providers[1].state)
        assertEquals(CellState(StatusTone.idle, CellWord.notFound), s.providers[2].state)
        assertEquals("", s.providers[2].where)
    }

    @Test fun aSpeechConfigurationThatDoesNotLoadStillShows() {
        val s = SpeechStatus.decode("""{"ok":true,"configured":false,"configError":"bad yaml","warnings":[],"default":{},"fallback":{},"providers":[],"usage24h":{"calls":0}}""")!!
        assertTrue(s.shown)
        assertEquals("bad yaml", s.configError)
        assertFalse(SpeechStatus.decode("""{"ok":true,"providers":[]}""")!!.shown)
    }

    @Test fun countsProblemsAsThePanelDoes() {
        val settings = SpaceSettings(
            services = listOf(
                SpaceService("a", title = "A", health = "down", status = "active"),
                SpaceService("b", peer = "box", title = "B", health = "down", status = "active"),
                SpaceService("c", title = "C", health = "down", status = "paused"),
                SpaceService("d", title = "D", health = "ok", status = "active"),
            ),
            backups = listOf(SpaceBackup("a", stale = true), SpaceBackup("b", stale = true, retired = true), SpaceBackup("c", stale = false)),
        )
        val report = StatusReport(runtimes = RuntimeStatus.decode(model), speech = SpeechStatus.decode(speech))
        // Two services down, one peer, one stale backup, two runtimes, one speech provider.
        assertEquals(7, StatusReport.problems(settings, 1, report))
        assertEquals(0, StatusReport.problems(null, 0, null))
        assertEquals(1, StatusReport.problems(null, 0, StatusReport(speech = SpeechStatus(configError = "x"))))
    }

    @Test fun offersOnlyTheActionsThatDoSomethingNow() {
        val up = SpaceService("todo", title = "Todo", health = "ok", status = "active", supervisor = "space")
        assertEquals(listOf(ServiceAction.stop, ServiceAction.restart), ServiceControl.actions(up))
        assertEquals(listOf(ServiceAction.start, ServiceAction.restart), ServiceControl.actions(up.copy(health = "down")))
        assertEquals(ServiceAction.entries.toList(), ServiceControl.actions(up.copy(health = "unknown")))
        // Not the operator's unit, not a peer's service, not a paused app.
        assertTrue(ServiceControl.actions(up.copy(supervisor = "operator")).isEmpty())
        assertTrue(ServiceControl.actions(up.copy(supervisor = null)).isEmpty())
        assertTrue(ServiceControl.actions(up.copy(peer = "box")).isEmpty())
        assertTrue(ServiceControl.actions(up.copy(status = "paused")).isEmpty())
        assertEquals("/api/apps/my%20app/service", ServiceControl.path("my app"))
    }

    @Test fun readsTheUnitAndLegacyPeersFromServices() {
        val s = SpaceSettings.decode(
            services = """{"ok":true,"services":[
              {"app":"todo","title":"Todo","port":8801,"health":"down","status":"active","supervisor":"space","supervision":{"action":"failed","error":"unit failed"}},
              {"app":"notes","title":"Notes","port":8802,"health":"ok","status":"active","supervisor":"space","supervision":{"action":"unchanged"}}
            ],"peers":[{"name":"old","via":"http","health":"ok"},{"name":"box","via":"connection","health":"ok"}]}""",
            backups = null,
        )
        assertTrue(s.services[0].unitProblem)
        assertEquals("unit failed", s.services[0].supervisionError)
        assertFalse(s.services[1].unitProblem)
        assertEquals(setOf("old"), s.legacyPeers)
    }
}
