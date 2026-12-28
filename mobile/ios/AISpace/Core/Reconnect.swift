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
    /// A desktop, inside the 30 s its host waits before it locks a screen it unlocked.
    static let desktop = Backoff([1, 2, 4, 8, 15])
    /// A shell whose connection broke.
    static let live = Backoff([0.3, 1, 2, 4, 8, 15])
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

/// Whether anybody is still at the other end of a connection. A dead one says nothing at all: after `ask`
/// seconds without a word a question is due, after `dead` seconds the connection is given up.
struct Silence {
    enum Verdict: Equatable { case fine, ask, dead }

    /// An app that slept has not listened: a look this much late says that it did.
    static let nap: TimeInterval = 3
    /// The answer to a question asked because something happened (the app is back, the network changed).
    static let probe: TimeInterval = 3

    let ask: TimeInterval
    let dead: TimeInterval
    private(set) var heard: TimeInterval
    private var asked: TimeInterval?
    private var deadline: TimeInterval
    private var looked: TimeInterval

    init(ask: TimeInterval, dead: TimeInterval, now: TimeInterval) {
        self.ask = ask
        self.dead = dead
        heard = now
        looked = now
        deadline = now + dead
    }

    mutating func hear(at now: TimeInterval) {
        heard = now
        asked = nil
        deadline = now + dead
    }

    /// Asks at once and waits a short time only: `ask` is what the caller does then.
    mutating func suspect(at now: TimeInterval) {
        looked = now
        asked = now
        deadline = now + Self.probe
    }

    /// One look, about every second.
    mutating func look(at now: TimeInterval) -> Verdict {
        defer { looked = now }
        if now - looked > Self.nap {
            suspect(at: now)
            return .ask
        }
        if now >= deadline { return .dead }
        guard now - (asked ?? heard) >= ask else { return .fine }
        asked = now
        return .ask
    }
}
