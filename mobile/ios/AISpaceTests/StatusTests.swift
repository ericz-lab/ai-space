import Foundation
import Testing
#if canImport(AISpace)
@testable import AISpace
#endif

/// Settings › Status: uptime, mesh, runtimes, speech, peer reach, service controls and the problem tally.
@MainActor
struct StatusTests {
    static let mesh = #"{"ok":true,"available":true,"self":{"name":"mac","dnsName":"mac.ts.net","addresses":["fd7a::1","100.64.0.1"],"online":true,"tags":[]},"nodes":[{"name":"david","addresses":["100.64.0.2"],"online":true,"tags":[],"path":"direct","os":"linux"},{"name":"seoul","addresses":["100.64.0.3"],"online":true,"tags":[],"path":"relay","relay":"tok"},{"name":"phone","addresses":[],"online":false,"tags":[]},{"name":"idle","addresses":[],"online":true,"tags":[],"path":"idle"}],"connections":[{"id":"c1","name":"david","host":"100.64.0.2","onMesh":true,"node":"david","path":"direct"}]}"#

    static let runtimes = #"{"machines":[{"machine":"","runtime":"claude","kind":"claude-code","checkedAt":"2026-12-08T09:00:00Z","used":true},{"machine":"david","runtime":"codex","kind":"codex","limitedUntil":"2026-12-08T12:00:00Z","restKind":"quota","used":true,"problem":"limited"},{"machine":"","runtime":"gemini","installed":false,"used":false},{"machine":"x","runtime":"r","reachable":false,"used":true,"problem":"unreachable"}],"servesPeers":["seoul"],"fallback":{"codex/basic":["claude/basic"]}}"#

    static let speech = #"{"configured":true,"source":"providers.yaml","warnings":["w1"],"default":{"asr":"vs","tts":"vs","live":null},"fallback":{"asr":["zp"],"tts":[]},"providers":[{"provider":"vs","kind":"speech-server","capabilities":["asr","tts"],"selfHosted":true,"where":"david","located":true,"roles":["asr","tts"],"used":true},{"provider":"zp","kind":"gateway","capabilities":["asr"],"selfHosted":false,"where":"","located":true,"off":"no key","roles":[],"used":false}],"usage24h":{"calls":12,"errors":0,"audioSeconds":90,"chars":300,"costUsd":0.02}}"#

    @Test func uptimeLine() {
        let u = SpaceUptime.decode(Data(#"{"uptime":{"currentMs":7500000,"totalMs":90000000,"firstStartedAt":"2026-12-01T00:00:00Z"}}"#.utf8))
        #expect(u?.currentMs == 7_500_000)
        #expect(u?.line(since: { _ in "Dec 1" }).hasSuffix("in all since Dec 1") == true)
        #expect(SpaceUptime.decode(Data("{}".utf8)) == nil)
    }

    @Test func meshRowsAndBadges() throws {
        let m = try #require(MeshStatus.decode(Data(Self.mesh.utf8)))
        #expect(m.rows.map(\.node.name) == ["mac", "david", "seoul", "phone", "idle"])
        #expect(m.rows[0].node.address == "100.64.0.1")
        #expect(m.rows[0].node.badge(isSelf: true) == (.ok, "up"))
        #expect(m.nodes[0].badge(isSelf: false) == (.ok, "direct"))
        #expect(m.nodes[1].badge(isSelf: false) == (.paused, "relayed"))
        #expect(m.nodes[2].badge(isSelf: false) == (.archived, "offline"))
        #expect(m.nodes[3].badge(isSelf: false) == (.archived, "idle"))
        #expect(m.nodes[1].detail == "100.64.0.3 · relay: tok")
        #expect(MeshStatus.decode(Data(#"{"available":false,"reason":"no client","nodes":[]}"#.utf8)) == nil)
    }

    @Test func runtimeAndSpeechStates() throws {
        let r = try JSONDecoder().decode(RuntimeStatus.self, from: Data(Self.runtimes.utf8))
        #expect(r.machines.map(\.state.tone) == [.ok, .paused, .archived, .down])
        #expect(r.machines[1].state.text == "quota used up")
        #expect(r.machines[2].state.text == "not installed")
        #expect(r.fallbackLine == "Fallback: codex/basic → claude/basic")
        let s = try JSONDecoder().decode(SpeechStatus.self, from: Data(Self.speech.utf8))
        #expect(s.providers.map(\.state.tone) == [.ok, .archived])
        #expect(s.providers[1].state.text == "off")
        #expect(s.defaultsLine == "Default: asr → vs; tts → vs")
        #expect(s.fallbackLine == "Fallback: asr → zp")
        #expect(s.usageLine?.hasPrefix("Last 24 h: 12 calls · 1.5 min of audio · 300 characters") == true)
        #expect(s.providers[0].detail == "self-hosted · can: asr, tts · used for: asr, tts")
    }

    @Test func serviceControlsFollowThePanel() throws {
        func svc(_ json: String) throws -> SpaceService { try JSONDecoder().decode(SpaceService.self, from: Data(json.utf8)) }
        #expect(ServiceAction.offered(try svc(#"{"app":"a","title":"A","health":"ok","status":"active","supervisor":"space"}"#)) == [.stop, .restart])
        #expect(ServiceAction.offered(try svc(#"{"app":"a","title":"A","health":"down","status":"active","supervisor":"space"}"#)) == [.start, .restart])
        #expect(ServiceAction.offered(try svc(#"{"app":"a","title":"A","health":"unknown","status":"active","supervisor":"space"}"#)) == [.start, .stop, .restart])
        #expect(ServiceAction.offered(try svc(#"{"app":"a","title":"A","health":"ok","status":"active","supervisor":"operator"}"#)).isEmpty)
        #expect(ServiceAction.offered(try svc(#"{"app":"a","peer":"p","title":"A","health":"ok","status":"active","supervisor":"space"}"#)).isEmpty)
        #expect(try svc(#"{"app":"a","title":"A","supervision":{"action":"conflict"}}"#).unitProblem)
    }

    @Test func peerReach() throws {
        let m = MeshStatus.decode(Data(Self.mesh.utf8))
        let links = try Hub.rows(SpaceLink.self, "connections", from: Data(#"{"connections":[{"id":"c1","direction":"outgoing","url":"http://100.64.0.2:8443","peer":{"name":"david"}},{"id":"c2","direction":"outgoing","url":"https://seoul.example","peer":{"name":"seoul"},"via":"fallback","fallback":"https://hub.example/x"},{"id":"c3","direction":"outgoing","url":"https://eric.example","alias":"eric","mesh":{"node":"eric","path":"relay"}},{"id":"c4","direction":"outgoing","url":"https://w.example","alias":"w"}]}"#.utf8))
        #expect(PeerReach.text(peer: "david", legacy: false, links: links, mesh: m) == "over the mesh, direct")
        #expect(PeerReach.text(peer: "seoul", legacy: false, links: links, mesh: m) == "on the fallback, hub.example")
        #expect(PeerReach.text(peer: "eric", legacy: false, links: links, mesh: m) == "over the mesh, relayed")
        #expect(PeerReach.text(peer: "w", legacy: false, links: links, mesh: m) == "w.example")
        #expect(PeerReach.text(peer: "old", legacy: true, links: links, mesh: m) == "legacy")
        #expect(PeerReach.text(peer: "none", legacy: false, links: links, mesh: m) == nil)
        let settings = SpaceSettings.decode(services: Data(#"{"services":[],"peers":[{"name":"old","via":"http"},{"name":"new","via":"connection"}]}"#.utf8), backups: nil)
        #expect(settings.legacyPeers == ["old"])
    }

    @Test func storeLoadsEachGroupAndControlsAService() async throws {
        let s = ScriptedSpace()
        s.gets["/api/mesh"] = Self.mesh
        s.gets["/api/model/status"] = Self.runtimes
        s.gets["/api/speech"] = Self.speech
        // No uptime route: an older Space; the group stays away.
        let store = StatusStore(api: s.api, fetch: s.fetch, send: s.send)
        await store.refresh()
        #expect(store.uptime == nil)
        #expect(store.mesh?.nodes.count == 4)
        #expect(store.runtimes?.machines.count == 4)
        #expect(store.speech?.providers.count == 2)
        let settings = SpaceSettings.decode(services: Data(#"{"services":[{"app":"a","title":"A","health":"down","status":"active"},{"app":"b","title":"B","health":"ok","status":"paused"}]}"#.utf8),
                                            backups: Data(#"{"backups":[{"app":"a","stale":true},{"app":"b","stale":true,"retired":true}]}"#.utf8))
        // 1 service down + 1 peer + 2 runtimes + 0 speech problems + 1 stale backup.
        #expect(store.problems(settings, peersDown: 1) == 5)

        let svc = settings.services[0]
        var reread = 0
        s.answers["/api/apps/a/service"] = [(200, #"{"ok":true}"#), (409, #"{"error":"not supervised"}"#)]
        await store.control(svc, .start) { reread += 1 }
        #expect(s.sent.last?.body["action"] as? String == "start")
        #expect(store.controlError == nil && reread == 1)
        await store.control(svc, .restart) { reread += 1 }
        #expect(store.controlError == "a: not supervised (HTTP 409)")
        #expect(reread == 2 && store.controlling == nil)
    }
}
