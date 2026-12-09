import Foundation
import Testing
#if canImport(AISpace)
@testable import AISpace
#endif

/// The App Store's store and dialogs against scripted answers of the Space.
@MainActor
struct AppStoreStoreTests {
    let api = SpaceAPI(base: URL(string: "https://space.example")!, cookies: { [] })

    final class Script {
        var reads: [String] = []
        var sent: [(method: String, path: String, body: [String: Any])] = []
        var answers: [String: [(Int, String)]] = [:]
        var progress = #"{"ok":true,"progress":[]}"#

        func answer(_ path: String) -> (Int, String) {
            if var queue = answers[path], !queue.isEmpty {
                let a = queue.removeFirst()
                answers[path] = queue
                return a
            }
            return (200, #"{"ok":true}"#)
        }
    }

    func store(_ s: Script) -> AppStoreStore {
        AppStoreStore(api: api,
                      fetch: { path in
                          s.reads.append(path)
                          if path == "/api/app-catalog/progress" { return Data(s.progress.utf8) }
                          return AppStoreModelsTests.three
                      },
                      send: { method, path, body in
                          s.sent.append((method, path, body))
                          let a = s.answer(path)
                          return (a.0, Data(a.1.utf8))
                      },
                      sleep: { _ in await Task.yield() })
    }

    @Test func theCatalogIsReadAndRefreshAsksForTheNetwork() async {
        let s = Script()
        let store = store(s)
        await store.refresh()
        #expect(store.view?.apps.count == 3 && store.loaded)
        await store.reread()
        #expect(s.reads == ["/api/app-catalog", "/api/app-catalog?refresh=1"])
        store.tab = .updates
        #expect(store.shown.map(\.name) == ["todo"])
    }

    @Test func anUntrustedPublisherIsAskedOnceThenTheSameRequestGoesAgain() async throws {
        let s = Script()
        s.answers["/api/app-catalog/notes/install"] = [(409, #"{"ok":false,"error":"publisher not trusted","code":"trust-required","publisher":{"name":"Acme","keyId":"abc"}}"#), (200, #"{"ok":true,"result":{}}"#)]
        let store = store(s)
        var changes: [StoreChange] = []
        store.onChange = { changes.append($0) }
        await store.refresh()
        let install = Task { await store.install("notes", StoreRequest(withSource: true)) }
        while store.askTrust == nil { await Task.yield() }
        #expect(store.askTrust?.publisher.name == "Acme" && store.busy && store.doing("notes") == .install)
        store.answer(true)
        await install.value
        let posts = s.sent.filter { $0.path == "/api/app-catalog/notes/install" }
        #expect(posts.count == 2)
        #expect(posts[0].body["trust"] == nil && posts[1].body["trust"] as? Bool == true && posts[1].body["withSource"] as? Bool == true)
        #expect(changes == [StoreChange(app: "notes", action: .installed)])
        #expect(store.done == ["notes"] && store.failure.isEmpty && !store.busy && store.working == nil)
        // The catalog is read again after the change.
        #expect(s.reads.filter { $0 == "/api/app-catalog" }.count == 2)
    }

    @Test func noToThePublisherStopsWithoutARefusal() async {
        let s = Script()
        s.answers["/api/app-catalog/notes/install"] = [(409, #"{"ok":false,"error":"x","code":"trust-required","publisher":{"name":"Acme","keyId":"abc"}}"#)]
        let store = store(s)
        let install = Task { await store.install("notes") }
        while store.askTrust == nil { await Task.yield() }
        store.answer(false)
        await install.value
        #expect(s.sent.count == 1 && store.failure.isEmpty && store.done.isEmpty)
    }

    @Test func anUpdateOverChangedSourceAsksAndThenReplacesIt() async {
        let s = Script()
        s.answers["/api/app-catalog/todo/upgrade"] = [(409, #"{"ok":false,"error":"changed","code":"source-modified","changed":["a.ts"]}"#), (200, #"{"ok":true}"#)]
        let store = store(s)
        let upgrade = Task { await store.upgrade("todo") }
        while store.askSource == nil { await Task.yield() }
        #expect(store.askSource == "todo")
        store.answer(true)
        await upgrade.value
        #expect(s.sent.map { $0.body["replaceSource"] as? Bool } == [nil, true])
        #expect(store.done == ["todo"])
    }

    @Test func updateAllGoesOnPastARefusalAndListsEveryOne() async throws {
        let s = Script()
        let two = AppStoreModelsTests.view([AppStoreModelsTests.app("a", state: "update", installed: "1.0.0"), AppStoreModelsTests.app("b", state: "update", installed: "1.0.0"), AppStoreModelsTests.app("c", state: "update", installed: "1.0.0")])
        s.answers["/api/app-catalog/a/upgrade"] = [(409, #"{"ok":false,"error":"download failed","code":"download"}"#)]
        s.answers["/api/app-catalog/c/upgrade"] = [(409, #"{"ok":false,"error":"bad signature","code":"signature"}"#)]
        let store = AppStoreStore(api: api, fetch: { _ in two }, send: { m, p, b in
            s.sent.append((m, p, b))
            let a = s.answer(p)
            return (a.0, Data(a.1.utf8))
        }, sleep: { _ in await Task.yield() })
        await store.refresh()
        await store.updateAll()
        #expect(s.sent.map(\.path) == ["/api/app-catalog/a/upgrade", "/api/app-catalog/b/upgrade", "/api/app-catalog/c/upgrade"])
        #expect(store.failure == "a: download failed\nc: bad signature")
        #expect(store.done == ["b"])
    }

    @Test func batchInstallStopsAtTheFirstRefusalAndKeepsTheRestTicked() async throws {
        let s = Script()
        let view = AppStoreModelsTests.view([AppStoreModelsTests.app("a", state: "available"), AppStoreModelsTests.app("b", state: "available", recommended: true), AppStoreModelsTests.app("c", state: "available")])
        s.answers["/api/app-catalog/a/install"] = [(409, #"{"ok":false,"error":"no room","code":"install-failed"}"#)]
        let store = AppStoreStore(api: api, fetch: { _ in view }, send: { m, p, b in
            s.sent.append((m, p, b))
            let a = s.answer(p)
            return (a.0, Data(a.1.utf8))
        }, sleep: { _ in await Task.yield() })
        await store.refresh()
        store.selecting = true
        store.picked = ["a", "b", "c"]
        await store.installPicked()
        // Discover's order: the recommended one first.
        #expect(s.sent.map(\.path) == ["/api/app-catalog/b/install", "/api/app-catalog/a/install"])
        #expect(s.sent.allSatisfy { $0.body["withSource"] as? Bool == true })
        #expect(!store.selecting && store.picked.isEmpty && store.failure == "a: no room")
        // Leaving Batch Install forgets the ticks.
        store.selecting = true
        store.picked = ["c"]
        store.selecting = false
        #expect(store.picked.isEmpty)
    }

    @Test func rebuildAndUninstallUseTheirRoutes() async {
        let s = Script()
        s.answers["/api/panel/packages/apps/spark"] = [(409, #"{"ok":false,"error":"still running a task"}"#)]
        let store = store(s)
        var changes: [StoreChange] = []
        store.onChange = { changes.append($0) }
        await store.rebuild("todo")
        store.confirmingRemove = "spark"
        await store.remove("spark")
        #expect(s.sent.map { "\($0.method) \($0.path)" } == ["POST /api/studio/apps/todo/build", "DELETE /api/panel/packages/apps/spark"])
        #expect(changes == [StoreChange(app: "todo", action: .rebuilt)])
        #expect(store.failure == "spark: still running a task" && store.confirmingRemove == nil)
    }

    @Test func theStepOfAnInstallIsReadWhileItWaits() async {
        let s = Script()
        s.progress = #"{"ok":true,"progress":[{"app":"other","kind":"install","stage":"build","since":"x"},{"app":"notes","kind":"install","stage":"download","received":10,"total":40,"since":"x"}]}"#
        var release: CheckedContinuation<Void, Never>?
        let store = AppStoreStore(api: api, fetch: { path in
            s.reads.append(path)
            return path == "/api/app-catalog/progress" ? Data(s.progress.utf8) : AppStoreModelsTests.three
        }, send: { _, _, _ in
            await withCheckedContinuation { release = $0 }
            return (200, Data(#"{"ok":true}"#.utf8))
        }, sleep: { _ in await Task.yield() })
        store.page(shown: true)
        let install = Task { await store.install("notes") }
        while store.progress("notes") == nil { await Task.yield() }
        #expect(store.progress("notes")?.fraction == 0.25 && store.progress("other") == nil)
        while release == nil { await Task.yield() }
        release?.resume()
        await install.value
        #expect(store.progress == nil && store.working == nil)
    }

    @Test func theStepIsNotReadWhileNoStorePageIsOnShow() async {
        let s = Script()
        var release: CheckedContinuation<Void, Never>?
        let store = AppStoreStore(api: api, fetch: { path in
            s.reads.append(path)
            return path == "/api/app-catalog/progress" ? Data(s.progress.utf8) : AppStoreModelsTests.three
        }, send: { _, _, _ in
            await withCheckedContinuation { release = $0 }
            return (200, Data(#"{"ok":true}"#.utf8))
        }, sleep: { _ in await Task.yield() })
        let install = Task { await store.install("notes") }
        while release == nil { await Task.yield() }
        for _ in 0..<20 { await Task.yield() }
        #expect(!s.reads.contains("/api/app-catalog/progress"))
        // On show: read; the app to the background: no longer.
        store.page(shown: true)
        while !s.reads.contains("/api/app-catalog/progress") { await Task.yield() }
        store.scene(active: false)
        for _ in 0..<5 { await Task.yield() }
        let n = s.reads.count
        for _ in 0..<20 { await Task.yield() }
        #expect(s.reads.count == n)
        // The install still ends and reads the catalog.
        release?.resume()
        await install.value
        #expect(s.reads.last == "/api/app-catalog" && store.done == ["notes"])
    }

    @Test func anAnswerLostOnTheWayIsJudgedByTheCatalogOnceTheSpaceIsDone() async {
        var inFlight = 2
        var installed = false
        var sent: [String] = []
        let store = AppStoreStore(api: api, fetch: { path in
            if path == "/api/app-catalog/progress" {
                inFlight -= 1
                if inFlight == 1 { throw URLError(.notConnectedToInternet) }
                return Data((inFlight > 0 ? #"{"progress":[{"app":"notes","kind":"install","stage":"install"}]}"# : #"{"progress":[]}"#).utf8)
            }
            if inFlight <= 0 { installed = true }
            return AppStoreModelsTests.view([AppStoreModelsTests.app("notes", state: installed ? "installed" : "available", installed: installed ? "1.2.0" : nil)])
        }, send: { _, path, _ in
            sent.append(path)
            throw URLError(.networkConnectionLost)
        }, sleep: { _ in await Task.yield() })
        var changes: [StoreChange] = []
        store.onChange = { changes.append($0) }
        await store.refresh()
        await store.install("notes")
        #expect(changes == [StoreChange(app: "notes", action: .installed)] && store.failure.isEmpty && inFlight <= 0)
    }

    @Test func updateAllWaitsForAnUpgradeWhoseAnswerWasLost() async {
        var log: [String] = []
        var aDone = false
        let store = AppStoreStore(api: api, fetch: { path in
            if path == "/api/app-catalog/progress" {
                log.append("progress")
                if log.filter({ $0 == "progress" }).count >= 3 { aDone = true }
                return Data((aDone ? #"{"progress":[]}"# : #"{"progress":[{"app":"a","kind":"upgrade","stage":"download"}]}"#).utf8)
            }
            // a stayed behind: its upgrade did not land.
            return AppStoreModelsTests.view([AppStoreModelsTests.app("a", state: "update", installed: "1.0.0"), AppStoreModelsTests.app("b", state: "update", installed: "1.0.0")])
        }, send: { _, path, _ in
            log.append(path)
            if path.contains("/a/") { throw URLError(.timedOut) }
            return (200, Data(#"{"ok":true}"#.utf8))
        }, sleep: { _ in await Task.yield() })
        await store.refresh()
        await store.updateAll()
        let b = log.firstIndex(of: "/api/app-catalog/b/upgrade")
        #expect(b != nil && log.prefix(b ?? 0).filter { $0 == "progress" }.count == 3)
        #expect(store.failure.hasPrefix("a: ") && store.done == ["b"])
    }

    @Test func theTilesBadgeCountsUpdates() async {
        var answer = #"{"ok":true,"count":3,"apps":[]}"#
        let badge = StoreUpdates(api: api, fetch: { path in
            #expect(path == "/api/app-catalog/updates")
            return Data(answer.utf8)
        })
        await badge.refresh()
        #expect(badge.count == 3)
        answer = "not json"
        await badge.refresh()
        #expect(badge.count == 0)
    }

    @Test func theFirstUseCardIsHiddenByNotNowOnThisPhone() async {
        let defaults = UserDefaults(suiteName: "store-welcome-\(UUID().uuidString)")!
        let fresh = AppStoreModelsTests.view([AppStoreModelsTests.app("a", state: "available"), AppStoreModelsTests.app("b", state: "available")])
        var asked = 0
        let welcome = StoreWelcome(api: api, space: "s1", defaults: defaults, fetch: { _ in asked += 1; return fresh })
        await welcome.check()
        await welcome.check()
        #expect(welcome.offers == 2 && asked == 1)
        welcome.dismiss()
        #expect(welcome.offers == 0)
        let again = StoreWelcome(api: api, space: "s1", defaults: defaults, fetch: { _ in asked += 1; return fresh })
        await again.check()
        #expect(again.offers == 0 && asked == 1)
        // Another Space on the same phone still shows its card.
        let other = StoreWelcome(api: api, space: "s2", defaults: defaults, fetch: { _ in fresh })
        await other.check()
        #expect(other.offers == 2)
    }

    @Test func aNewAppIsMadeByStudioAndALinkAppFromItsAddress() async {
        var sent: [(String, [String: Any])] = []
        let form = AddAppStore(api: api, screen: "home", send: { _, path, body in
            sent.append((path, body))
            if path == "/api/studio/apps" { return (200, Data(#"{"ok":true,"dir":"/w/app-src/reading-list","build":{"app":"reading-list","version":"0.1.0","action":"installed"}}"#.utf8)) }
            return (201, Data(#"{"ok":true,"app":{"id":"tool","name":"tool"}}"#.utf8))
        })
        form.title = "Reading List"
        #expect(form.name == "reading-list" && form.dirty)
        // Nothing is sent until the form says what the app should do.
        #expect(await form.create() == nil && !form.error.isEmpty && sent.isEmpty)
        form.what = " Keep books "
        let made = await form.create()
        #expect(made == AddAppStore.Made(app: "reading-list", version: "0.1.0", dir: "/w/app-src/reading-list", description: "Keep books"))
        #expect(sent.first?.1 as NSDictionary? == ["name": "reading-list", "title": "Reading List", "description": "Keep books"])
        // A name typed by hand stays when the title changes.
        form.setName("mine")
        form.title = "Other"
        #expect(form.name == "mine")
        form.mode = .link
        form.link = "github.com/x"
        #expect(await form.save() == nil && !form.error.isEmpty)
        form.link = "https://github.com/x/tool"
        #expect(await form.save() == "tool")
        #expect(sent.last?.0 == "/api/apps" && sent.last?.1["link"] as? String == "https://github.com/x/tool")
    }

    @Test func aRefusedNameIsShownAsTheSpaceSaysIt() async {
        let form = AddAppStore(api: api, screen: "home", send: { _, _, _ in (409, Data(#"{"ok":false,"error":"app \"notes\" already exists"}"#.utf8)) })
        form.setName("notes")
        form.what = "x"
        #expect(await form.create() == nil)
        #expect(form.error == "app \"notes\" already exists" && !form.busy)
    }

    @Test func aPackageAppsUninstallGoesThroughThePackageLifecycle() async {
        var paths: [String] = []
        let removal = AppRemoval(name: "notes", peer: nil, port: 7001, manifestOnly: false, title: "Notes")
        let job = AppUninstall(api: api, removal: removal, send: { _, path, _ in
            paths.append(path)
            if path == "/api/apps/notes" { return (409, Data(#"{"ok":false,"error":"use the package lifecycle API to uninstall this application"}"#.utf8)) }
            return (200, Data(#"{"ok":true,"data":"retained"}"#.utf8))
        })
        #expect(await job.run())
        #expect(paths == ["/api/apps/notes", "/api/panel/packages/apps/notes"])
        // Any other refusal is shown as it is.
        let busy = AppUninstall(api: api, removal: removal, send: { _, _, _ in (409, Data(#"{"ok":false,"error":"\"notes\" has 1 task run(s) in flight"}"#.utf8)) })
        #expect(await busy.run() == false)
        #expect(busy.error.contains("in flight"))
        // A peer's app goes to the hub's route and is not retried as a package.
        var peerPaths: [String] = []
        let peer = AppUninstall(api: api, removal: AppRemoval(name: "notes", peer: "mac", port: nil, manifestOnly: true, title: "Notes"), send: { _, path, _ in
            peerPaths.append(path)
            return (200, Data(#"{"ok":true}"#.utf8))
        })
        #expect(await peer.run() && peerPaths == ["/api/peers/mac/apps/notes"])
    }
}
