import Foundation
import Testing
#if canImport(AISpace)
@testable import AISpace
#endif

struct PairingLinkTests {
    static let code = "Zk3_9xQ-1aBcDeFgHiJkLmNoPqRsTuVwXyZ01234567"
    static let host = "abcdefghij234567abcd.relay.example.com"

    @Test func theLinkOfTheCodeIsTaken() throws {
        let link = try PairingLink.parse("  https://\(Self.host):8443/pair#\(Self.code)\n")
        #expect(link.space == URL(string: "https://\(Self.host):8443/"))
        #expect(link.code == Self.code)
        #expect(try PairingLink.parse("HTTPS://\(Self.host.uppercased())/pair#\(Self.code)").space.absoluteString == "https://\(Self.host)/")
        #expect(try PairingLink.parse("https://\(Self.host):443/pair#\(Self.code)").space.absoluteString == "https://\(Self.host)/")
    }

    @Test func whatItPrintsAsHoldsNoCode() throws {
        let link = try PairingLink.parse("https://\(Self.host)/pair#\(Self.code)")
        #expect(!"\(link)".contains(Self.code) && !String(reflecting: link).contains(Self.code))
    }

    @Test(arguments: [
        "", "hello", "https://\(host)/", "https://\(host)/pair/x#\(code)", "https://\(host)/pair/#\(code)", "https://\(host)//pair#\(code)",
        "https://\(host)/pair?x=1#\(code)", "https://me@\(host)/pair#\(code)", "https://me:pw@\(host)/pair#\(code)",
        "https://localhost/pair#\(code)", "https:///pair#\(code)", "https://exämple.com/pair#\(code)", "https://-a.example.com/pair#\(code)",
        "https://a..example.com/pair#\(code)", "https://\(host):0/pair#\(code)", "https://\(host):99999/pair#\(code)",
        "aispace://\(host)/pair#\(code)", "javascript:alert(1)//pair#\(code)", "WIFI:S:home;T:WPA;P:secret;;",
        "https://\(host)/%70air#\(code)", "https://\(host)/pair#\(code)" + String(repeating: "x", count: 600),
    ])
    func anythingElseIsNoSuchLink(_ text: String) {
        #expect(throws: PairingLink.Refusal.other) { try PairingLink.parse(text) }
    }

    @Test func aHalfOrInsecureLinkIsNamedAsSuch() {
        #expect(throws: PairingLink.Refusal.insecure) { try PairingLink.parse("http://\(Self.host)/pair#\(Self.code)") }
        for end in ["", "#", "#short", "#\(Self.code)%20", "#\(Self.code)=", "#" + String(repeating: "a", count: 65)] {
            #expect(throws: PairingLink.Refusal.incomplete) { try PairingLink.parse("https://\(Self.host)/pair\(end)") }
        }
    }

    @Test func aClaimIsLongNewAndOfTheFormTheSpaceTakes() throws {
        let made = try (0..<50).map { _ in try PairingClaim.make() }
        #expect(Set(made).count == 50)
        #expect(made.allSatisfy { $0.count == 44 && PairingLink.isSecret($0) })
    }
}

struct PairingAnswerTests {
    func claim(_ status: Int, _ body: String) -> PairingAnswer { .claim(status: status, body: Data(body.utf8)) }
    func wait(_ status: Int, _ body: String) -> PairingAnswer { .wait(status: status, body: Data(body.utf8)) }

    @Test func theAnswersOfTheEntry() {
        #expect(claim(200, #"{"ok":true,"number":"0427"}"#) == .number("0427"))
        #expect(claim(410, #"{"ok":false,"error":"expired"}"#) == .over)
        #expect(claim(502, "bad gateway") == .away)
        for odd in [#"{"ok":true,"number":"42"}"#, #"{"ok":true,"number":"12a4"}"#, #"{"ok":true}"#, "<html>"] { #expect(claim(200, odd) == .other) }
        #expect(claim(404, "") == .other)
        #expect(wait(200, #"{"ok":true,"state":"claimed"}"#) == .waiting)
        #expect(wait(200, #"{"ok":true,"state":"approved"}"#) == .approved)
        #expect(wait(200, #"{"ok":true,"state":"refused"}"#) == .refused)
        #expect(wait(200, #"{"ok":true,"state":"expired"}"#) == .over)
        #expect(wait(200, #"{"ok":true,"state":"new"}"#) == .other)
        #expect(wait(503, "") == .away)
    }

    @Test func onlyACredentialForThisHostAloneIsOne() throws {
        let space = URL(string: "https://\(PairingLinkTests.host):8443/")!
        func found(_ header: String, at url: URL? = nil) throws -> HTTPCookie? {
            let r = try #require(HTTPURLResponse(url: url ?? space.appendingPathComponent("pair/wait"), statusCode: 200, httpVersion: nil, headerFields: ["Set-Cookie": header]))
            return DeviceCredential.find(in: r, of: space)
        }
        let whole = "__Host-space_device=1.abc; Path=/; Max-Age=34560000; HttpOnly; Secure; SameSite=Lax"
        let c = try #require(try found(whole))
        #expect(c.value == "1.abc" && c.isSecure && c.isHTTPOnly && c.path == "/" && c.expiresDate! > Date().addingTimeInterval(399 * 86_400))
        #expect(try found(whole, at: URL(string: "https://other.relay.example.com:8443/pair/wait")!) == nil)
        for odd in ["other=1.abc; Path=/; HttpOnly; Secure", "__Host-space_device=1.abc; Path=/; Secure", "__Host-space_device=1.abc; Path=/; HttpOnly",
                    "__Host-space_device=; Path=/; HttpOnly; Secure", "__Host-space_device=1.abc; Path=/; HttpOnly; Secure; Domain=relay.example.com"] {
            #expect(try found(odd) == nil, "\(odd)")
        }
    }
}

/// A Space that answers what the test wrote down, one entry for each question.
@MainActor
private final class ScriptedPairing {
    enum Step { case say(Int, String), let_in, lost, untrusted }
    var steps: [Step]
    var asked: [(path: String, body: [String: String], end: TimeInterval)] = []
    var slept: [TimeInterval] = []

    init(_ steps: [Step]) { self.steps = steps }

    static let number = Step.say(200, #"{"ok":true,"number":"0427"}"#)
    static let waiting = Step.say(200, #"{"ok":true,"state":"claimed"}"#)

    func session() throws -> PairingSession {
        let link = try PairingLink.parse("https://\(PairingLinkTests.host)/pair#\(PairingLinkTests.code)")
        return PairingSession(link: link, claim: "claim", ask: { [self] path, body, end in
            asked.append((path, body, end))
            guard !steps.isEmpty else { throw URLError(.timedOut) }
            switch steps.removeFirst() {
            case .say(let status, let body): return .init(status: status, body: Data(body.utf8))
            case .let_in:
                let cookie = HTTPCookie(properties: [.name: DeviceCredential.name, .value: "1.abc", .domain: PairingLinkTests.host, .path: "/", .secure: "TRUE"])
                return .init(status: 200, body: Data(#"{"ok":true,"state":"approved"}"#.utf8), credential: cookie)
            case .lost: throw URLError(.timedOut)
            case .untrusted: throw URLError(.serverCertificateUntrusted)
            }
        }, sleep: { [self] in slept.append($0); await Task.yield() })
    }
}

@MainActor
struct PairingSessionTests {
    private func over(_ s: PairingSession) async {
        for _ in 0..<2000 where !s.state.isOver { try? await Task.sleep(for: .milliseconds(2)) }
    }

    @Test func allowOnTheComputerLetsThisDeviceIn() async throws {
        let space = ScriptedPairing([ScriptedPairing.number, ScriptedPairing.waiting, ScriptedPairing.waiting, .let_in])
        let s = try space.session()
        var kept: String?
        var shown: PairingState?
        s.onCredential = { kept = $0.value; shown = s.state; return true }
        s.start()
        await over(s)
        #expect(s.state == .done && kept == "1.abc" && shown == .allow(number: "0427"))
        #expect(space.asked.map(\.path) == ["/pair/claim", "/pair/wait", "/pair/wait", "/pair/wait"])
        #expect(space.asked[0].body == ["code": PairingLinkTests.code, "claim": "claim"])
        // The code is handed in once and never sent again.
        #expect(space.asked.dropFirst().allSatisfy { $0.body == ["claim": "claim"] })
    }

    @Test func aNetworkThatSwallowsAnswersIsTriedAgain() async throws {
        let space = ScriptedPairing([.lost, .lost, ScriptedPairing.number, .lost, .say(502, ""), ScriptedPairing.waiting, .lost, .let_in])
        let s = try space.session()
        s.onCredential = { _ in true }
        s.start()
        await over(s)
        #expect(s.state == .done && !s.isRetrying)
        #expect(space.asked.prefix(3).map(\.end) == [4, 5, 6])
        // The same claim each time, so an answer that was lost is given again.
        #expect(Set(space.asked.compactMap { $0.body["claim"] }) == ["claim"])
    }

    @Test func nobodyAnsweringIsSaidAndGoesOnFromThere() async throws {
        let space = ScriptedPairing([])
        let s = try space.session()
        s.onCredential = { _ in true }
        s.start()
        await over(s)
        #expect(s.state == .unreachable && space.asked.count == WeakNetwork.ends.count)
        space.steps = [ScriptedPairing.number]
        s.start()
        #expect(s.state == .connecting)
        await over(s)
        // With the number there already, only the question whether Allow was clicked is left.
        #expect(s.state == .unreachable)
        let before = space.asked.count
        space.steps = [.let_in]
        s.wake()
        #expect(s.state == .allow(number: "0427"))
        await over(s)
        #expect(s.state == .done && space.asked.dropFirst(before).map(\.path) == ["/pair/wait"])
    }

    @Test func comingBackWhileTheCredentialIsKeptAsksNothingAnew() async throws {
        let space = ScriptedPairing([ScriptedPairing.number, .let_in])
        let s = try space.session()
        var keeping: CheckedContinuation<Void, Never>?
        var kept = 0
        s.onCredential = { _ in
            kept += 1
            await withCheckedContinuation { keeping = $0 }
            return true
        }
        s.start()
        for _ in 0..<2000 where keeping == nil { try? await Task.sleep(for: .milliseconds(2)) }
        // To the Space the claim is used up by now.
        space.steps = [.say(200, #"{"ok":true,"state":"expired"}"#)]
        s.wake()
        try? await Task.sleep(for: .milliseconds(30))
        try #require(keeping).resume()
        await over(s)
        #expect(s.state == .done && kept == 1 && space.asked.count == 2)
    }

    @Test func theEndsOfAPairing() async throws {
        let cases: [([ScriptedPairing.Step], PairingState)] = [
            ([.say(410, "{}")], .expired), ([.say(404, "nothing")], .notASpace), ([.untrusted], .untrusted),
            ([ScriptedPairing.number, .say(200, #"{"ok":true,"state":"refused"}"#)], .refused),
            ([ScriptedPairing.number, .say(200, #"{"ok":true,"state":"expired"}"#)], .expired),
            ([ScriptedPairing.number, .untrusted], .untrusted),
            // Let in, with no credential in the answer.
            ([ScriptedPairing.number, .say(200, #"{"ok":true,"state":"approved"}"#)], .notKept),
        ]
        for (steps, state) in cases {
            let space = ScriptedPairing(steps)
            let s = try space.session()
            s.onCredential = { _ in true }
            s.start()
            await over(s)
            #expect(s.state == state)
            #expect(space.steps.isEmpty)
        }
        let space = ScriptedPairing([ScriptedPairing.number, .let_in])
        let s = try space.session()
        s.onCredential = { _ in false }
        s.start()
        await over(s)
        #expect(s.state == .notKept)
    }
}

struct WeakNetworkTests {
    @Test func whichFailuresAreTheNetworks() {
        for code in [URLError.Code.timedOut, .networkConnectionLost, .cannotConnectToHost, .secureConnectionFailed] { #expect(WeakNetwork.isLost(URLError(code))) }
        for code in [URLError.Code.cancelled, .serverCertificateUntrusted, .badServerResponse] { #expect(!WeakNetwork.isLost(URLError(code))) }
        #expect(WeakNetwork.isUntrusted(URLError(.serverCertificateHasUnknownRoot)) && !WeakNetwork.isUntrusted(URLError(.timedOut)))
    }

    @Test func aSilentTryEndsAndTheNextOneHasItsOwnTime() {
        var t = PageTries(now: 100)
        #expect(t.look(at: 102) == .wait)
        #expect(t.look(at: 104.5) == .wait)
        #expect(t.look(at: 105) == .again(after: 0.5))
        #expect(t.number == 2)
        // The wait before it does not count.
        #expect(t.look(at: 107) == .wait)
        #expect(t.look(at: 109.9) == .wait)
        #expect(t.look(at: 110.5) == .again(after: 0.5))
    }

    @Test func whatComesPutsTheEndOff() {
        var t = PageTries(now: 0)
        for s in stride(from: 1.0, through: 20, by: 1) { t.hear(at: s); #expect(t.look(at: s + 0.5) == .wait) }
        #expect(t.look(at: 23) == .wait)
        #expect(t.look(at: 25) == .again(after: 0.5))
    }

    @Test func aPhoneThatSleptStartsAnew() {
        var t = PageTries(now: 0)
        #expect(t.look(at: 1) == .wait)
        t.hear(at: 1)
        #expect(t.look(at: 5) == .again(after: 0.5))
    }

    @Test func theTriesEnd() {
        var t = PageTries(now: 0)
        var verdicts: [PageTries.Verdict] = []
        for _ in PageTries.ends { verdicts.append(t.over(at: 0)) }
        #expect(verdicts == [.again(after: 0.5), .again(after: 0.5), .again(after: 1), .again(after: 1), .again(after: 2), .giveUp])
        #expect(t.over(at: 0) == .giveUp)
    }
}
