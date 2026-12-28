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
}
