import Foundation
import Testing
#if canImport(AISpace)
@testable import AISpace
#endif

struct ShellGroundTests {
    @Test func theGroundIsKeptForEachSpaceUntilItGoes() {
        let defaults = UserDefaults(suiteName: "ground-\(UUID().uuidString)")!
        let a = UUID(), b = UUID()
        #expect(ShellGround.kept(a, in: defaults) == nil)
        ShellGround(rgb: 0x101010).keep(a, in: defaults)
        ShellGround(rgb: 0xFAF6F0).keep(b, in: defaults)
        #expect(ShellGround.kept(a, in: defaults)?.isDark == true)
        #expect(ShellGround.kept(b, in: defaults) == ShellGround(rgb: 0xFAF6F0))
        ShellGround.forget(a, in: defaults)
        #expect(ShellGround.kept(a, in: defaults) == nil && ShellGround.kept(b, in: defaults) != nil)
    }

    @Test func lightAndDarkAreToldByTheColour() {
        for dark: UInt32 in [0x000000, 0x101010, 0x211A15, 0x171717] { #expect(ShellGround(rgb: dark).isDark) }
        for light: UInt32 in [0xFFFFFF, 0xF7F7F7, 0xFAF6F0] { #expect(!ShellGround(rgb: light).isDark) }
    }

    @Test func thePageIsToldOfTheMicrophone() {
        #expect(ShellPage.microphoneScript(denied: true) == #"document.documentElement?.setAttribute("data-client-mic", "denied")"#)
        #expect(ShellPage.microphoneScript(denied: false).contains(#""ok""#))
        #expect(ShellPage.widgetsScript == #"document.documentElement?.setAttribute("data-client-widgets", "1")"#)
    }
}

struct LentOriginsTests {
    let space = URL(string: "https://space.example.com")!
    let entry = "https://space.example.com/_space/connections/c1/apps/ai.todo_list?frame=1&lang=zh"
    let ticket = "https://ai-todo-list-0123456789abcdef.apps.other.net/_space/package-session?ticket=x"
    let page = URL(string: "https://ai-todo-list-0123456789abcdef.apps.other.net/week")!

    private func heard(_ steps: [(url: String, byShell: Bool)], after: TimeInterval = 1) -> LentOrigins {
        var lent = LentOrigins()
        for (i, step) in steps.enumerated() { lent.hear(URL(string: step.url)!, byShell: step.byShell, space: space, at: 100 + Double(i) * after) }
        return lent
    }

    @Test func anAppTheShellOpenedThroughItsTicketIsKnown() {
        let lent = heard([(entry, true), (ticket, true)])
        #expect(lent.contains(page))
        // That origin and no other.
        for other in ["https://apps.other.net/", "https://x.ai-todo-list-0123456789abcdef.apps.other.net/", "http://ai-todo-list-0123456789abcdef.apps.other.net/",
                      "https://ai-todo-list-0123456789abcdef.apps.other.net:8443/", "https://space.example.com/"] {
            #expect(!lent.contains(URL(string: other)!), "\(other)")
        }
        // The Space's own apps the same way, and another port is another origin.
        let own = heard([("https://space.example.com/_space/apps/clock?frame=1", true), ("https://clock-0123456789abcdef.lan.example.net:8443/_space/package-session?ticket=x", true)])
        #expect(own.contains(URL(string: "https://clock-0123456789abcdef.lan.example.net:8443/")!))
        #expect(!own.contains(URL(string: "https://clock-0123456789abcdef.lan.example.net/")!))
    }

    @Test func aFrameCannotMakeItselfKnown() {
        // The app in a frame, or what it frames, goes to such an address by itself.
        #expect(!heard([(ticket, false)]).contains(page))
        #expect(!heard([(entry, true), (ticket, false)]).contains(page))
        #expect(!heard([(entry, false), (ticket, true)]).contains(page))
        // A page of another site in the shell, which sends its frame on: WebKit counts that as the shell's.
        #expect(!heard([(ticket, true)]).contains(page))
        #expect(!heard([("https://evil.example.net/card", true), (ticket, true)]).contains(page))
        #expect(!heard([(ticket, true), (entry, true)]).contains(page))
        // Another Space's entry is none of this one's.
        #expect(!heard([("https://other.net/_space/apps/ai.todo_list", true), (ticket, true)]).contains(page))
    }

    @Test func oneEntryIsAnsweredByOneTicketOfItsAppInTime() {
        let evil = "https://ai-todo-list-fedcba9876543210.evil.net/_space/package-session?ticket=x"
        let lent = heard([(entry, true), (ticket, true), (evil, true)])
        #expect(lent.contains(page) && !lent.contains(URL(string: evil)!))
        #expect(!heard([(entry, true), ("https://clock-0123456789abcdef.apps.other.net/_space/package-session?ticket=x", true)]).contains(URL(string: "https://clock-0123456789abcdef.apps.other.net/")!))
        #expect(!heard([(entry, true), (ticket, true)], after: LentOrigins.patience + 1).contains(page))
    }

    @Test func onlyATicketsOwnAddressCounts() {
        let host = "ai-todo-list-0123456789abcdef.apps.other.net"
        for odd in ["http://\(host)/_space/package-session?ticket=x", "https://\(host)/_space/package-session", "https://\(host)/_space/package-session?ticket=",
                    "https://\(host)/_space/package-session?ticket=x&next=/", "https://\(host)/_space/package-session?ticket=x#y", "https://\(host)/?ticket=x",
                    "https://u:p@\(host)/_space/package-session?ticket=x", "https://ai-todo-list.apps.other.net/_space/package-session?ticket=x",
                    "https://ai-todo-list-0123456789abcdef/_space/package-session?ticket=x"] {
            let lent = heard([(entry, true), (odd, true)])
            #expect(!lent.contains(URL(string: odd)!) && !lent.contains(page), "\(odd)")
        }
    }
}

@MainActor
struct LeavingTests {
    @Test func thePagesWordDecides() async {
        #expect(await Leaving.objects { $0(true) })
        #expect(await Leaving.objects { $0(false) } == false)
    }

    @Test func aPageThatHangsIsLeft() async {
        var late: (@MainActor (Bool) -> Void)?
        #expect(await Leaving.objects(within: 0.05) { late = $0 } == false)
        // An answer after that is nobody's.
        late?(true)
    }
}

struct AwakeRuleTests {
    @Test func theScreenStaysOnWhileAnybodyHoldsIt() {
        var rule = AwakeRule()
        let one = AwakeRule.Holder.shellMicrophone(UUID()), two = AwakeRule.Holder.shellMicrophone(UUID())
        #expect(!rule.isAwake)
        rule.set(true, one)
        rule.set(true, one)
        rule.set(true, .desktop)
        rule.set(false, one)
        rule.set(false, two)
        #expect(rule.isAwake)
        rule.set(false, .desktop)
        #expect(!rule.isAwake)
    }
}
