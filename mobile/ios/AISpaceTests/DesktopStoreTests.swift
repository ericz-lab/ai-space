import Foundation
import Testing
#if canImport(AISpace)
@testable import AISpace
#endif

/// A socket the test speaks for: what the host sends is queued, what the viewer sends is kept.
@MainActor
final class ScriptedDesktopSocket: DesktopSocket {
    var sent: [String] = []
    var closed = false
    var reason: String?
    private var queue: [Result<DesktopSocketMessage, Error>] = []
    private var waiting: CheckedContinuation<DesktopSocketMessage, Error>?

    func resume() {}
    func send(_ text: String) { sent.append(text) }
    var holdSends = false
    var pendingSent: [() -> Void] = []
    func send(_ text: String, sent done: @escaping @MainActor () -> Void) {
        sent.append(text)
        if holdSends { pendingSent.append(done) } else { done() }
    }
    var canSend: Bool { !closed }
    func close() {
        closed = true
        fail(URLError(.cancelled))
    }
    var closeReason: String? { reason }

    func receive() async throws -> DesktopSocketMessage {
        if !queue.isEmpty { return try queue.removeFirst().get() }
        return try await withCheckedThrowingContinuation { waiting = $0 }
    }

    func host(_ m: DesktopSocketMessage) { deliver(.success(m)) }
    func host(_ text: String) { host(.text(text)) }
    /// The socket drops without a word from the host.
    func fail(_ e: Error = URLError(.networkConnectionLost)) { deliver(.failure(e)) }

    private func deliver(_ r: Result<DesktopSocketMessage, Error>) {
        if let w = waiting {
            waiting = nil
            w.resume(with: r)
        } else {
            queue.append(r)
        }
    }

    /// The viewer's messages of one type, as objects.
    func messages(_ type: String) -> [[String: Any]] {
        sent.compactMap { (try? JSONSerialization.jsonObject(with: Data($0.utf8))) as? [String: Any] }.filter { $0["type"] as? String == type }
    }
}

/// A decoder that draws everything at once, or fails when told to.
@MainActor
final class ScriptedSink: DesktopFrameSink {
    var units: [(H264AccessUnit, Bool)] = []
    var pictures = 0
    var resets = 0
    var clears = 0
    var failNext = false
    var skipNext = false
    var hold = false
    var held: [() -> Void] = []

    func video(_ unit: H264AccessUnit, newFormat: Bool, done: @escaping @MainActor (DesktopDecodeResult) -> Void) {
        units.append((unit, newFormat))
        let result: DesktopDecodeResult = failNext ? .failed : skipNext ? .skipped : .drawn(width: 1280, height: 800)
        failNext = false
        skipNext = false
        if hold { held.append { done(result) } } else { done(result) }
    }

    func picture(_ jpeg: Data, done: @escaping @MainActor (DesktopDecodeResult) -> Void) {
        pictures += 1
        done(.drawn(width: 640, height: 400))
    }

    func resetDecoder() { resets += 1 }
    func clear() { clears += 1 }
}

@MainActor
struct DesktopStoreTests {
    let api = SpaceAPI(base: URL(string: "https://space.example")!, cookies: { [] })

    static let own = #"{"ok":true,"enabled":true,"modes":["video","pictures"],"missing":[],"viewOnly":false,"passphrase":false,"platform":"linux","machines":[{"name":"seoul","enabled":true,"health":"ok"},{"name":"mac","peer":"mac","enabled":true,"health":"ok"},{"name":"gone","peer":"gone","enabled":true,"health":"ok"}],"recent":[{"id":"a","startedAt":100,"endedAt":200,"reason":"closed","path":"local","mode":"video"}]}"#
    static let mac = #"{"ok":true,"enabled":true,"modes":["video","pictures"],"missing":[],"viewOnly":false,"passphrase":true,"platform":"darwin","sources":["displays","windows"],"machines":[],"recent":[{"id":"m","startedAt":300,"path":"channel","mode":"video"}]}"#
    static let ready = #"{"type":"ready","id":"s1","mode":"video","modes":["video","pictures"],"width":1280,"height":800,"encoder":"x264enc","input":true,"idleMs":1800000,"quality":"auto","path":"local","unlocked":false}"#

    static let keyframe = Data([0, 0, 1, 0x67, 0x42, 0xC0, 0x1F, 0, 0, 1, 0x68, 0xCE, 0x3C, 0x80, 0, 0, 1, 0x65, 0x88])
    static let delta = Data([0, 0, 1, 0x41, 0x9A])

    final class Log {
        var posts: [(path: String, body: [String: Any], headers: [String: String])] = []
        var deletes: [String] = []
        var sockets: [ScriptedDesktopSocket] = []
        var urls: [URL] = []
        var answers: [(Int, String)] = []
    }

    func store(_ log: Log, sink: ScriptedSink, defaults: UserDefaults? = nil) -> DesktopStore {
        DesktopStore(
            api: api, space: "test", sink: sink, defaults: defaults ?? UserDefaults(suiteName: "desktop-store-\(UUID().uuidString)")!,
            fetch: { path in
                switch path {
                case "/api/desktop": return try JSONDecoder().decode(DeskStatus.self, from: Data(Self.own.utf8))
                case "/api/peers/mac/desktop": return try JSONDecoder().decode(DeskStatus.self, from: Data(Self.mac.utf8))
                default: throw SpaceAPIError.http(502, "peer gone unreachable")
                }
            },
            ticket: { path, body, headers in
                log.posts.append((path, body, headers))
                let a = log.answers.isEmpty ? (200, #"{"ok":true,"id":"s\#(log.posts.count)","ticket":"t\#(log.posts.count)"}"#) : log.answers.removeFirst()
                return (a.0, Data(a.1.utf8))
            },
            openSocket: { url in
                log.urls.append(url)
                let s = ScriptedDesktopSocket()
                log.sockets.append(s)
                return s
            },
            end: { log.deletes.append($0) },
            sleep: { _ in await Task.yield() })
    }

    /// Lets the tasks the store started run.
    func settle() async {
        for _ in 0..<20 { await Task.yield() }
    }

    @Test func theHomeReadsEveryMachine() async {
        let s = store(Log(), sink: ScriptedSink())
        await s.refresh()
        #expect(s.machines.map(\.state) == [.ready, .ready, .ready])
        // The peer that answered says its system and its recent rows; the one that did not says less.
        #expect(s.machines[1].status?.platform == "darwin" && s.machines[2].status == nil)
        #expect(s.recent.map(\.machine) == ["mac", "seoul"])
    }

    @Test func aSessionOpensPlaysAndAcknowledges() async throws {
        let log = Log(), sink = ScriptedSink()
        let s = store(log, sink: sink)
        await s.refresh()
        await s.connect("seoul")
        #expect(log.posts.first?.path == "/api/desktop/sessions")
        #expect(log.posts.first?.body["quality"] as? String == "auto")
        #expect(log.urls.first?.absoluteString == "wss://space.example/api/desktop/ws?ticket=t1")
        let sock = try #require(log.sockets.first)
        sock.host(Self.ready)
        await settle()
        #expect(s.info?.state == .open && s.info?.input == true && s.info?.encoder == "x264enc")
        // A delta before the first keyframe is acknowledged and dropped.
        sock.host(.data(DesktopFrame(kind: 1, key: false, num: 1, time: 0, payload: Self.delta).encoded()))
        sock.host(.data(DesktopFrame(kind: 1, key: true, num: 2, time: 0, payload: Self.keyframe).encoded()))
        sock.host(.data(DesktopFrame(kind: 1, key: false, num: 3, time: 0, payload: Self.delta).encoded()))
        await settle()
        #expect(sink.units.count == 2 && sink.units[0].1 && !sink.units[1].1)
        #expect(sock.messages("ack").map { $0["num"] as? Int } == [1, 2, 3])
        #expect(s.info?.drawn == true && s.info?.frameWidth == 1280 && s.info?.codec == "avc1.42C01F")
        // A decode error drops to the next keyframe and asks for one.
        sink.failNext = true
        sock.host(.data(DesktopFrame(kind: 1, key: false, num: 4, time: 0, payload: Self.delta).encoded()))
        sock.host(.data(DesktopFrame(kind: 1, key: false, num: 5, time: 0, payload: Self.delta).encoded()))
        await settle()
        #expect(sock.messages("keyframe").count == 1 && sink.resets == 1)
        #expect(sink.units.count == 3)
        #expect(sock.messages("ack").last?["num"] as? Int == 5)
        // Pictures draw and are acknowledged too.
        sock.host(.data(DesktopFrame(kind: 2, key: true, num: 6, time: 0, payload: Data([0xFF, 0xD8])).encoded()))
        await settle()
        #expect(sink.pictures == 1 && s.info?.frameWidth == 640)
        // Input goes out; view only stops it.
        s.typed("a")
        #expect(sock.messages("key").count == 2)
        // An input method's result goes once, as text, with no keys of its own.
        s.commit("你好")
        #expect(sock.messages("text").map { $0["text"] as? String } == ["你好"])
        #expect(sock.messages("key").count == 2)
        s.editPrefs("seoul") { $0.viewOnly = true }
        s.typed("b")
        #expect(sock.messages("key").count == 2)
        // Leaving says bye, closes the socket and ends the session by its route.
        s.leave()
        await settle()
        #expect(sock.messages("bye").count == 1 && sock.closed)
        #expect(log.deletes == ["/api/desktop/sessions/s1"])
        #expect(s.current == nil && s.session == nil)
    }

    @Test func aDecoderThatFallsBehindAsksForAKeyframe() async throws {
        let log = Log(), sink = ScriptedSink()
        sink.hold = true
        let s = store(log, sink: sink)
        await s.refresh()
        await s.connect("seoul")
        let sock = try #require(log.sockets.first)
        sock.host(Self.ready)
        sock.host(.data(DesktopFrame(kind: 1, key: true, num: 1, time: 0, payload: Self.keyframe).encoded()))
        for n in 2...7 { sock.host(.data(DesktopFrame(kind: 1, key: false, num: UInt32(n), time: 0, payload: Self.delta).encoded())) }
        await settle()
        #expect(sock.messages("keyframe").count == 1)
        #expect(sink.units.count == 5)
        _ = s
    }

    @Test func aPassphraseIsAskedForAndKeptInMemory() async throws {
        let log = Log(), sink = ScriptedSink()
        let s = store(log, sink: sink)
        await s.refresh()
        // The Mac wants one: nothing is asked of the Space before it is typed.
        await s.connect("mac")
        #expect(s.asking?.machine == "mac" && log.posts.isEmpty)
        log.answers = [(401, #"{"ok":false,"error":"passphrase wrong"}"#)]
        s.passphraseDraft = "nope"
        s.submitPassphrase()
        await settle()
        #expect(log.posts.first?.headers["x-desktop-passphrase"] == "nope")
        #expect(log.posts.first?.path == "/api/peers/mac/desktop/sessions")
        #expect(s.asking == DesktopStore.Ask(machine: "mac", message: "passphrase wrong"))
        s.passphraseDraft = "right"
        s.submitPassphrase()
        await settle()
        #expect(log.posts.count == 2 && log.sockets.count == 1)
        #expect(log.urls.first?.absoluteString == "wss://space.example/api/peers/mac/desktop/ws?ticket=t2")
    }

    @Test func aDroppedSessionIsOpenedAgainAndAnAnswerIsNot() async throws {
        let log = Log(), sink = ScriptedSink()
        let s = store(log, sink: sink)
        await s.refresh()
        await s.connect("seoul")
        let first = try #require(log.sockets.first)
        first.host(Self.ready)
        first.host(.data(DesktopFrame(kind: 1, key: true, num: 1, time: 0, payload: Self.keyframe).encoded()))
        await settle()
        first.fail()
        await settle()
        // Reopened with the picture kept.
        #expect(log.posts.count == 2 && log.sockets.count == 2)
        #expect(sink.clears == 1)
        let second = log.sockets[1]
        second.host(Self.ready)
        second.host(#"{"type":"closed","reason":"screen locked"}"#)
        second.fail()
        await settle()
        #expect(log.posts.count == 2)
        #expect(s.info?.state == .closed && s.info?.note == "screen locked")
        #expect(DesktopReasons.why(s.info?.note).why == .locked)
    }

    @Test func aSilentHostIsNoLongerCalledLive() async throws {
        let sock = ScriptedDesktopSocket(), sink = ScriptedSink()
        var now: TimeInterval = 100
        let s = DesktopSession(id: "s1", socket: sock, sink: sink, viewOnly: false, clock: { now })
        s.start()
        sock.host(Self.ready)
        sock.host(.data(DesktopFrame(kind: 1, key: true, num: 1, time: 0, payload: Self.keyframe).encoded()))
        await settle()
        func pass(_ seconds: Int) {
            for _ in 0..<seconds {
                now += 1
                s.look()
            }
        }
        pass(2)
        #expect(!s.info.stale && sock.messages("ping").count == 1 && s.usable)
        // The host's answer, or anything else of it, is a sign of life.
        sock.host(#"{"type":"pong"}"#)
        await settle()
        pass(3)
        #expect(!s.info.stale)
        pass(1)
        // Nothing for four seconds: the picture is old, and keys would go nowhere.
        #expect(s.info.stale && !s.usable && s.info.state == .open)
        sock.host(#"{"type":"stats","fps":20,"kbps":900,"delay":40}"#)
        await settle()
        #expect(!s.info.stale && s.usable)
        pass(9)
        #expect(s.info.state == .closed && s.info.note == "dropped" && sock.closed)
    }

    @Test func anAnswerToAPingIsNotYetASession() async throws {
        let sock = ScriptedDesktopSocket()
        let s = DesktopSession(id: "s1", socket: sock, sink: ScriptedSink(), viewOnly: false, clock: { 0 })
        s.start()
        sock.host(#"{"type":"pong"}"#)
        await settle()
        #expect(s.info.state == .connecting)
        s.close()
    }

    /// A store whose waits end when the test says so.
    private final class Waits {
        var asked: [Double] = []
        private var held: [CheckedContinuation<Void, Never>] = []
        func wait(_ s: Double) async {
            // The slow-connect hint and the passing chips are none of this.
            guard s != 3, s != 4 || asked.last == 2 else { return }
            asked.append(s)
            await withCheckedContinuation { held.append($0) }
        }
        func go() {
            let h = held
            held = []
            h.forEach { $0.resume() }
        }
    }

    @Test func aDroppedSessionIsTriedOnAndItsPlaceGivenBack() async throws {
        let log = Log(), waits = Waits()
        let s = DesktopStore(
            api: api, space: "test", sink: ScriptedSink(), defaults: UserDefaults(suiteName: "desktop-store-\(UUID().uuidString)")!,
            fetch: { _ in try JSONDecoder().decode(DeskStatus.self, from: Data(Self.own.utf8)) },
            ticket: { path, body, headers in
                log.posts.append((path, body, headers))
                let a = log.answers.isEmpty ? (200, #"{"ok":true,"id":"s\#(log.posts.count)","ticket":"t"}"#) : log.answers.removeFirst()
                if a.0 == 0 { throw URLError(.notConnectedToInternet) }
                return (a.0, Data(a.1.utf8))
            },
            openSocket: { url in
                let k = ScriptedDesktopSocket()
                log.sockets.append(k)
                return k
            },
            end: { log.deletes.append($0) },
            sleep: { await waits.wait($0) })
        await s.refresh()
        await s.connect("seoul")
        let first = try #require(log.sockets.first)
        first.host(Self.ready)
        first.host(.data(DesktopFrame(kind: 1, key: true, num: 1, time: 0, payload: Self.keyframe).encoded()))
        await settle()
        log.answers = [(0, ""), (502, ""), (429, #"{"ok":false,"error":"2 desktop sessions already open; close one first"}"#), (0, ""), (0, ""), (0, "")]
        first.fail()
        for _ in 0..<7 {
            await settle()
            #expect(s.reconnecting && s.info?.state == .connecting)
            waits.go()
        }
        await settle()
        // It goes on past the relock grace; the full house gave the dropped session's place back.
        #expect(waits.asked.prefix(7) == [1, 2, 4, 8, 15, 15, 15])
        #expect(log.deletes == ["/api/desktop/sessions/s1"])
        let second = try #require(log.sockets.last)
        #expect(log.sockets.count == 2)
        second.host(Self.ready)
        second.host(.data(DesktopFrame(kind: 1, key: true, num: 1, time: 0, payload: Self.keyframe).encoded()))
        await settle()
        #expect(!s.reconnecting && s.info?.state == .open)
        // Dropped again, and the network came back: no waiting, and the old one is ended after the new ticket.
        second.fail()
        await settle()
        let posts = log.posts.count
        s.wake()
        await settle()
        #expect(log.posts.count == posts + 1 && log.deletes.count == 2 && log.deletes.last == "/api/desktop/sessions/s8")
        // A refusal is an answer: it is said, not asked again.
        log.answers = [(404, #"{"ok":false,"error":"desktop is not enabled"}"#)]
        log.sockets.last?.fail()
        await settle()
        waits.go()
        await settle()
        #expect(!s.reconnecting && s.info?.state == .closed && s.info?.note == "desktop is not enabled")
        s.leave()
        waits.go()
        await settle()
    }

    @Test func theMachineLeftForTheBackgroundIsOffered() async throws {
        let log = Log()
        let s = store(log, sink: ScriptedSink())
        await s.refresh()
        await s.connect("seoul")
        s.leave(away: true)
        await settle()
        #expect(s.last == "seoul" && s.current == nil)
        await s.connect("seoul")
        #expect(s.last == nil)
        s.leave()
        await settle()
        #expect(s.last == nil)
    }

    @Test func aQualityChangeAsksForTheNewSessionFirst() async throws {
        let log = Log(), sink = ScriptedSink()
        let s = store(log, sink: sink)
        await s.refresh()
        await s.connect("seoul")
        let first = try #require(log.sockets.first)
        first.host(Self.ready)
        await settle()
        s.setQuality(.smooth)
        await settle()
        #expect(log.posts.count == 2 && log.posts[1].body["quality"] as? String == "smooth")
        // The old one was let go after the new ticket, with a bye; nothing was cleared.
        #expect(first.closed && first.messages("bye").count == 1 && sink.clears == 1)
        #expect(s.prefs("seoul").quality == .smooth)
    }

    @Test func aRefusalIsSaidInTheHostsWords() async {
        let log = Log(), sink = ScriptedSink()
        log.answers = [(429, #"{"ok":false,"error":"2 desktop sessions already open; close one first"}"#)]
        let s = store(log, sink: sink)
        await s.refresh()
        await s.connect("seoul")
        #expect(s.info?.state == .closed && s.info?.note == "2 desktop sessions already open; close one first")
        #expect(log.sockets.isEmpty)
    }

    @Test func sourcesAndTheRememberedDisplay() async throws {
        let log = Log(), sink = ScriptedSink()
        let s = store(log, sink: sink)
        await s.refresh()
        s.editPrefs("mac") { $0.display = 4 }
        s.passphraseDraft = "p"
        await s.connect("mac")
        s.submitPassphrase()
        await settle()
        #expect(log.posts.first?.body["display"] as? Int == 4)
        let sock = try #require(log.sockets.first)
        sock.host(Self.ready)
        await settle()
        // The host offers sources: the list is asked for once it is ready.
        #expect(sock.messages("sources").count == 1)
        s.pickSource(.display(2))
        #expect(sock.messages("source").first?["display"] as? Int == 2)
        #expect(s.prefs("mac").display == 2)
        s.pickSource(.window(9))
        #expect(s.prefs("mac").display == 2)
        sock.host(#"{"type":"source","display":1,"width":1920,"height":1080,"sourceWidth":1920,"sourceHeight":1080,"reason":"window closed"}"#)
        await settle()
        #expect(s.info?.source == .display(1) && s.info?.notice?.reason == "window closed")
    }

    @Test func aFrameWithNoPictureYetIsAcknowledgedWithoutAReset() async throws {
        let log = Log(), sink = ScriptedSink()
        let s = store(log, sink: sink)
        await s.refresh()
        await s.connect("seoul")
        let sock = try #require(log.sockets.first)
        sock.host(Self.ready)
        sock.host(.data(DesktopFrame(kind: 1, key: true, num: 1, time: 0, payload: Self.keyframe).encoded()))
        await settle()
        sink.skipNext = true
        sock.host(.data(DesktopFrame(kind: 1, key: false, num: 2, time: 0, payload: Self.delta).encoded()))
        sock.host(.data(DesktopFrame(kind: 1, key: false, num: 3, time: 0, payload: Self.delta).encoded()))
        await settle()
        // Both deltas were decoded and acknowledged; no keyframe was asked for.
        #expect(sink.units.count == 3 && sink.resets == 0 && sock.messages("keyframe").isEmpty)
        #expect(sock.messages("ack").map { $0["num"] as? Int } == [1, 2, 3])
    }

    @Test func leavingLetsGoOfHeldKeysThenSaysByeBeforeClosing() async throws {
        let log = Log(), sink = ScriptedSink()
        let s = store(log, sink: sink)
        await s.refresh()
        await s.connect("seoul")
        let sock = try #require(log.sockets.first)
        sock.host(Self.ready)
        await settle()
        s.send(.key(code: "ShiftLeft", key: "", down: true))
        s.send(.key(code: "KeyA", key: "a", down: true))
        s.send(.key(code: "KeyA", key: "a", down: false))
        sock.holdSends = true
        s.leave()
        let ups = sock.messages("key").filter { $0["down"] as? Bool == false }.map { $0["code"] as? String }
        #expect(ups == ["KeyA", "ShiftLeft"])
        #expect(sock.sent.last.map { $0.contains("bye") } == true)
        // The socket waits for the bye to go out.
        #expect(!sock.closed)
        sock.pendingSent.forEach { $0() }
        #expect(sock.closed)
    }

    @Test func byeGoesBeforeTheHostsFirstMessage() async throws {
        let log = Log(), sink = ScriptedSink()
        let s = store(log, sink: sink)
        await s.refresh()
        await s.connect("seoul")
        let sock = try #require(log.sockets.first)
        s.leave()
        await settle()
        #expect(sock.messages("bye").count == 1 && sock.closed)
    }
}
