import Foundation
import Testing
#if canImport(AISpace)
@testable import AISpace
#endif

struct ShellAddressTests {
    let space = URL(string: "https://space.example.com")!

    func at(_ path: String) -> String? { ShellAddress.fragment(of: URL(string: "https://space.example.com\(path)")!, space: space) }

    @Test func theShellIsAskedForAtItsOwnAddress() {
        // `/` gives this app's user agent the old panel.
        #expect(ShellAddress.url(space).absoluteString == "https://space.example.com/next")
        #expect(ShellAddress.url(space, "#/inbox").absoluteString == "https://space.example.com/next#/inbox")
        #expect(ShellAddress.isShell(URL(string: "https://space.example.com/next#/app/clock"), space: space))
        #expect(!ShellAddress.isShell(URL(string: "https://space.example.com/"), space: space))
        #expect(!ShellAddress.isShell(URL(string: "https://login.example.net/next"), space: space))
        #expect(!ShellAddress.isShell(nil, space: space))
    }

    @Test func addressesOfThePanelLeadIntoTheShell() {
        #expect(at("/") == "#/")
        #expect(at("") == "#/")
        #expect(at("/next") == "#/")
        #expect(at("/next#/tool/orders/12") == "#/tool/orders/12")
        #expect(at("/#order=12") == "#order=12")
        #expect(at("/#chat=a/b&text=two%20words") == "#chat=a/b&text=two%20words")
        #expect(at("/?page=orders&order=12") == "#page=orders&order=12")
        // The Space's sign-in, an app and the old panel are pages of their own.
        #expect(at("/?next=%2Fnext") == nil)
        #expect(at("/_space/apps/clock") == nil)
        #expect(at("/classic#screen=2") == nil)
        #expect(ShellAddress.fragment(of: URL(string: "https://clock.example.com/")!, space: space) == nil)
    }

    @Test func linksNameTheirPlace() {
        #expect(ShellAddress.app("david/ai-todo") == "#/app/david%2Fai-todo")
        #expect(ShellAddress.app(of: URL(string: "https://space.example.com/next#/app/david%2Fai-todo")) == "david/ai-todo")
        #expect(ShellAddress.app(of: URL(string: "https://space.example.com/next#/inbox")) == nil)
        #expect(ShellAddress.app(of: URL(string: "https://space.example.com/next")) == nil)
        #expect(ShellAddress.builtin("builtin:orders") == "#/tool/orders")
        #expect(ShellAddress.builtin("inbox") == "#/inbox")
        #expect(ShellAddress.builtin("settings") == "#/settings")
        #expect(ShellAddress.builtin("tasks") == "#/tool/tasks")
        #expect(ShellAddress.builtin("clock") == nil)
        #expect(ShellAddress.chat(agent: nil, text: nil) == "#/")
        #expect(ShellAddress.chat(agent: "a/b", text: "1 + 1 & 你") == "#chat=a%2Fb&text=1%20%2B%201%20%26%20%E4%BD%A0")
        #expect(ShellAddress.chat(agent: nil, text: "hi") == "#chat=&text=hi")
    }
}

struct ShellLinksTests {
    let space = URL(string: "https://space.example.com")!

    func route(_ url: String, inShell: Bool = true, main: Bool = true, tapped: Bool = true, newWindow: Bool = false,
               download: Bool = false, fromSpace: Bool = true) -> ShellLinks.Route {
        ShellLinks.route(NavigationRequest(url: URL(string: url)!, isMainFrame: main, isLinkActivation: tapped, opensNewWindow: newWindow,
                                           shouldDownload: download, fromConnectionPage: fromSpace),
                         inShell: inShell, hosts: SpaceHosts(space: space, domain: "example.com"), space: space)
    }

    @Test func theShellKeepsItsOwnDocument() {
        #expect(route("https://space.example.com/next", tapped: false) == .page)
        #expect(route("https://space.example.com/next#/all") == .page)
        // Its own "open in a new tab" stays in it, one swipe from where it was.
        #expect(route("https://space.example.com/next#/talk/7", newWindow: true) == .shell("#/talk/7"))
        #expect(route("https://space.example.com/#order=12", tapped: false) == .shell("#order=12"))
    }

    @Test func otherPagesOfTheSpaceOpenAsTabs() {
        #expect(route("https://space.example.com/_space/apps/clock", newWindow: true) == .tab)
        #expect(route("https://clock.example.com/", newWindow: true) == .tab)
        #expect(route("https://clock.example.com/") == .tab)
        #expect(route("https://space.example.com/classic#screen=2", tapped: false) == .tab)
        // An app's own frame inside the shell moves as it likes.
        #expect(route("https://clock.example.com/week", main: false) == .page)
        #expect(route("https://clock.example.com/export.csv", download: true) == .page)
    }

    @Test func aSignInOnItsWayStaysInTheView() {
        #expect(route("https://space.example.com/cdn-cgi/access/authorized?x=1", tapped: false) == .page)
        #expect(route("https://login.example.net/", tapped: false) == .page)
        #expect(route("https://space.example.com/?next=%2Fnext", tapped: false) == .page)
        // Elsewhere is Safari's, by the policy every page has.
        #expect(route("https://github.com/x", newWindow: true) == .page)
    }

    @Test func anAppsPageLeadsBackToTheShell() {
        #expect(route("https://space.example.com/#chat=a/b", inShell: false) == .shell("#chat=a/b"))
        #expect(route("https://space.example.com/", inShell: false, newWindow: true) == .shell("#/"))
        #expect(route("https://clock.example.com/week", inShell: false, newWindow: true) == .page)
    }

    @Test func theAppsOwnPartsOpenOnATapOnly() {
        #expect(route("aispace://spaces") == .native(.spaces))
        #expect(route("aispace://terminal", main: false) == .native(.terminal))
        #expect(route("aispace://spaces", tapped: false) == .page)
        #expect(route("aispace://nothing") == .page)
        #expect(route("aispace://restart") == .page)
        #expect(route("mailto:a@example.com") == .page)
    }
}

extension ShellLinksTests {
    @Test func theMicrophonesSwitchIsTheShellsPagesAlone() {
        // The page's button for it is a script's navigation, no link.
        #expect(route("aispace://microphone", tapped: false) == .microphone)
        #expect(route("aispace://microphone", main: false) == .page)
        #expect(route("aispace://microphone", fromSpace: false) == .page)
        #expect(route("aispace://microphone", inShell: false) == .page)
        // A widget's way to the Home Screen is the page's to ask for too; a row of one is not.
        #expect(route("aispace://widget?id=news/top", tapped: false) == .native(.widget(id: "news/top")))
        #expect(route("aispace://widget?id=news/top", main: false, tapped: false) == .page)
        #expect(route("aispace://widget?id=news/top", tapped: false, fromSpace: false) == .page)
        #expect(route("aispace://widget?id=news/top&row=ab", tapped: false) == .page)
    }
}

@MainActor
struct SpaceFrontsTests {
    let list = #"{"ok":true,"conversations":[],"machines":[]}"#

    /// Fronts over settings of their own, and those settings.
    func fronts() -> (SpaceFronts, UserDefaults) {
        let defaults = UserDefaults(suiteName: "fronts-\(UUID().uuidString)")!
        return (SpaceFronts(defaults: defaults), defaults)
    }

    @Test func theSpaceSaysWhichFrontItHas() async {
        let (fronts, defaults) = fronts()
        let new = UUID(), old = UUID()
        #expect(fronts.front(new) == nil)
        await fronts.ask(new) { path in
            #expect(path == "/api/conversations")
            #expect(fronts.asking == [new])
            return Data(list.utf8)
        }
        await fronts.ask(old) { _ in throw SpaceAPIError.http(404, "not found") }
        #expect(fronts.front(new) == .shell && fronts.front(old) == .classic)
        #expect(fronts.asking.isEmpty)
        // The next launch knows at once.
        #expect(SpaceFronts(defaults: defaults).front(old) == .classic)
        fronts.forget(old)
        #expect(SpaceFronts(defaults: defaults).front(old) == nil)
    }

    @Test func whatIsNoAnswerChangesNothing() async {
        let (fronts, _) = fronts()
        let id = UUID()
        await fronts.ask(id) { _ in throw SpaceAPIError.authenticationRequired }
        await fronts.ask(id) { _ in throw SpaceAPIError.http(502, "bad gateway") }
        await fronts.ask(id) { _ in Data("<html>".utf8) }
        #expect(fronts.front(id) == nil)
        await fronts.ask(id) { _ in throw SpaceAPIError.http(404, "") }
        await fronts.ask(id) { _ in throw URLError(.notConnectedToInternet) }
        #expect(fronts.front(id) == .classic)
    }

    @Test func anAppAtItsOwnAddressIsKnownByItsTicket() {
        #expect(ShellAddress.appHost(opening: URL(string: "https://todo-1f.apps.example.com/_space/package-session?ticket=x")) == "todo-1f.apps.example.com")
        #expect(ShellAddress.appHost(opening: URL(string: "https://login.example.com/")) == nil)
    }

    @Test func aSpaceUpdatedMeanwhileWaitsForAQuietMoment() async {
        let (fronts, _) = fronts()
        let id = UUID()
        await fronts.ask(id) { _ in throw SpaceAPIError.http(404, "") }
        await fronts.ask(id, mayChange: { false }) { _ in Data(list.utf8) }
        #expect(fronts.front(id) == .classic)
        await fronts.ask(id) { _ in Data(list.utf8) }
        #expect(fronts.front(id) == .shell)
    }
}
