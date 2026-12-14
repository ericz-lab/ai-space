import Foundation
import Testing
#if canImport(AISpace)
@testable import AISpace
#endif

@MainActor
struct InboxStoreTests {
    private let inboxJSON = #"{"ok":true,"items":[{"thread":"a","app":"todo","text":"one","unread":true},{"thread":"b","app":"todo","text":"two","unread":true}]}"#

    @Test func aSecondQuickActionIsSentAfterTheFirstInsteadOfDropped() async {
        var posted: [[String]] = []
        var reads = 0
        let store = InboxStore(
            api: SpaceAPI(base: URL(string: "https://space.example")!, cookies: { [] }),
            fetch: { _ in
                reads += 1
                return Data(inboxJSON.utf8)
            },
            post: { path, body in
                // The first change is slow, so the second tap arrives while it is saving.
                if posted.isEmpty { try await Task.sleep(nanoseconds: 50_000_000) }
                posted.append([path] + ((body["threads"] as? [String]) ?? []))
            })
        await store.refresh()
        reads = 0
        async let first: Void = store.mark("a", read: true)
        async let second: Void = store.mark("b", done: true)
        _ = await (first, second)
        #expect(posted.count == 2)
        #expect(Set(posted) == [["/api/inbox/mark", "a"], ["/api/inbox/mark", "b"]])
        // One read once both are in, not one per change racing the second.
        #expect(reads == 1)
        #expect(!store.isSaving && store.saveError == nil)
    }

    @Test func opensOnNewAndReadsTheQuietApps() async {
        var asked: [String] = []
        let store = InboxStore(
            api: SpaceAPI(base: URL(string: "https://space.example")!, cookies: { [] }),
            fetch: { path in
                asked.append(path)
                return Data(#"{"ok":true,"items":[],"summary":{"unread":0,"open":0},"quiet":["news"]}"#.utf8)
            },
            post: { _, _ in })
        #expect(store.filter == .focus)
        await store.refresh()
        #expect(asked == ["/api/inbox?filter=focus&limit=200"])
        #expect(store.quiet == ["news"])
        #expect(store.offersFocus)
    }

    @Test func anOlderSpaceListsEverythingInsteadOfAnError() async {
        var asked: [String] = []
        let store = InboxStore(
            api: SpaceAPI(base: URL(string: "https://space.example")!, cookies: { [] }),
            fetch: { path in
                asked.append(path)
                if path.contains("filter=focus") { throw SpaceAPIError.http(400, "filter must be one of all, unread, open, done") }
                return Data(inboxJSON.utf8)
            },
            post: { _, _ in })
        await store.refresh()
        #expect(asked == ["/api/inbox?filter=focus&limit=200", "/api/inbox?filter=all&limit=200"])
        #expect(store.error == nil)
        #expect(store.items.map(\.thread) == ["a", "b"])
        #expect(store.filter == .all)
        #expect(!store.offersFocus)
        // No `quiet` field: the Space has no such setting, so no control for it.
        #expect(store.quiet == nil)
        // The page does not ask for "New" again.
        asked = []
        await store.refresh()
        #expect(asked == ["/api/inbox?filter=all&limit=200"])
    }

    @Test func otherRefusalsStayErrors() async {
        let store = InboxStore(
            api: SpaceAPI(base: URL(string: "https://space.example")!, cookies: { [] }),
            fetch: { _ in throw SpaceAPIError.http(500, "broken") },
            post: { _, _ in })
        await store.refresh()
        #expect(store.error != nil)
        #expect(store.offersFocus && store.filter == .focus)
    }

    @Test func theThreadBeingReadStaysUnderNew() async {
        var answer = #"{"ok":true,"items":[{"thread":"a","app":"todo","text":"one","unread":true},{"thread":"b","app":"todo","text":"two","unread":true}]}"#
        let store = InboxStore(
            api: SpaceAPI(base: URL(string: "https://space.example")!, cookies: { [] }),
            fetch: { _ in Data(answer.utf8) },
            post: { _, _ in
                // Read now, so "New" no longer lists it.
                answer = #"{"ok":true,"items":[{"thread":"b","app":"todo","text":"two","unread":true}]}"#
            })
        await store.refresh()
        store.reading = "a"
        await store.mark("a", read: true)
        #expect(store.items.map(\.thread) == ["a", "b"])
        #expect(store.items.first?.unread == false)
        store.reading = nil
        await store.refresh()
        #expect(store.items.map(\.thread) == ["b"])
    }

    @Test func turnsAnAppQuietThenReads() async {
        var posted: [(String, [String: Any])] = []
        var quiet = "[]"
        var reads = 0
        let store = InboxStore(
            api: SpaceAPI(base: URL(string: "https://space.example")!, cookies: { [] }),
            fetch: { _ in
                reads += 1
                return Data(#"{"ok":true,"items":[],"summary":{"unread":\#(reads),"open":0},"quiet":\#(quiet)}"#.utf8)
            },
            post: { path, body in
                posted.append((path, body))
                quiet = (body["quiet"] as? Bool) == true ? #"["news"]"# : "[]"
            })
        await store.refresh()
        #expect(store.quiet == [])
        await store.setQuiet("news", true)
        #expect(posted.count == 1)
        #expect(posted.first?.0 == "/api/inbox/quiet")
        #expect(posted.first?.1["app"] as? String == "news")
        #expect(posted.first?.1["quiet"] as? Bool == true)
        // Read again after it, so the counts follow.
        #expect(reads == 2 && store.summary?.unread == 2)
        #expect(store.quiet == ["news"])
        await store.setQuiet("news", false)
        #expect(store.quiet == [])
    }

    @Test func anOlderSpaceLosesTheQuietControlsWithoutAnError() async {
        let store = InboxStore(
            api: SpaceAPI(base: URL(string: "https://space.example")!, cookies: { [] }),
            fetch: { _ in Data(#"{"ok":true,"items":[],"quiet":[]}"#.utf8) },
            post: { _, _ in throw SpaceAPIError.http(404, "Not Found") })
        await store.refresh()
        #expect(store.quiet == [])
        await store.setQuiet("news", true)
        #expect(store.saveError == nil)
    }
}
