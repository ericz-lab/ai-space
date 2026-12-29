// The shell's page over a connection that comes and goes: WebKit, so in the Simulator only.
#if canImport(AISpace) && canImport(UIKit)
import Network
import Testing
import UIKit
import WebKit
@testable import AISpace

/// A Space on this machine that answers as the test says, or not at all.
private final class AwaySpace: @unchecked Sendable {
    enum Check: String { case ok, badGateway, refused, signIn, otherSite }

    private let queue = DispatchQueue(label: "away-space")
    private let listener: NWListener
    private let lock = NSLock()
    private var held: [NWConnection] = []
    private var _check = Check.ok
    private var _page = 200
    private var _asked: [String] = []

    var check: Check { get { lock.withLock { _check } } set { lock.withLock { _check = newValue } } }
    var page: Int { get { lock.withLock { _page } } set { lock.withLock { _page = newValue } } }
    func asked(_ path: String) -> Int { lock.withLock { _asked.filter { $0 == path }.count } }

    /// The page draws after its script ran, holds a picture that never comes, and counts `online`.
    static let html = """
    <!doctype html><body><div id="root"></div><img src="/never.png"><script>
    window.onlines = 0; addEventListener("online", () => { window.onlines++; });
    setTimeout(() => { document.getElementById("root").innerHTML = "<p>the shell</p>"; }, 200);
    </script>
    """

    init() throws {
        let options = NWParameters.tcp
        options.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: .any)
        listener = try NWListener(using: options)
    }

    func start() async -> URL {
        listener.newConnectionHandler = { [self] c in
            c.start(queue: queue)
            read(c, Data())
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

    private func read(_ c: NWConnection, _ so: Data) {
        c.receive(minimumIncompleteLength: 1, maximumLength: 65536) { [self] data, _, done, error in
            let all = so + (data ?? Data())
            guard all.range(of: Data("\r\n\r\n".utf8)) != nil else {
                return done || error != nil ? c.cancel() : read(c, all)
            }
            let path = String(decoding: all, as: UTF8.self).split(separator: " ").dropFirst().first.map(String.init) ?? "/"
            lock.withLock { _asked.append(path) }
            if path == "/never.png" { return held.append(c) }
            let (status, type, body) = answer(path)
            let head = "HTTP/1.1 \(status) X\r\nContent-Type: \(type)\r\nContent-Length: \(body.utf8.count)\r\nConnection: close\r\n\r\n"
            c.send(content: Data((head + body).utf8), completion: .contentProcessed { _ in c.cancel() })
        }
    }

    private func answer(_ path: String) -> (Int, String, String) {
        guard path == SpaceCheck.path else {
            return page == 200 ? (200, "text/html", Self.html) : (page, "text/html", "<h1>bad gateway")
        }
        switch check {
        case .ok: return (200, "application/json", #"{"ok":true,"layout":{}}"#)
        case .badGateway: return (502, "text/html", "bad gateway")
        case .refused: return (403, "application/json", #"{"ok":false,"error":"not for you"}"#)
        case .signIn: return (401, "application/json", #"{"ok":false,"error":"sign in"}"#)
        case .otherSite: return (200, "text/html", "<html>")
        }
    }
}

@MainActor
struct WebSessionAwayTests {
    private func session(_ url: URL) -> WebSession {
        WebSession(space: url, isShell: true, dataStore: .nonPersistent(), hosts: { SpaceHosts(space: url) })
    }

    private func wait(_ seconds: Double = 10, until done: () -> Bool) async {
        for _ in 0..<Int(seconds * 20) where !done() { try? await Task.sleep(for: .milliseconds(50)) }
    }

    @Test(.timeLimit(.minutes(1))) func thePageShowsOnceItHasDrawnAndStaysWhileNobodyAnswers() async throws {
        let space = try AwaySpace()
        let url = await space.start()
        defer { space.stop() }
        space.check = .badGateway
        let s = session(url)
        defer { s.stop() }
        s.start()
        // The picture never comes, so WebKit never calls the page finished.
        await wait { s.hasContent }
        #expect(s.hasContent && s.webView.isLoading)
        await wait { space.asked(SpaceCheck.path) >= 3 && s.unanswered }
        #expect(s.state == .connecting && s.unanswered && s.hasContent)
        space.check = .ok
        s.networkChanged()
        await wait { s.state == .ready }
        #expect(s.state == .ready && !s.unanswered)
        // One page all along, and it was told of the network.
        #expect(space.asked("/next") == 1)
        #expect(try await s.webView.evaluateJavaScript("window.onlines") as? Int == 1)
    }

    @Test(.timeLimit(.minutes(1))) func anAnswerIsAVerdict() async throws {
        for (check, state) in [(AwaySpace.Check.refused, SpaceState.ready), (.signIn, .authenticationRequired), (.otherSite, .incompatible("not an ai-space response"))] {
            let space = try AwaySpace()
            let url = await space.start()
            space.check = check
            let s = session(url)
            s.start()
            await wait { s.state != .connecting }
            #expect(s.state == state, "\(check)")
            s.stop()
            space.stop()
        }
    }

    @Test(.timeLimit(.minutes(1))) func aSpaceThatIsAwayIsHadAgainWhenTheNetworkIsBack() async throws {
        let space = try AwaySpace()
        let url = await space.start()
        defer { space.stop() }
        // The tunnel's own error page is not the Space's.
        space.page = 502
        let s = session(url)
        defer { s.stop() }
        s.start()
        await wait { s.state.isFailure }
        #expect(s.state == .unreachable("HTTP 502"))
        space.page = 200
        s.networkChanged()
        // The failure stays on show until a page is there.
        #expect(s.state.isFailure)
        await wait { s.state == .ready && s.hasContent }
        #expect(s.state == .ready && s.hasContent)
        // The shell that is up survives a load that fails.
        space.page = 502
        s.load()
        await wait { s.hasContent }
        await wait { s.state == .ready }
        #expect(s.state == .ready)
        #expect(try await s.webView.evaluateJavaScript("document.getElementById('root').textContent") as? String == "the shell")
    }
}
#endif
