import Foundation
import Testing
#if canImport(AISpace)
@testable import AISpace
#endif

/// The App Store's shapes and rules (Core/AppStoreModels.swift), against answers shaped as
/// src/space/packages/app-catalog.ts writes them.
struct AppStoreModelsTests {
    static func app(_ name: String, state: String, recommended: Bool = false, installed: String? = nil, source: String? = nil,
                    origin: String = "package", sourcePackage: Bool = true, latest: String? = "1.2.0", downloads: Int? = nil,
                    publisher: String = "Acme", needs: [String] = []) -> String {
        let release = latest.map { #"{"version":"\#($0)","tag":"v\#($0)","sourcePackage":\#(sourcePackage)}"# } ?? "null"
        let inst = installed.map { #"{"version":"\#($0)","origin":"\#(origin)","ref":null,"dev":false\#(source.map { #","source":"\#($0)""# } ?? "")}"# } ?? "null"
        return #"""
        {"name":"\#(name)","title":{"en":"\#(name.capitalized)","zh":"\#(name)中文"},"description":{"en":"About \#(name)"},"repo":"https://github.com/acme/\#(name)","license":"MIT",
         "recommended":\#(recommended),"needs":\#(needs.isEmpty ? "[]" : "[\"" + needs.joined(separator: "\",\"") + "\"]"),"online":[],"catalog":"https://ai-space.me/store/index.json",
         \#(downloads.map { #""downloads":\#($0),"# } ?? "")
         "publisher":{"id":"acme","name":"\#(publisher)","keyId":"0123456789abcdef0123","trusted":false},
         "latest":\#(release),"installed":\#(inst),"state":"\#(state)"}
        """#
    }

    static func view(_ apps: [String], git: Bool = true, sources: String = #"[{"url":"https://ai-space.me/store/index.json","ok":true,"fetchedAt":"2026-12-08T10:00:00.000Z","apps":3}]"#) -> Data {
        Data(#"{"ok":true,"sources":\#(sources),"apps":[\#(apps.joined(separator: ","))],"trusted":[],"git":\#(git)}"#.utf8)
    }

    static let three = view([
        app("notes", state: "available", downloads: 12),
        app("todo", state: "update", recommended: true, installed: "1.0.0", source: "modified"),
        app("spark", state: "installed", installed: "1.2.0", source: "pristine"),
    ])

    @Test func readsTheCatalogAndSkipsAMalformedApp() throws {
        let v = try Hub.decode(StoreView.self, from: Self.view([Self.app("notes", state: "available"), #"{"name":"broken"}"#, Self.app("x", state: "weird")]))
        #expect(v.apps.map(\.name) == ["notes"])
        #expect(v.git && v.sources.count == 1 && v.readAt != nil)
        #expect(v.apps[0].title.text("zh") == "notes中文" && v.apps[0].description.text("zh") == "About notes")
    }

    @Test func tabsListRecommendedFirstAndNarrowByEveryWord() throws {
        let v = try Hub.decode(StoreView.self, from: Self.three)
        #expect(StoreRules.tabApps(v.apps, .discover).map(\.name) == ["todo", "notes", "spark"])
        #expect(StoreRules.tabApps(v.apps, .installed).map(\.name) == ["todo", "spark"])
        #expect(StoreRules.tabApps(v.apps, .updates).map(\.name) == ["todo"])
        // The name, titles in every language, descriptions and the publisher; every word must be found.
        #expect(StoreRules.tabApps(v.apps, .discover, query: "acme notes").map(\.name) == ["notes"])
        #expect(StoreRules.tabApps(v.apps, .discover, query: "spark中文").map(\.name) == ["spark"])
        #expect(StoreRules.tabApps(v.apps, .discover, query: "about nothing").isEmpty)
        #expect(v.updates.map(\.name) == ["todo"])
        #expect(StoreRules.canSelect(v, tab: .discover) && !StoreRules.canSelect(v, tab: .installed))
    }

    @Test func downloadCountsReadAsTheStoreWritesThem() {
        #expect(StoreRules.downloadsText(nil) == nil && StoreRules.downloadsText(0) == nil)
        #expect(StoreRules.downloadsText(1, lang: "en") == "1 download")
        #expect(StoreRules.downloadsText(1, lang: "zh") == "1 次下载")
        #expect(StoreRules.downloadsText(1234, lang: "en") == "1,234 downloads")
        #expect(StoreRules.downloadsText(12_345, lang: "en") == "12.3K downloads")
        #expect(StoreRules.downloadsText(12_345, lang: "zh") == "1.2万 次下载")
    }

    @Test func aCardsButtonFollowsTheState() throws {
        let v = try Hub.decode(StoreView.self, from: Self.view([
            Self.app("a", state: "available"), Self.app("b", state: "update", installed: "1.0.0"), Self.app("c", state: "installed", installed: "1.2.0"),
            Self.app("d", state: "unreleased", latest: nil), Self.app("e", state: "legacy"),
        ]))
        let b = v.apps.map { StoreRules.cardButton($0, git: true, canOpen: true) }
        #expect(b == [.install, .upgrade, .open, .fromSource, .legacy])
        #expect(StoreRules.cardButton(v.apps[2], git: true, canOpen: false) == .installed)
        #expect(StoreRules.cardButton(v.apps[3], git: false, canOpen: false) == .unreleased)
    }

    @Test func theDetailsOfferEveryChangeTheAppCanTake() throws {
        let v = try Hub.decode(StoreView.self, from: Self.view([
            Self.app("a", state: "available"),
            Self.app("b", state: "update", installed: "1.0.0", source: "modified"),
            Self.app("c", state: "installed", installed: "1.2.0", source: "own", origin: "source"),
            Self.app("d", state: "unreleased", latest: nil),
            Self.app("e", state: "installed", installed: "1.2.0"),
        ]))
        #expect(StoreRules.actions(v.apps[0], git: true) == [.install, .fromSource])
        #expect(StoreRules.actions(v.apps[0], git: false) == [.install])
        #expect(StoreRules.actions(v.apps[1], git: true) == [.upgrade, .replaceUpgrade, .fromSource, .rebuild, .remove])
        // Built from source already: no second "from source"; its copy can be rebuilt.
        #expect(StoreRules.actions(v.apps[2], git: true) == [.rebuild, .remove])
        #expect(StoreRules.actions(v.apps[3], git: true) == [.fromSource])
        // Installed without a copy to change: nothing to rebuild.
        #expect(StoreRules.actions(v.apps[4], git: false) == [.remove])
        #expect(StoreRules.offersWithSource(v.apps[0]) && !StoreRules.offersWithSource(v.apps[1]))
    }

    @Test func theFirstUseCardCountsWhatASpaceWithoutCatalogAppsCouldInstall() throws {
        let fresh = try Hub.decode(StoreView.self, from: Self.view([Self.app("a", state: "available"), Self.app("b", state: "available"), Self.app("c", state: "unreleased", latest: nil)]))
        #expect(StoreRules.welcomeOffers(fresh) == 2)
        #expect(StoreRules.welcomeOffers(try Hub.decode(StoreView.self, from: Self.three)) == 0)
        #expect(StoreRules.welcomeOffers(try Hub.decode(StoreView.self, from: Self.view([Self.app("a", state: "available"), Self.app("e", state: "legacy")]))) == 0)
        #expect(StoreRules.welcomeOffers(nil) == 0)
    }

    @Test func progressAndRequests() throws {
        let p = try Hub.rows(StoreProgress.self, "progress", from: Data(#"{"ok":true,"progress":[{"app":"notes","kind":"install","stage":"download","received":524288,"total":2097152,"since":"x"},{"app":"todo","kind":"upgrade","stage":"build","since":"x"}]}"#.utf8))
        #expect(p[0].fraction == 0.25 && p[1].fraction == nil)
        #expect(StoreRules.megabytes(524_288) == "0.5 MB" && StoreRules.megabytes(20_971_520) == "20 MB")
        #expect(StoreRequest(withSource: true).body as NSDictionary == ["withSource": true])
        #expect(StoreRequest.source.body as NSDictionary == ["from": "source"])
        #expect(StoreRequest(replaceSource: true, trust: true).body as NSDictionary == ["replaceSource": true, "trust": true])
        let refusal = StoreAnswer.read(Data(#"{"ok":false,"error":"not trusted","code":"trust-required","publisher":{"name":"Acme","keyId":"k"}}"#.utf8), status: 409)
        #expect(refusal.code == "trust-required" && refusal.publisher?.name == "Acme")
        #expect(StoreAnswer.read(Data("<html>".utf8), status: 502) == StoreAnswer(ok: false, error: "HTTP 502"))
    }

    @Test func aNewAppsNameAndALinkApp() {
        #expect(NewAppRules.validName("reading-list") && NewAppRules.validName("a.b_c-1"))
        #expect(!NewAppRules.validName("") && !NewAppRules.validName("-x") && !NewAppRules.validName("Big") && !NewAppRules.validName(String(repeating: "a", count: 65)))
        #expect(NewAppRules.slug("Reading List!") == "reading-list")
        #expect(NewAppRules.slug("  Café  Notes ") == "cafe-notes")
        #expect(NewAppRules.slug("阅读清单") == "")
        #expect(NewAppRules.validLink(" https://github.com/you/app ") && !NewAppRules.validLink("github.com/you/app"))
        #expect(NewAppRules.ask(name: "books", what: "Keep books", lang: "en").hasPrefix("Build the app books, made from the template in app-src/books/"))
        #expect(NewAppRules.ask(name: "books", what: "记书", lang: "zh").contains("它要做的是：记书"))
    }

    @Test func aTilesUninstallGoesWhereTheAppLives() {
        func entry(_ ref: String, peer: String? = nil, connection: String? = nil) -> CatalogueEntry {
            CatalogueEntry(kind: .app, ref: ref, title: "Notes", peer: peer, reach: .up,
                           app: AppFacts(name: "notes", port: 7001, manifestOnly: false, connection: connection))
        }
        #expect(AppRemoval.of(entry("notes"))?.path == "/api/apps/notes")
        #expect(AppRemoval.of(entry("notes"))?.packagePath == "/api/panel/packages/apps/notes")
        let peer = AppRemoval.of(entry("mac/notes", peer: "mac"))
        #expect(peer?.path == "/api/peers/mac/apps/notes" && peer?.packagePath == nil)
        // Shared by a connected Space: used here, never managed.
        #expect(AppRemoval.of(entry("seoul/notes", peer: "seoul", connection: "c1")) == nil)
        #expect(AppRemoval.of(Catalogue().builtinTile("store")) == nil)
        #expect(AppRemoval.isPackageRefusal(409, "use the package lifecycle API to uninstall this application"))
        #expect(!AppRemoval.isPackageRefusal(409, "has 1 task run(s) in flight"))
        // The catalogue keeps what the dialog says.
        let decoded = Catalogue.entry(CatalogApp(id: "mac/notes", name: "notes", peer: "mac", title: "Notes", manifestOnly: true, service: .init(port: 7001), connection: nil))
        #expect(decoded.app == AppFacts(name: "notes", port: 7001, manifestOnly: true, connection: nil))
    }
}
