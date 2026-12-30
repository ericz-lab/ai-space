import Foundation
import Testing
#if canImport(AISpace)
@testable import AISpace
#endif

struct SpaceCheckTests {
    @Test func aSpaceAnswerIsReady() {
        let body = #"{"ok":true,"layout":{"order":[],"hidden":[]}}"#
        #expect(SpaceCheck.classify(status: 200, contentType: "application/json;charset=utf-8", body: body) == .ready)
        #expect(SpaceCheck.classify(scriptResult: [NSNumber(value: 200), "application/json", body]) == .ready)
    }

    @Test func aReachablePortAloneIsNotReady() {
        #expect(SpaceCheck.classify(status: 200, contentType: "text/html", body: "<html>") != .ready)
        #expect(SpaceCheck.classify(status: 200, contentType: "application/json", body: #"{"ok":true}"#) != .ready)
        #expect(SpaceCheck.classify(status: 404, contentType: "text/plain", body: "Not Found") == .incompatible("HTTP 404"))
        #expect(SpaceCheck.classify(scriptResult: "garbage") != .ready)
    }

    /// The tunnel's 502 while the Space restarts, Cloudflare's 530 for a tunnel that is down, a hub's limit.
    @Test func nobodyAnsweringIsNoVerdictOnThePage() {
        for status in [408, 425, 429, 500, 502, 503, 504, 521, 530] {
            #expect(SpaceCheck.classify(status: status, contentType: "text/html", body: "<html>Bad gateway") == .unreachable("HTTP \(status)"))
            #expect(SpaceCheck.classify(scriptResult: [NSNumber(value: status), "text/html", ""]) == .unreachable("HTTP \(status)"))
        }
        // An answer that is not ai-space's is one.
        #expect(SpaceCheck.classify(status: 200, contentType: "text/html", body: "<html>") == .incompatible("not an ai-space response"))
    }

    @Test func aDeviceTheComputerDoesNotKnowNeedsACodeAndNoSignIn() {
        let said = #"{"ok":false,"auth":"unpaired","error":"connect this device first"}"#
        #expect(SpaceCheck.classify(status: 401, contentType: "application/json", body: said) == .unpaired)
        #expect(SpaceCheck.classify(status: 401, contentType: "application/json", body: #"{"ok":false,"auth":"expired"}"#) == .authenticationRequired)
        #expect(SpaceCheck.isUnpaired(401, Data(said.utf8)) && !SpaceCheck.isUnpaired(200, Data(said.utf8)))
        let space = URL(string: "https://abc.relay.example.com:8443/")!
        #expect(SpaceCheck.isPairingPage(URL(string: "https://abc.relay.example.com:8443/pair")!, of: space))
        #expect(!SpaceCheck.isPairingPage(URL(string: "https://abc.relay.example.com:8443/pairs")!, of: space))
        #expect(!SpaceCheck.isPairingPage(URL(string: "https://other.relay.example.com:8443/pair")!, of: space))
    }

    @Test func theSpacesOwnRefusalIsNoSignOut() throws {
        let refused = #"{"ok":false,"error":"only the owner may see this"}"#
        #expect(SpaceCheck.classify(status: 403, contentType: "application/json", body: refused) == .ready)
        #expect(SpaceCheck.classify(status: 403, contentType: "text/html", body: "<html>Forbidden") == .authenticationRequired)
        // Its 401 is one, whatever it says.
        #expect(SpaceCheck.classify(status: 401, contentType: "application/json", body: refused) == .authenticationRequired)
        let base = URL(string: "https://space.example.com/")!
        func check(_ status: Int, _ body: String) throws {
            try SpaceAPI.check(HTTPURLResponse(url: base, statusCode: status, httpVersion: nil, headerFields: nil)!, data: Data(body.utf8), expected: base)
        }
        #expect(throws: SpaceAPIError.http(403, "only the owner may see this")) { try check(403, refused) }
        #expect(throws: SpaceAPIError.authenticationRequired) { try check(403, "<html>Forbidden") }
        #expect(throws: SpaceAPIError.authenticationRequired) { try check(401, refused) }
    }

    @Test func accessLayerAnswersMeanSignIn() {
        for status in [0, 302, 401, 403] {
            #expect(SpaceCheck.classify(status: status, contentType: "", body: "") == .authenticationRequired)
        }
    }

    @Test func networkErrors() {
        let refused = NSError(domain: NSURLErrorDomain, code: NSURLErrorCannotConnectToHost)
        #expect(SpaceCheck.classify(error: refused)?.isFailure == true)
        #expect(SpaceCheck.classify(error: NSError(domain: NSURLErrorDomain, code: NSURLErrorCancelled)) == nil)
        #expect(SpaceCheck.classify(error: NSError(domain: "WebKitErrorDomain", code: 102)) == nil)
    }
}
