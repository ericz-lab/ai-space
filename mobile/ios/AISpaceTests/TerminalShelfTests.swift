// The shells the phone remembers: the store makes terminal views, so in the Simulator only.
#if canImport(AISpace) && canImport(UIKit)
import Foundation
import Testing
@testable import AISpace

@MainActor
struct TerminalShelfTests {
    @Test func aNewLaunchFindsTheShellsAndEndingThemForgetsThem() throws {
        let shelf = FileManager.default.temporaryDirectory.appendingPathComponent("terminals-\(UUID().uuidString)/s.json")
        let api = SpaceAPI(base: URL(string: "https://space.invalid")!, cookies: { [] })
        try FileManager.default.createDirectory(at: shelf.deletingLastPathComponent(), withIntermediateDirectories: true)
        let rows = [TerminalKeptTab(kept: TerminalKept(id: "a", key: "k1"), machine: "seoul", peer: nil, title: "seoul #1"),
                    TerminalKeptTab(kept: TerminalKept(id: "b", key: "k2"), machine: "david", peer: "david", title: "david #1")]
        try JSONEncoder().encode(rows).write(to: shelf)
        let store = TerminalStore(api: api, shelf: shelf)
        #expect(store.tabs.map(\.title) == ["seoul #1", "david #1"] && store.current == store.tabs.last?.id)
        #expect(store.tabs.map(\.session.machine.peer) == [nil, "david"])
        store.close(store.tabs[0])
        // What is left is written anew, by the store, as the phone lets it.
        #expect(try JSONDecoder().decode([TerminalKeptTab].self, from: Data(contentsOf: shelf)) == [rows[1]])
        store.closeAll()
        #expect(!FileManager.default.fileExists(atPath: shelf.path))
    }
}
#endif
