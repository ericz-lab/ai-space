import Foundation
import Testing
#if canImport(AISpace)
@testable import AISpace
#endif

struct DesktopRulesTests {
    @Test func picturesCutShortAreNotComplete() {
        let png: [UInt8] = [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A] + [UInt8](repeating: 7, count: 40)
            + [0, 0, 0, 0, 0x49, 0x45, 0x4E, 0x44, 0xAE, 0x42, 0x60, 0x82]
        #expect(PictureBytes.isComplete(Data(png)))
        #expect(!PictureBytes.isComplete(Data(png.prefix(30))))
        let jpeg: [UInt8] = [0xFF, 0xD8, 0xFF, 0xE0] + [UInt8](repeating: 1, count: 40) + [0xFF, 0xD9]
        #expect(PictureBytes.isComplete(Data(jpeg)))
        #expect(PictureBytes.isComplete(Data(jpeg + [0, 0])))
        #expect(!PictureBytes.isComplete(Data(jpeg.prefix(20))))
        #expect(PictureBytes.isComplete(Data("GIF89a....;".utf8)))
        #expect(!PictureBytes.isComplete(Data("GIF89a....".utf8)))
        var webp = Array("RIFF".utf8) + [20, 0, 0, 0] + Array("WEBP".utf8) + [UInt8](repeating: 0, count: 16)
        #expect(PictureBytes.isComplete(Data(webp)))
        webp.removeLast(4)
        #expect(!PictureBytes.isComplete(Data(webp)))
        #expect(PictureBytes.isComplete(Data("<svg xmlns='http://www.w3.org/2000/svg'/>".utf8)))
    }

    @Test func openTabShortcutsRespectLimitAndSelection() {
        #expect(OpenTabLayout.visible([], selected: nil).isEmpty)
        #expect(OpenTabLayout.visible(["a"], selected: "a") == ["a"])
        let ids = ["a", "b", "c", "d", "e", "f", "g"]
        #expect(OpenTabLayout.visible(Array(ids.prefix(5)), selected: "e") == Array(ids.prefix(5)))
        #expect(OpenTabLayout.visible(ids, selected: nil) == Array(ids.prefix(5)))
        #expect(OpenTabLayout.visible(ids, selected: "g") == ["a", "b", "c", "d", "g"])
        // Closing the selected page fills the fifth slot from the remaining open pages.
        #expect(OpenTabLayout.visible(Array(ids.dropLast()), selected: "g") == Array(ids.prefix(5)))
        #expect(OpenTabLayout.visible([], selected: "closed").isEmpty)
    }

    @Test func connectionMenuMarksTheSpaceOnScreen() {
        let mac = Connection(name: "This Mac", url: URL(string: "http://127.0.0.1:8700/")!, isDefault: true)
        let hub = Connection(name: "space", url: URL(string: "https://space.example/")!)
        #expect(ConnectionMenu.entries([mac, hub], current: hub.id) == [
            .init(id: mac.id, name: "This Mac", current: false),
            .init(id: hub.id, name: "space", current: true),
        ])
        #expect(ConnectionMenu.entries([mac, hub], current: nil).allSatisfy { !$0.current })
        #expect(ConnectionMenu.entries([], current: mac.id).isEmpty)
    }

    func item(_ thread: String, _ lastAt: String, unread: Bool = true, done: Bool = false) -> InboxItem {
        InboxItem(thread: thread, app: "todo", level: "info", title: nil, text: "x", url: nil, count: 1, lastAt: lastAt, unread: unread, done: done)
    }

    @Test func firstLookOnlyRecords() {
        var seen = InboxSeen()
        #expect(seen.fresh([item("a", "1"), item("b", "1")]).isEmpty)
        #expect(seen.fresh([item("a", "1"), item("b", "2"), item("c", "1"), item("d", "1", unread: false)]).map(\.thread) == ["b", "c"])
        #expect(seen.fresh([item("a", "1"), item("b", "2")]).isEmpty)
    }

    let space = URL(string: "https://space.example.com/")!

    func app(_ name: String, _ url: String) -> AppInfo {
        AppInfo(id: name, name: name, title: name, url: url)
    }

    @Test func linksFindTheirApp() {
        let apps = [app("todo", "https://todo.example.com/?lang={lang}"), app("notes", "/apps/notes/"), app("none", "")]
        #expect(AppRoutes.app(for: URL(string: "https://todo.example.com/task/3")!, in: apps, space: space)?.name == "todo")
        #expect(AppRoutes.app(for: URL(string: "https://space.example.com/apps/notes/x")!, in: apps, space: space)?.name == "notes")
        #expect(AppRoutes.app(for: URL(string: "https://space.example.com/settings")!, in: apps, space: space) == nil)
        #expect(AppRoutes.app(for: URL(string: "https://github.com/x")!, in: apps, space: space) == nil)
        #expect(apps[0].pageURL(space: space, lang: "zh")?.absoluteString == "https://todo.example.com/?lang=zh")
    }

    @Test func pagesTakeTheThemeAccent() {
        let themed = app("todo", "https://todo.example.com/?lang={lang}&accent={accent}")
        #expect(PagePlaceholders.accent(light: 0x2563EB, dark: 0x3B82F6) == "2563eb.3b82f6")
        #expect(themed.pageURL(space: space, lang: "zh", accent: "2563eb.3b82f6")?.absoluteString == "https://todo.example.com/?lang=zh&accent=2563eb.3b82f6")
        // No theme yet: an empty value, which the page ignores, and never a literal brace in the URL.
        #expect(themed.pageURL(space: space, lang: "en", accent: "")?.absoluteString == "https://todo.example.com/?lang=en&accent=")
        #expect(PagePlaceholders.fill("/x?accent=%7Baccent%7D&lang=%7Blang%7D", lang: "en", accent: "8b5cf6.8b5cf6") == "/x?accent=8b5cf6.8b5cf6&lang=en")
    }

    @Test func deepLinksNeverSend() {
        #expect(DeepLink(URL(string: "aispace://chat?agent=ai-todo/planner&text=hi")!) == .chat(agent: "ai-todo/planner", text: "hi"))
        // A link's text joins an unsent draft rather than replacing it (src/web/panel-link.ts `withDraft`).
        #expect(DeepLink.draft("", adding: "hi") == "hi" && DeepLink.draft("  ", adding: "hi") == "hi")
        #expect(DeepLink.draft("half a thought", adding: "hi") == "half a thought\n\nhi")
        #expect(DeepLink(URL(string: "aispace://chat")!) == .chat(agent: nil, text: nil))
        #expect(DeepLink(URL(string: "aispace://open?app=ai-todo")!) == .open(app: "ai-todo"))
        #expect(DeepLink(URL(string: "aispace://open")!) == nil)
        #expect(DeepLink(URL(string: "aispace://inbox")!) == .inbox)
        #expect(DeepLink(URL(string: "aispace://spaces")!) == .spaces)
        #expect(DeepLink(URL(string: "aispace://terminal")!) == .terminal)
        #expect(DeepLink(URL(string: "aispace://desktop")!) == .desktop)
        #expect(DeepLink(URL(string: "aispace://run?cmd=rm")!) == nil)
        #expect(DeepLink(URL(string: "https://chat")!) == nil)
    }

    @Test func cookiesFollowDomainPathAndSecurity() {
        func cookie(_ name: String, domain: String, path: String = "/", secure: Bool = false, expires: Date? = nil) -> HTTPCookie {
            var p: [HTTPCookiePropertyKey: Any] = [.name: name, .value: "v", .domain: domain, .path: path]
            if secure { p[.secure] = "TRUE" }
            if let expires { p[.expires] = expires }
            return HTTPCookie(properties: p)!
        }
        let all = [
            cookie("host", domain: "space.example.com"),
            cookie("wide", domain: ".example.com"),
            cookie("other", domain: "todo.example.com"),
            cookie("api", domain: "space.example.com", path: "/api"),
            cookie("old", domain: "space.example.com", expires: Date(timeIntervalSinceNow: -60)),
            cookie("tls", domain: "space.example.com", secure: true),
        ]
        let names = { (url: String) in Set(Cookies.matching(all, for: URL(string: url)!).map(\.name)) }
        #expect(names("https://space.example.com/api/apps") == ["host", "wide", "api", "tls"])
        #expect(names("https://space.example.com/") == ["host", "wide", "tls"])
        #expect(names("http://space.example.com/apix") == ["host", "wide"])
        #expect(names("https://example.com/") == ["wide"])
    }

    @Test func responsesMapToErrors() throws {
        let base = URL(string: "https://space.example.com/")!
        func response(_ status: Int, _ url: String = "https://space.example.com/api/apps") -> HTTPURLResponse {
            HTTPURLResponse(url: URL(string: url)!, statusCode: status, httpVersion: nil, headerFields: nil)!
        }
        try SpaceAPI.check(response(200), data: Data(), expected: base)
        #expect(throws: SpaceAPIError.authenticationRequired) { try SpaceAPI.check(response(302), data: Data(), expected: base) }
        #expect(throws: SpaceAPIError.authenticationRequired) { try SpaceAPI.check(response(403), data: Data(), expected: base) }
        #expect(throws: SpaceAPIError.authenticationRequired) {
            try SpaceAPI.check(response(200, "https://team.cloudflareaccess.com/login"), data: Data(), expected: base)
        }
        #expect(throws: SpaceAPIError.http(400, "bad agent")) {
            try SpaceAPI.check(response(400), data: Data(#"{"ok":false,"error":"bad agent"}"#.utf8), expected: base)
        }
    }

    @Test func manifestTextFollowsTheLanguage() {
        let i18n: I18n = ["zh": LocalizedText(title: "待办", description: nil), "ja-JP": LocalizedText(title: "やること", description: nil)]
        #expect(Lang.pick("Todo", i18n, \.title, lang: "zh") == "待办")
        #expect(Lang.pick("Todo", i18n, \.title, lang: "ja") == "やること")
        #expect(Lang.pick("Todo", i18n, \.title, lang: "en") == "Todo")
        #expect(Lang.pick("Todo", nil, \.title, lang: "zh") == "Todo")
    }
}
