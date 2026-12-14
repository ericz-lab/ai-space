import Foundation

/// The agents' states for the rings on the screens' tiles (docs/panel.md#agent-state), read from
/// `GET /api/pets/mood` every 4 seconds while a screen holding a local agent is on show and the
/// app is in front. A failed read keeps nothing: no ring is better than a stale one.
@MainActor
final class AgentRingStore: ObservableObject {
    @Published private(set) var states: [String: AgentRing] = [:]
    private let fetch: (String) async throws -> Data
    private let sleep: (Double) async -> Void

    init(api: SpaceAPI, fetch: ((String) async throws -> Data)? = nil, sleep: ((Double) async -> Void)? = nil) {
        self.fetch = fetch ?? { try await api.data($0) }
        self.sleep = sleep ?? { try? await Task.sleep(nanoseconds: UInt64($0 * 1_000_000_000)) }
    }

    func read() async {
        let next = (try? await fetch("/api/pets/mood")).map(AgentRings.decode) ?? [:]
        if next != states { states = next }
    }

    /// Reads now and every 4 seconds until the task is cancelled; the rings go with it.
    func poll() async {
        while !Task.isCancelled {
            await read()
            if Task.isCancelled { break }
            await sleep(4)
        }
        if !states.isEmpty { states = [:] }
    }

    func ring(_ entry: CatalogueEntry) -> AgentRing? { AgentRings.ring(for: entry, in: states) }
}
