import Foundation

/// A number the Space or a host sent, made whole for display or counting. `Int(_:)` of a Double
/// traps on NaN, an infinity or a value past `Int`'s range, and a server's JSON can carry such a
/// value (1e300 decodes as a Double); these never trap.
extension Int {
    /// The whole number nearest to `value` (or by `rule`), clamped to `Int`'s range; NaN is 0.
    init(host value: Double, _ rule: FloatingPointRoundingRule = .toNearestOrAwayFromZero) {
        guard value.isFinite else {
            self = value.isNaN ? 0 : (value > 0 ? Int.max : Int.min)
            return
        }
        let r = value.rounded(rule)
        // Int.max is not exactly representable as a Double: compare against 2^63.
        if r >= 9_223_372_036_854_775_808.0 { self = Int.max }
        else if r < -9_223_372_036_854_775_808.0 { self = Int.min }
        else { self = Int(r) }
    }
}

extension Double {
    /// Self when finite, else nil: a host's NaN or infinity is no figure at all.
    var finite: Double? { isFinite ? self : nil }
}
