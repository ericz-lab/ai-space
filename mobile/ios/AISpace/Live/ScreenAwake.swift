import UIKit

/// The one place that keeps the phone's screen on, for as long as somebody holds it.
@MainActor
enum ScreenAwake {
    private static var rule = AwakeRule()

    static func set(_ on: Bool, for who: AwakeRule.Holder) {
        rule.set(on, who)
        UIApplication.shared.isIdleTimerDisabled = rule.isAwake
    }
}
