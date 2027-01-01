import Foundation
import Testing
#if canImport(AISpace)
@testable import AISpace
#endif

@MainActor
private final class ScriptedTerminalSocket: TerminalSocket {
    var texts: [String] = []
    var keys: [String] = []
    var closed = false
    /// A slow line: how many of the frames sent have not gone out yet.
    var holds = false
    var waitingToGoOut: [@MainActor () -> Void] = []
    var farewell: (normal: Bool, reason: String)?
    private var queue: [Result<URLSessionWebSocketTask.Message, Error>] = []
    private var waiting: CheckedContinuation<URLSessionWebSocketTask.Message, Error>?

    func resume() {}
    func send(_ message: URLSessionWebSocketTask.Message, sent: @escaping @MainActor () -> Void) {
        switch message {
        case .string(let s): texts.append(s)
        case .data(let d): keys.append(String(decoding: d, as: UTF8.self))
        @unknown default: break
        }
        if holds { waitingToGoOut.append(sent) } else { sent() }
    }
    func receive() async throws -> URLSessionWebSocketTask.Message {
        if !queue.isEmpty { return try queue.removeFirst().get() }
        return try await withCheckedThrowingContinuation { waiting = $0 }
    }
    func close() {
        guard !closed else { return }
        closed = true
        deliver(.failure(URLError(.cancelled)))
    }

    func says(_ text: String) { deliver(.success(.string(text))) }
    func shell(_ text: String) { deliver(.success(.data(Data(text.utf8)))) }
    func breaks() { deliver(.failure(URLError(.networkConnectionLost))) }

    private func deliver(_ r: Result<URLSessionWebSocketTask.Message, Error>) {
        if let w = waiting {
            waiting = nil
            w.resume(with: r)
        } else {
            queue.append(r)
        }
    }
}

/// A Space, a clock and a network a test moves by hand.
@MainActor
private final class TerminalWorld {
    static let opened = #"{"ok":true,"id":"s1","ticket":"t1","resume":"key","keepMs":1800000}"#

    var answers: [(Int, String)] = []
    var offline = false
    var asked: [(method: String, path: String, body: [String: Any], headers: [String: String])] = []
    var sockets: [ScriptedTerminalSocket] = []
    var now: TimeInterval = 1000
    var screen = ""
    var kept: TerminalKept?
    private var sleepers: [(until: TimeInterval, go: CheckedContinuation<Void, Never>)] = []

    func session(kept: TerminalKept? = nil) -> TerminalSession {
        let transport = TerminalTransport(
            request: { [unowned self] method, path, body, headers in
                asked.append((method, path, body, headers))
                if offline { throw URLError(.notConnectedToInternet) }
                let a = answers.isEmpty ? (200, #"{"ok":true,"id":"s1","ticket":"t"}"#) : answers.removeFirst()
                return (a.0, Data(a.1.utf8))
            },
            socket: { [unowned self] _ in
                let s = ScriptedTerminalSocket()
                sockets.append(s)
                return s
            },
            now: { [unowned self] in now },
            sleep: { [unowned self] wait in await withCheckedContinuation { self.sleepers.append((self.now + wait, $0)) } })
        let s = TerminalSession(space: URL(string: "https://space.example")!, machine: TerminalMachine(name: "seoul"), transport: transport, kept: kept)
        s.onOutput = { [unowned self] in screen += String(decoding: $0, as: UTF8.self) }
        s.onKept = { [unowned self] in self.kept = $0 }
        return s
    }

    func settle() async {
        for _ in 0..<30 { await Task.yield() }
    }

    /// Time passes, a tenth of a second at a time.
    func pass(_ seconds: TimeInterval) async {
        let end = now + seconds
        await settle()
        while now < end - 0.001 {
            now += 0.1
            let due = sleepers.filter { $0.until <= now + 0.001 }
            sleepers.removeAll { $0.until <= now + 0.001 }
            due.forEach { $0.go.resume() }
            if !due.isEmpty { await settle() }
        }
    }

    /// The app slept: the clock went on, nothing ran.
    func nap(_ seconds: TimeInterval) { now += seconds }

    func finish(_ s: TerminalSession) async {
        s.close()
        for _ in 0..<3 { await pass(20) }
        sleepers.forEach { $0.go.resume() }
        sleepers = []
        await settle()
    }
}

@MainActor
struct TerminalSessionTests {
    private func running(_ w: TerminalWorld) async throws -> (TerminalSession, ScriptedTerminalSocket) {
        w.answers = [(200, TerminalWorld.opened)]
        let s = w.session()
        s.start(cols: 80, rows: 24)
        await w.settle()
        let socket = try #require(w.sockets.first)
        socket.says(#"{"type":"ready","id":"s1","keepMs":1800000}"#)
        await w.settle()
        #expect(s.state == .open)
        return (s, socket)
    }

    @Test func aBrokenConnectionGoesBackForTheSameShell() async throws {
        let w = TerminalWorld()
        let (s, first) = try await running(w)
        #expect(w.asked[0].body["keep"] as? Bool == true)
        #expect(w.kept == TerminalKept(id: "s1", key: "key"))
        first.shell("12345")
        await w.pass(0.5)
        // What was drawn is said, so the Space does not get ahead of a slow link.
        #expect(first.texts.contains(#"{"type":"ack","offset":5}"#))
        first.breaks()
        await w.settle()
        #expect(s.state == .lost && w.screen == "12345")
        // Typed into nothing: not sent now, and not later.
        s.send(ArraySlice(Array("rm".utf8)))
        await w.pass(0.5)
        #expect(w.asked[1].path == "/api/terminal/sessions/s1/resume")
        #expect(w.asked[1].body["key"] as? String == "key" && w.asked[1].body["offset"] as? Int == 5)
        let second = w.sockets[1]
        second.says(#"{"type":"ready","id":"s1","resumed":true}"#)
        second.says(#"{"type":"sync","offset":5}"#)
        second.shell("678")
        await w.settle()
        #expect(s.state == .open && w.screen == "12345678" && second.keys.isEmpty)
        // Counted on from where it was.
        second.breaks()
        await w.pass(0.5)
        #expect(w.asked[2].body["offset"] as? Int == 8)
        // More was missed than the Space keeps: the screen starts anew, which is not output.
        w.sockets[2].says(#"{"type":"ready","resumed":true}"#)
        w.sockets[2].says(#"{"type":"sync","offset":900,"screen":"<reset>"}"#)
        w.sockets[2].shell("z")
        await w.pass(0.5)
        #expect(w.screen.hasSuffix("<reset>z") && w.sockets[2].texts.contains(#"{"type":"ack","offset":901}"#))
        await w.finish(s)
    }

    @Test func aDeadConnectionIsNoticedWithinTenSeconds() async throws {
        let w = TerminalWorld()
        let (s, first) = try await running(w)
        // A shell at its prompt says nothing; the Space answers the question whether it is there.
        await w.pass(6)
        #expect(first.texts.filter { $0.contains("ping") }.count == 1)
        first.says(#"{"type":"pong"}"#)
        await w.settle()
        await w.pass(5)
        #expect(s.state == .open)
        // Now nobody answers, and no error comes either.
        first.says(#"{"type":"pong"}"#)
        await w.settle()
        await w.pass(11)
        #expect(s.state == .lost && first.closed)
        await w.finish(s)
    }

    @Test func itTriesOnUntilTheSpaceAnswersAndAtOnceWhenWoken() async throws {
        let w = TerminalWorld()
        let (s, first) = try await running(w)
        w.offline = true
        first.breaks()
        await w.pass(60)
        let tries = w.asked.count - 1
        #expect(tries >= 6 && tries <= 9 && s.state == .lost)
        w.offline = false
        // The hub is there before its peer is.
        w.answers = [(502, #"{"ok":false,"error":"peer unreachable"}"#)]
        s.wake()
        await w.settle()
        #expect(w.asked.count == tries + 2 && s.state == .lost)
        await w.pass(0.5)
        #expect(w.sockets.count == 2)
        // A socket that never opens is given up too.
        await w.pass(14)
        try #require(w.sockets[1].closed && w.sockets.count == 3)
        w.sockets[2].says(#"{"type":"ready","resumed":true}"#)
        await w.settle()
        #expect(s.state == .open)
        await w.finish(s)
    }

    @Test func afterTheBackgroundItAsksBeforeItBelieves() async throws {
        let w = TerminalWorld()
        let (s, first) = try await running(w)
        w.nap(300)
        s.wake()
        await w.settle()
        // Five minutes of silence nobody listened to are no proof; an answer in time keeps the connection.
        #expect(s.state == .open && first.texts.last == TerminalRoute.ping)
        first.says(#"{"type":"pong"}"#)
        await w.settle()
        await w.pass(3)
        #expect(s.state == .open)
        w.nap(300)
        s.wake()
        await w.pass(5)
        #expect(w.asked.count == 2 && w.sockets.count == 2)
        await w.finish(s)
    }

    @Test func aShellThatEndedMeanwhileIsOver() async throws {
        let w = TerminalWorld()
        let (s, first) = try await running(w)
        w.answers = [(404, #"{"ok":false,"error":"no such session"}"#)]
        first.breaks()
        await w.pass(1)
        #expect(s.state == .closed && w.kept == nil && w.asked.count == 2)
        // One that says how it ended does not go back either.
        let v = TerminalWorld()
        let (t, one) = try await running(v)
        one.shell("done")
        one.says(#"{"type":"exit","code":0}"#)
        await v.pass(30)
        #expect(t.state == .closed && v.asked.count == 1 && v.kept == nil)
        // Taken up somewhere else: two must not pull it from each other.
        let u = TerminalWorld()
        let (r, two) = try await running(u)
        two.says(#"{"type":"closed","reason":"replaced"}"#)
        await u.pass(30)
        #expect(r.state == .closed && u.asked.count == 1)
    }

    @Test func aLongPasteGoesOutInPartsAndOneTooLongNotAtAll() async throws {
        let w = TerminalWorld()
        let (s, socket) = try await running(w)
        let before = socket.keys.count
        let paste = String(repeating: "粘贴 paste\n", count: 80_000)
        s.send(ArraySlice(paste.utf8))
        let parts = Array(socket.keys[before...])
        #expect(parts.count > 10 && parts.allSatisfy { $0.utf8.count <= TerminalInput.frameBytes })
        #expect(parts.joined() == paste && !s.pasteTooLong)
        s.send(ArraySlice(repeating: 97, count: TerminalInput.maxBytes + 1))
        #expect(s.pasteTooLong && socket.keys.count == before + parts.count)
        await w.finish(s)
    }

    @Test func aPasteThatStillGoesOutIsNotADeadConnection() async throws {
        let w = TerminalWorld()
        let (s, socket) = try await running(w)
        socket.holds = true
        s.send(ArraySlice(repeating: 97, count: 10 * TerminalInput.frameBytes))
        #expect(socket.waitingToGoOut.count == 10)
        for _ in 0..<10 {
            await w.pass(4)
            socket.waitingToGoOut.removeFirst()()
        }
        #expect(s.state == .open)
        // Nothing goes out any more, and nobody answers.
        await w.pass(TerminalSession.answerTime + 3)
        #expect(s.state == .lost)
        await w.finish(s)
    }

    @Test func anOlderSpacesShellEndsWithItsConnection() async throws {
        let w = TerminalWorld()
        w.answers = [(200, #"{"ok":true,"id":"s1","ticket":"t1"}"#)]
        let s = w.session()
        s.start(cols: 80, rows: 24)
        await w.settle()
        w.sockets[0].says(#"{"type":"ready"}"#)
        w.sockets[0].shell("$ ")
        await w.pass(120)
        // It is not asked: a wrong guess would end the shell.
        #expect(s.state == .open && !w.sockets[0].texts.contains { $0.contains("ping") || $0.contains("ack") })
        w.sockets[0].breaks()
        await w.pass(30)
        #expect(s.state == .closed && w.asked.count == 1)
    }

    @Test func thePassphraseIsAskedForAgainWithTheShellWaiting() async throws {
        let w = TerminalWorld()
        var passphrase: String?
        var said: [String] = []
        w.answers = [(401, #"{"ok":false,"error":"passphrase required"}"#)]
        // iOS ended the app: the key is all there is, and the passphrase was in memory.
        let s = w.session(kept: TerminalKept(id: "s1", key: "key"))
        s.passphrase = { passphrase }
        s.onPassphrase = { said.append($0) }
        s.start(cols: 80, rows: 24)
        await w.pass(60)
        #expect(said == ["passphrase required"] && s.state == .lost && w.asked.count == 1)
        #expect(w.asked[0].body["offset"] == nil && w.asked[0].body["key"] as? String == "key")
        passphrase = "open"
        s.wake()
        await w.settle()
        #expect(w.asked[1].headers == ["x-terminal-passphrase": "open"])
        w.sockets[0].says(#"{"type":"ready","resumed":true}"#)
        await w.settle()
        #expect(s.state == .open)
        await w.finish(s)
    }

    @Test func endingItEndsTheShellWhereverTheConnectionIs() async throws {
        let w = TerminalWorld()
        let (s, first) = try await running(w)
        s.close()
        await w.settle()
        #expect(first.texts.last == TerminalRoute.end && first.closed && s.state == .closed && w.kept == nil)
        #expect(w.asked.count == 1)
        let v = TerminalWorld()
        let (t, one) = try await running(v)
        v.offline = true
        one.breaks()
        await v.settle()
        t.close()
        await v.pass(30)
        #expect(v.asked.last?.method == "DELETE" && v.asked.last?.path == "/api/terminal/sessions/s1")
        #expect(t.state == .closed)
    }
}
