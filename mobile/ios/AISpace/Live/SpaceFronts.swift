import Foundation

/// Which front end each saved Space has, asked of the Space and remembered, so the next launch shows the
/// right one at once. A Space that has not said yet counts as having the shell, whose page is also where
/// its sign-in happens.
@MainActor
final class SpaceFronts: ObservableObject {
    @Published private(set) var known: [UUID: SpaceFront] = [:]
    /// Spaces being asked for the first time: what to show is not settled until they answer.
    @Published private(set) var asking: Set<UUID> = []
    private let defaults: UserDefaults

    init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
    }

    private static func key(_ id: UUID) -> String { "front:\(id.uuidString)" }

    func front(_ id: UUID) -> SpaceFront? {
        known[id] ?? defaults.string(forKey: Self.key(id)).flatMap(SpaceFront.init(rawValue:))
    }

    /// Asks the Space again. `mayChange` is asked when it answers otherwise than remembered: a person in the
    /// middle of something keeps the screen they have, and sees the other one the next time it is asked.
    func ask(_ id: UUID, mayChange: () -> Bool = { true }, fetch: (String) async throws -> Data) async {
        let first = front(id) == nil
        if first { asking.insert(id) }
        defer { if first { asking.remove(id) } }
        let answer: Result<Data, Error>
        do { answer = .success(try await fetch(SpaceFront.route)) } catch { answer = .failure(error) }
        guard let said = SpaceFront.judge(answer), said != front(id), first || mayChange() else { return }
        defaults.set(said.rawValue, forKey: Self.key(id))
        known[id] = said
    }

    func forget(_ id: UUID) {
        defaults.removeObject(forKey: Self.key(id))
        known[id] = nil
    }
}
