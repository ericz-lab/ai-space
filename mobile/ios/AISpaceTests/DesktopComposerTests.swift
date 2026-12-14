import Foundation
import Testing
#if canImport(AISpace)
@testable import AISpace
#endif

struct DesktopComposerTests {
    @Test func plainTypingGoesAsKeys() {
        var c = DesktopComposer()
        #expect(c.insert("a") == [.typed("a")])
        #expect(c.deleteBackward() == [.backspace])
        #expect(c.insert("") == [])
        #expect(!c.isComposing)
    }

    @Test func pinyinCommitsOnceAsTextWithoutTheLatinKeys() {
        var c = DesktopComposer()
        c.setMarked("n")
        c.setMarked("ni")
        c.setMarked("ni h")
        #expect(c.isComposing)
        // The candidate picked replaces the marked text and goes once.
        #expect(c.insert("你好") == [.commit("你好")])
        #expect(!c.isComposing)
        // What follows is plain typing again.
        #expect(c.insert("x") == [.typed("x")])
    }

    @Test func acceptingTheMarkedTextCommitsItAsItStands() {
        var c = DesktopComposer()
        c.setMarked("かな")
        #expect(c.unmark() == [.commit("かな")])
        #expect(c.unmark() == [])
        #expect(c.marked == nil)
    }

    @Test func backspaceEditsTheCompositionFirst() {
        var c = DesktopComposer()
        c.setMarked("ab")
        #expect(c.deleteBackward() == [])
        #expect(c.marked == "a")
        #expect(c.deleteBackward() == [])
        #expect(!c.isComposing)
        #expect(c.deleteBackward() == [.backspace])
    }

    @Test func clearingTheMarkedTextEndsWithoutAResult() {
        var c = DesktopComposer()
        c.setMarked("zh")
        c.setMarked("")
        #expect(!c.isComposing)
        #expect(c.unmark() == [])
        c.setMarked("a")
        c.setMarked(nil)
        #expect(c.insert("b") == [.typed("b")])
    }
}
