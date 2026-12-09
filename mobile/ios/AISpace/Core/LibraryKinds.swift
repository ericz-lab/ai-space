import Foundation

/// The library's filter by kind (src/web/Library.tsx `FILTERS`): all, apps (the built-in pages
/// count as apps), agents or widgets, each chip with the count of what the search leaves.
enum LibraryFilter: String, CaseIterable, Identifiable {
    case all, app, agent, widget

    var id: String { rawValue }

    /// The counts each chip shows: what the search leaves of each kind, and all of them.
    static func counts(apps: Int, agents: Int, widgets: Int) -> [LibraryFilter: Int] {
        [.all: apps + agents + widgets, .app: apps, .agent: agents, .widget: widgets]
    }

    func shows(_ kind: LibraryFilter) -> Bool { self == .all || self == kind }

    /// Section titles are drawn only under All, where there is more than one kind to tell apart.
    var titled: Bool { self == .all }
}

/// An agent's state as a ring around its avatar on a screen (docs/panel.md#agent-state):
/// working while a turn runs, waiting while a turn waits on an approval or a question.
enum AgentRing: String, Equatable {
    case working, waiting
}

enum AgentRings {
    /// The `agents` field of `GET /api/pets/mood`: `<app>/<agent>` to `working` or `waiting`.
    /// An older Space without it, a malformed one, or a state this client does not know draws no ring.
    static func decode(_ data: Data) -> [String: AgentRing] {
        guard let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let agents = obj["agents"] as? [String: Any] else { return [:] }
        var out: [String: AgentRing] = [:]
        for (key, value) in agents {
            if let s = value as? String, let ring = AgentRing(rawValue: s) { out[key] = ring }
        }
        return out
    }

    /// The ring of a tile: only a local agent has one (the map is this Space's own runs); a
    /// peer's agent, an app or a widget has none.
    static func ring(for entry: CatalogueEntry, in states: [String: AgentRing]) -> AgentRing? {
        guard entry.kind == .agent, entry.peer == nil else { return nil }
        return states[entry.ref]
    }

    /// Whether a screen holds an agent the map could speak for: the poll runs only then.
    static func wanted(_ items: [String], catalogue: Catalogue?) -> Bool {
        guard let catalogue else { return false }
        return items.contains { key in
            guard key.hasPrefix("agent:") else { return false }
            return catalogue.agents.contains { $0.key == key && $0.peer == nil }
        }
    }

    /// The tile's accessible name with its state, as the panel says it.
    static func label(_ name: String, _ ring: AgentRing?) -> String {
        switch ring {
        case .working?: return String(format: String(localized: "%@, working"), name)
        case .waiting?: return String(format: String(localized: "%@, waiting for you"), name)
        case nil: return name
        }
    }
}
