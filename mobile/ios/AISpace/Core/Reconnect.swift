import Foundation

/// The waits between two tries of the same thing, the last one again and again: nothing the app shows
/// as failed stays failed by itself.
struct Backoff: Equatable {
    let waits: [TimeInterval]
    private(set) var tries = 0

    init(_ waits: [TimeInterval]) { self.waits = waits }

    /// How long to wait before the next try.
    mutating func next() -> TimeInterval {
        defer { tries += 1 }
        return waits[min(tries, waits.count - 1)]
    }

    mutating func reset() { tries = 0 }

    /// Whether a page that is there is the Space's, asked again.
    static let check = Backoff([1, 2, 4, 8, 15])
    /// A page that failed, while somebody looks at it.
    static let page = Backoff([3, 5, 10, 20, 30])
}

/// The network the phone has now, as far as it matters to a connection that was made over the last one.
struct NetworkPath: Equatable {
    var isOnline: Bool
    /// The interfaces and gateways it goes by: Wi-Fi at home, a hotel's, the mobile network.
    var way: String
}

enum NetworkChange: Equatable {
    case lost, back
    /// Another way out than before, with no gap between: what was open over the old one is likely dead, and nobody says so.
    case moved
}

/// iOS reports a path again and again without anything having changed; only a change is worth acting on.
struct NetworkRule {
    private var last: NetworkPath?

    /// The first reading says what is, not that it changed.
    mutating func read(_ path: NetworkPath) -> NetworkChange? {
        defer { last = path }
        guard let last else { return nil }
        if last.isOnline != path.isOnline { return path.isOnline ? .back : .lost }
        return path.isOnline && last.way != path.way ? .moved : nil
    }
}
