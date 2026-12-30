// A paired Space's pages over a network that swallows answers: WebKit, so in the Simulator only.
#if canImport(AISpace) && canImport(UIKit)
import Network
import Testing
import UIKit
import WebKit
@testable import AISpace

/// A Space on this machine that keeps its connections, and stops answering on those the test names.
private final class SilentSpace: @unchecked Sendable {
    private let queue = DispatchQueue(label: "silent-space")
    private let listener: NWListener
    private let lock = NSLock()
    private var _swallow = 0
    private var _paired = true
    private var _asked: [String] = []
    private var _all: [Line] = []

    private final class Line { var silent: Bool; init(_ silent: Bool) { self.silent = silent } }

    /// So many of the next connections get no answer.
    var swallow: Int { get { lock.withLock { _swallow } } set { lock.withLock { _swallow = newValue } } }
    var paired: Bool { get { lock.withLock { _paired } } set { lock.withLock { _paired = newValue } } }
    var lines: Int { lock.withLock { _all.count } }
    func asked(_ path: String) -> Int { lock.withLock { _asked.filter { $0 == path }.count } }
    /// Every connection there is dies without a word.
    func die() { lock.withLock { _all.forEach { $0.silent = true } } }

    static let html = """
    <!doctype html><body><div id="root"><p></p></div><script>
    window.reads = [];
    const read = () => fetch("/api/list").then((r) => window.reads.push(r.status), (e) => window.reads.push(e.name));
    read().then(() => { document.getElementById("root").innerHTML = "<p>the shell</p>"; });
    </script>
    """

    init() throws {
        let options = NWParameters.tcp
        options.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: .any)
        listener = try NWListener(using: options)
    }

    func start() async -> URL {
        listener.newConnectionHandler = { [self] c in
            let line: Line = lock.withLock {
                let line = Line(_swallow > 0)
                if _swallow > 0 { _swallow -= 1 }
                _all.append(line)
                return line
            }
            c.start(queue: queue)
            read(c, line, Data())
        }
        let port: UInt16 = await withCheckedContinuation { done in
            listener.stateUpdateHandler = { [listener] s in
                if case .ready = s { done.resume(returning: listener.port?.rawValue ?? 0) }
            }
            listener.start(queue: queue)
        }
        listener.stateUpdateHandler = nil
        return URL(string: "http://127.0.0.1:\(port)/")!
    }

    func stop() { listener.cancel() }

    private func read(_ c: NWConnection, _ line: Line, _ so: Data) {
        c.receive(minimumIncompleteLength: 1, maximumLength: 65536) { [self] data, _, done, error in
            let all = so + (data ?? Data())
            if done || error != nil { return c.cancel() }
            guard all.range(of: Data("\r\n\r\n".utf8)) != nil else { return read(c, line, all) }
            let path = String(decoding: all, as: UTF8.self).split(separator: " ").dropFirst().first.map(String.init) ?? "/"
            let silent = lock.withLock { _asked.append(path); return line.silent }
            if !silent {
                let (status, type, more, body) = answer(path)
                let head = "HTTP/1.1 \(status) X\r\nContent-Type: \(type)\r\nContent-Length: \(body.utf8.count)\r\nCache-Control: no-store\r\n\(more)\r\n"
                c.send(content: Data((head + body).utf8), completion: .contentProcessed { _ in })
            }
            read(c, line, Data())
        }
    }

    private func answer(_ path: String) -> (Int, String, String, String) {
        guard paired else {
            if path == "/pair" { return (200, "text/html", "", "the browser's own way to pair") }
            if path.hasPrefix("/api/") { return (401, "application/json", "", #"{"ok":false,"auth":"unpaired","error":"connect this device first"}"#) }
            return (302, "text/html", "Location: /pair\r\n", "")
        }
        if path == SpaceCheck.path { return (200, "application/json", "", #"{"ok":true,"layout":{}}"#) }
        return path.hasPrefix("/api/") ? (200, "application/json", "", #"{"ok":true}"#) : (200, "text/html", "", Self.html)
    }
}

@MainActor
@Suite(.serialized)
struct WebSessionRemoteTests {
    private func session(_ url: URL) -> (WebSession, SpaceAPI) {
        let s = WebSession(space: url, isShell: true, isRemote: true, dataStore: .nonPersistent(), hosts: { SpaceHosts(space: url) })
        let api = SpaceAPI(base: url, isRemote: true, cookies: { [] })
        s.probe = { await api.answersAnew() }
        return (s, api)
    }

    private func wait(_ seconds: Double, until done: () -> Bool) async {
        for _ in 0..<Int(seconds * 20) where !done() { try? await Task.sleep(for: .milliseconds(50)) }
    }

    @Test(.timeLimit(.minutes(1))) func aSwallowedPageIsAskedForOverANewConnection() async throws {
        let space = try SilentSpace()
        let url = await space.start()
        defer { space.stop() }
        space.swallow = 1
        let (s, _) = session(url)
        defer { s.stop() }
        s.start()
        await wait(8) { s.isRetrying }
        #expect(s.isRetrying && !s.hasContent)
        await wait(20) { s.state == .ready && s.hasContent }
        #expect(s.state == .ready && s.hasContent && !s.isRetrying)
        #expect(space.asked("/next") >= 2)
    }

    @Test(.timeLimit(.minutes(1))) func thePageThatIsThereComesBackAfterItsConnectionsDied() async throws {
        let space = try SilentSpace()
        let url = await space.start()
        defer { space.stop() }
        let (s, _) = session(url)
        defer { s.stop() }
        s.start()
        await wait(20) { s.state == .ready && s.hasContent }
        try #require(s.state == .ready)
        // What the page asks for hangs on the dead connections, and WebKit makes no more than six.
        space.die()
        _ = try await s.webView.evaluateJavaScript("window.reads = []; for (let i = 0; i < 6; i++) read(); null")
        let checks = space.asked(SpaceCheck.path)
        s.cameBack()
        await wait(12) { space.asked(SpaceCheck.path) >= checks + 3 && !s.unanswered }
        // The page answers again: the same page, with what was on it.
        let done = try await s.webView.callAsyncJavaScript("return (await fetch('/api/list')).status", contentWorld: .page) as? Int
        #expect(done == 200)
        #expect(s.state == .ready && s.hasContent)
        #expect(space.asked("/next") == 1)
        #expect(try await s.webView.evaluateJavaScript("document.getElementById('root').textContent") as? String == "the shell")
    }

    @Test(.timeLimit(.minutes(1))) func aReadThePageMakesIsTriedAgainAndAWriteIsNot() async throws {
        let space = try SilentSpace()
        let url = await space.start()
        defer { space.stop() }
        let (s, _) = session(url)
        defer { s.stop() }
        s.start()
        await wait(20) { s.state == .ready && s.hasContent }
        space.die()
        space.swallow = 0
        let read = try await s.webView.callAsyncJavaScript("return (await fetch('/api/list')).status", contentWorld: .page) as? Int
        #expect(read == 200)
        space.die()
        let before = space.asked("/api/write")
        let write = try await s.webView.callAsyncJavaScript(
            "return await fetch('/api/write', { method: 'POST', body: 'x', signal: AbortSignal.timeout(7000) }).then((r) => r.status, () => 'given up')", contentWorld: .page)
        #expect(write as? String == "given up")
        #expect(space.asked("/api/write") == before + 1)
    }

    @Test(.timeLimit(.minutes(1))) func aRemovedDeviceIsToldSoAndSeesNoPairingPage() async throws {
        let space = try SilentSpace()
        let url = await space.start()
        defer { space.stop() }
        let (s, api) = session(url)
        api.onUnpaired = { s.becameUnpaired() }
        defer { s.stop() }
        s.start()
        await wait(20) { s.state == .ready && s.hasContent }
        try #require(s.state == .ready)
        // While it runs: any answer the page gets says so.
        space.paired = false
        _ = try await s.webView.evaluateJavaScript("read(); null")
        await wait(5) { s.state == .unpaired }
        #expect(s.state == .unpaired)
        // From the start: the Space's own page to pair is a browser's.
        let (next, _) = session(url)
        defer { next.stop() }
        next.start()
        await wait(20) { next.state == .unpaired }
        #expect(next.state == .unpaired && space.asked("/pair") == 0)
        // Let in again, it is had anew.
        space.paired = true
        next.load()
        await wait(20) { next.state == .ready }
        #expect(next.state == .ready)
    }
}

@MainActor
struct DeviceCredentialStoreTests {
    @Test(.timeLimit(.minutes(1))) func theCredentialIsKeptForThisHostAndGoesWithTheSpace() async throws {
        let id = UUID()
        let cookies = WebCookieSession(identifier: id)
        let space = try #require(URL(string: "https://abcdefghij234567abcd.relay.example.com:8443/"))
        let header = "__Host-space_device=1.abc; Path=/; Max-Age=34560000; HttpOnly; Secure; SameSite=Lax"
        let answer = try #require(HTTPURLResponse(url: space.appendingPathComponent("pair/wait"), statusCode: 200, httpVersion: nil, headerFields: ["Set-Cookie": header]))
        let credential = try #require(DeviceCredential.find(in: answer, of: space))
        #expect(await cookies.keep(credential))
        // The app's own requests carry it to this host and no other.
        let held = await cookies.cookies()
        #expect(Cookies.header(for: space.appendingPathComponent("api/apps"), from: held) == "__Host-space_device=1.abc")
        for other in ["https://zzzzzzzzzz234567abcd.relay.example.com:8443/", "http://abcdefghij234567abcd.relay.example.com:8443/", "https://clock-0123456789abcdef.abcdefghij234567abcd.relay.example.com:8443/"] {
            #expect(Cookies.header(for: URL(string: other)!, from: held) == nil, "\(other)")
        }
        await cookies.empty()
        #expect(await cookies.cookies().isEmpty)
        try? await WKWebsiteDataStore.remove(forIdentifier: id)
    }

    @Test func aPairedSpaceHasANameNobodyElseHas() {
        let first = AppModel.computerName(among: [])
        #expect(AppModel.computerName(among: ["Studio"]) == first)
        #expect(AppModel.computerName(among: [first]) == "\(first) 2")
        #expect(AppModel.computerName(among: [first, "\(first) 2"]) == "\(first) 3")
    }
}
#endif
