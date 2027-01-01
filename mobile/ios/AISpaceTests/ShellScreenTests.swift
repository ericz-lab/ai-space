// The model over its web views: UIKit, so in the Simulator only.
#if canImport(AISpace) && canImport(UIKit)
import Testing
import UIKit
import WebKit
@testable import AISpace

@MainActor
struct ShellScreenTests {
    /// A model with one saved Space whose main screen is `front`, over files and settings of its own.
    func model(_ front: SpaceFront) async -> (AppModel, Connection) {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        let store = ConnectionStore(fileURL: directory.appendingPathComponent("connections.json"))
        let space = store.add(name: "Space", url: URL(string: "https://space.invalid")!)
        let fronts = SpaceFronts(defaults: UserDefaults(suiteName: "fronts-\(UUID().uuidString)")!)
        await fronts.ask(space.id) { _ in
            guard front == .shell else { throw SpaceAPIError.http(404, "") }
            return Data(#"{"ok":true,"conversations":[]}"#.utf8)
        }
        return (AppModel(store: store, screens: ScreenStore(fileURL: directory.appendingPathComponent("screens.json")), fronts: fronts), space)
    }

    @Test func linksGoToThePlaceInTheShell() async {
        let (model, space) = await model(.shell)
        defer { model.remove(space.id) }
        func place(_ link: DeepLink) -> String? {
            model.handle(link)
            return model.shell(for: space).pendingPlace
        }
        #expect(place(.inbox) == "#/inbox")
        #expect(place(.open(app: "orders")) == "#/tool/orders")
        #expect(place(.chat(agent: "a/b", text: "hi")) == "#chat=a%2Fb&text=hi")
        // Nothing of the launcher's comes up beside it.
        #expect(model.hubPage == nil && !model.showingSettings && !model.showingWebPanel)
        // The page an app tab, a screenshot or a share leads to, when it is one of the shell's.
        model.open(URL(string: "https://space.invalid/#order=3")!, title: "Order", in: space)
        #expect(model.page == nil && model.shell(for: space).pendingPlace == "#order=3")
    }

    @Test func theAppsOwnPartsComeUpOverTheShell() async {
        let (model, space) = await model(.shell)
        defer { model.remove(space.id) }
        model.handle(.spaces)
        #expect(model.showingSpaces && !model.showingSettings)
        // One at a time: the terminal waits for the sheet to go.
        model.handle(.terminal)
        #expect(!model.showingSpaces && model.hubPage == nil)
        model.spacesClosed()
        #expect(model.hubPage == .terminal)
        model.spacesClosed()
        #expect(model.hubPage == .terminal)
    }

    @Test func anAppTabReturnsToTheShellAsItWasLeft() async throws {
        let (model, space) = await model(.shell)
        defer { model.remove(space.id) }
        let shell = model.shell(for: space)
        model.open(space.url.appendingPathComponent("_space/apps/clock"), title: "Clock", in: space)
        #expect(model.page != nil)
        model.returnToSpace()
        #expect(model.page == nil && model.appTabs.count == 1)
        #expect(model.shell(for: space) === shell)
        #expect(shell.isShell && shell.home == URL(string: "https://space.invalid/next"))
    }

    @Test(.timeLimit(.minutes(1))) func aWindowThePagesScriptOpensIsAnAppTab() async throws {
        let (model, space) = await model(.shell)
        defer { model.remove(space.id) }
        let web = model.shell(for: space).webView
        web.loadHTMLString("<p id='here'>shell</p>", baseURL: URL(string: "https://space.invalid/next"))
        for _ in 0..<100 where model.page == nil {
            // The shell's own "open in a new tab" (Shell.tsx `newTab`).
            _ = try? await web.evaluateJavaScript("document.getElementById('here') && window.open('/_space/apps/clock', '_blank', 'noopener,noreferrer'); 1")
            try await Task.sleep(for: .milliseconds(50))
        }
        #expect(model.page?.session.home.path == "/_space/apps/clock")
        #expect(try await web.evaluateJavaScript("document.getElementById('here').textContent") as? String == "shell")
    }

    @Test func anOlderSpaceKeepsTheLauncher() async {
        let (model, space) = await model(.classic)
        defer { model.remove(space.id) }
        #expect(!model.showsShell(space))
        model.handle(.inbox)
        #expect(model.hubPage == .inbox)
        model.handle(.spaces)
        #expect(model.showingSettings && !model.showingSpaces)
    }

    @Test func theBarsFollowThePagesColour() {
        #expect(ShellGround(rgb: 0x171717).isDark)
        #expect(ShellGround(rgb: 0).isDark && !ShellGround(rgb: 0xFFFFFF).isDark)
        #expect(!ShellGround(rgb: 0xF5F2E6).isDark)
    }

    @Test(.timeLimit(.minutes(1))) func aTabThatWouldLoseSomethingObjects() async throws {
        let (model, space) = await model(.shell)
        defer { model.remove(space.id) }
        model.open(URL(string: "https://space.invalid/_space/apps/clock")!, title: "Clock", in: space)
        let session = try #require(model.page?.session)
        func loaded(_ html: String) async throws {
            session.webView.loadHTMLString("<p id='here'></p>" + html, baseURL: URL(string: "https://space.invalid/_space/apps/clock"))
            for _ in 0..<100 where (try? await session.webView.evaluateJavaScript("!!document.getElementById('here')")) as? Bool != true || session.isLoading {
                try await Task.sleep(for: .milliseconds(50))
            }
        }
        try await loaded("")
        #expect(await session.objectsToLeaving() == false)
        try await loaded("<script>onbeforeunload = () => 'unsaved'</script>")
        #expect(await session.objectsToLeaving())
    }
}
#endif
