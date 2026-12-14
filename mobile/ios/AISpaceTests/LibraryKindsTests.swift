import Foundation
import Testing
#if canImport(AISpace)
@testable import AISpace
#endif

struct LibraryKindsTests {
    private func agent(_ ref: String, peer: String? = nil) -> CatalogueEntry {
        CatalogueEntry(kind: .agent, ref: ref, title: ref, detail: nil, i18n: nil, icon: nil, peer: peer, link: nil, reach: .unknown)
    }

    @Test func chipsCountWhatTheSearchLeavesAndTitlesShowUnderAllOnly() {
        let c = LibraryFilter.counts(apps: 3, agents: 2, widgets: 1)
        #expect(c[.all] == 6 && c[.app] == 3 && c[.agent] == 2 && c[.widget] == 1)
        #expect(LibraryFilter.all.shows(.app) && LibraryFilter.all.shows(.widget))
        #expect(LibraryFilter.agent.shows(.agent) && !LibraryFilter.agent.shows(.app))
        #expect(LibraryFilter.all.titled && !LibraryFilter.widget.titled)
    }

    @Test func theMoodsAgentsDecodeLeniently() {
        let data = Data(#"{"state":"work","agents":{"space/director":"working","eng/engineer":"waiting","x/y":"sleeping","z/w":3}}"#.utf8)
        #expect(AgentRings.decode(data) == ["space/director": .working, "eng/engineer": .waiting])
        #expect(AgentRings.decode(Data(#"{"state":"idle"}"#.utf8)).isEmpty)
        #expect(AgentRings.decode(Data("nope".utf8)).isEmpty)
    }

    @Test func onlyALocalAgentHasARing() {
        let states: [String: AgentRing] = ["space/director": .working]
        #expect(AgentRings.ring(for: agent("space/director"), in: states) == .working)
        #expect(AgentRings.ring(for: agent("space/director", peer: "seoul"), in: states) == nil)
        var app = agent("space/director")
        app.kind = .app
        #expect(AgentRings.ring(for: app, in: states) == nil)
    }

    @Test func thePollRunsForAScreenWithALocalAgent() {
        var cat = Catalogue()
        cat.agents = [agent("space/director"), agent("seoul/eng/engineer", peer: "seoul")]
        #expect(AgentRings.wanted(["app:notes", "agent:space/director"], catalogue: cat))
        #expect(!AgentRings.wanted(["agent:seoul/eng/engineer"], catalogue: cat))
        #expect(!AgentRings.wanted(["agent:space/director"], catalogue: nil))
        #expect(!AgentRings.wanted(["app:notes"], catalogue: cat))
    }

    @Test func theAccessibleNameCarriesTheState() {
        #expect(AgentRings.label("Director", .working) == "Director, working")
        #expect(AgentRings.label("Engineer", .waiting) == "Engineer, waiting for you")
        #expect(AgentRings.label("Notes", nil) == "Notes")
    }

    @MainActor @Test func theStoreReadsEveryFourSecondsAndDropsTheRingsWhenItStops() async {
        var answers = [#"{"agents":{"a/b":"working"}}"#, #"{"agents":{"a/b":"waiting"}}"#]
        var asked: [String] = []
        var seen: [[String: AgentRing]] = []
        var sleeps: [Double] = []
        var store: AgentRingStore!
        store = AgentRingStore(api: SpaceAPI(base: URL(string: "http://x")!, cookies: { [] }), fetch: { path in
            asked.append(path)
            guard !answers.isEmpty else { throw URLError(.notConnectedToInternet) }
            return Data(answers.removeFirst().utf8)
        }, sleep: { s in
            sleeps.append(s)
            seen.append(store.states)
            if sleeps.count == 3 { withUnsafeCurrentTask { $0?.cancel() } }
        })
        await store.poll()
        #expect(asked == ["/api/pets/mood", "/api/pets/mood", "/api/pets/mood"])
        #expect(seen == [["a/b": .working], ["a/b": .waiting], [:]])
        #expect(sleeps == [4, 4, 4])
        #expect(store.states.isEmpty)
    }
}
