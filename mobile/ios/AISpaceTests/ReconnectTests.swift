import Foundation
import Testing
#if canImport(AISpace)
@testable import AISpace
#endif

struct ReconnectTests {
    @Test func theWaitsGrowAndTheLastOneStays() {
        var b = Backoff([1, 2, 4])
        #expect((0..<5).map { _ in b.next() } == [1, 2, 4, 4, 4])
        b.reset()
        #expect(b.next() == 1)
    }

    @Test func onlyAChangeOfTheNetworkCounts() {
        var rule = NetworkRule()
        let home = NetworkPath(isOnline: true, way: "en0 192.168.3.1"), mobile = NetworkPath(isOnline: true, way: "pdp_ip0")
        let none = NetworkPath(isOnline: false, way: "")
        // What it is when the app starts is no change, and iOS says the same thing many times.
        #expect(rule.read(home) == nil)
        #expect(rule.read(home) == nil)
        // From Wi-Fi to the mobile network with nothing in between: no page or socket is told.
        #expect(rule.read(mobile) == .moved)
        #expect(rule.read(none) == .lost)
        #expect(rule.read(NetworkPath(isOnline: false, way: "en0")) == nil)
        // Back the way it was is a change too: what was open is gone.
        #expect(rule.read(mobile) == .back)
        var offline = NetworkRule()
        #expect(offline.read(none) == nil)
        #expect(offline.read(home) == .back)
    }
}
