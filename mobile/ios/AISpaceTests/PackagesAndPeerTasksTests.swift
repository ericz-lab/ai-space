import Foundation
import Testing
#if canImport(AISpace)
@testable import AISpace
#endif

/// Scheduled tasks on a hub's peers, and Packages managed from the phone.
@MainActor
struct PackagesAndPeerTasksTests {
    static func task(_ id: String, app: String = "todo") -> String {
        #"{"id":"\#(id)","app":"\#(app)","name":"\#(id)","enabled":true,"schedule":{"kind":"every","everyMs":60000},"state":{},"modelSelectable":true}"#
    }

    // MARK: Peer tasks

    @Test func taskPathsHereAndOnAPeer() {
        #expect(TaskPaths.base(nil) == "/api/tasks")
        #expect(TaskPaths.runs("t 1", peer: "david") == "/api/peers/david/tasks/t%201/runs?limit=20")
        #expect(TaskPaths.models("david") == "/api/peers/david/tasks/models")
        #expect(TaskPaths.model("t", peer: nil) == "/api/panel/tasks/t/model")
        #expect(TaskPaths.model("t", peer: "david") == "/api/peers/david/tasks/t/model")
        #expect(TaskPaths.key("t", peer: "david") == "david/t")
    }

    @Test func peerTasksAnswers() {
        #expect(PeerTasks.read(peer: "p", data: Data("<html>".utf8)).old)
        #expect(PeerTasks.read(peer: "p", data: Data(#"{"ok":false,"error":"timeout"}"#.utf8)).note == "p is not answering: timeout")
        #expect(PeerTasks.read(peer: "p", data: Data(#"{"ok":true,"tasks":[]}"#.utf8)).note == "No scheduled tasks.")
        #expect(PeerTasks(peer: "p", old: true).note == "p runs an older core; update it to list its tasks here.")
        #expect(PeerTasks(peer: "p").isLoading)
    }

    @Test func storeReadsEachPeerAndChangesAPeerTasksModel() async {
        let s = ScriptedSpace()
        s.gets["/api/tasks"] = #"{"ok":true,"tasks":[\#(Self.task("here"))]}"#
        s.gets["/api/peers"] = #"{"ok":true,"peers":[{"name":"seoul"},{"name":"david"},{"name":"old"}]}"#
        s.gets["/api/peers/david/tasks"] = #"{"ok":true,"tasks":[\#(Self.task("there", app: "notes"))]}"#
        s.gets["/api/peers/david/tasks/models"] = #"{"ok":true,"models":[{"value":"codex/basic"}]}"#
        s.gets["/api/peers/david/tasks/there/runs?limit=20"] = #"{"ok":true,"runs":[]}"#
        // seoul: no answer scripted, so a 404 "not found": an older core; old: its page.
        s.gets["/api/peers/old/tasks"] = "<!doctype html>"
        var patched: [(String, [String: Any])] = []
        let store = TasksStore(api: s.api, fetch: s.fetch, patch: { path, body in
            patched.append((path, body))
            return Data(#"{"ok":true,"task":\#(Self.task("there", app: "notes"))}"#.utf8)
        })
        await store.refresh()
        #expect(store.tasks.map(\.id) == ["here"])
        #expect(store.peers.map(\.peer) == ["david", "old", "seoul"])
        #expect(store.peers[0].tasks?.map(\.id) == ["there"])
        #expect(store.peers[1].old && store.peers[2].old)
        #expect(store.allTasks.count == 2)
        #expect(store.task("there", peer: "david")?.app == "notes")
        #expect(store.task("there") == nil)

        await store.loadOptions(peer: "david")
        #expect(store.options(peer: "david").map(\.value) == ["codex/basic"])
        await store.loadRuns("there", peer: "david")
        #expect(store.runs["david/there"]?.isEmpty == true)
        await store.setModel("there", "codex/basic", peer: "david")
        #expect(patched.first?.0 == "/api/peers/david/tasks/there/model")
        #expect(patched.first?.1["model"] as? String == "codex/basic")
    }

    // MARK: Packages

    @Test func runtimeControlsAndModes() throws {
        func app(_ json: String) throws -> PackageApp { try JSONDecoder().decode(PackageApp.self, from: Data(json.utf8)) }
        #expect(PackageRules.controls(try app(#"{"app":"a","state":"running","runtime":{"kind":"process"}}"#)) == [.stop, .restart])
        #expect(PackageRules.controls(try app(#"{"app":"a","state":"stopped","runtime":{"kind":"process"}}"#)) == [.start, .restart])
        #expect(PackageRules.controls(try app(#"{"app":"a","state":"paused","runtime":{"kind":"process"}}"#)).isEmpty)
        #expect(PackageRules.controls(try app(#"{"app":"a","state":"static","runtime":{"kind":"static"}}"#)).isEmpty)
        #expect(PackageRules.modeBody("background", declared: "background")["mode"] as? String == "default")
        #expect(PackageRules.modeBody("standalone", declared: "background")["mode"] as? String == "standalone")
        #expect(PackageRules.runtimeText("idle") == "On demand · idle")
        #expect(PackageRules.runtimeText(nil) == "Unavailable")
    }

    @Test func scopesAppsAndConnections() {
        #expect(PackageRules.scopes(["tasks", "panel"], toggling: "agents", on: true) == ["panel", "agents", "tasks"])
        #expect(PackageRules.scopes(["panel", "memory"], toggling: "agents", on: true) == ["panel", "agents", "memory"])
        #expect(PackageRules.scopes(["panel", "agents"], toggling: "panel", on: false) == ["agents"])
        #expect(PackageRules.apps(["a", "b"], toggling: "a", on: false) == ["b"])
        #expect(PackageRules.apps(["b"], toggling: "a", on: true) == ["b", "a"])
        #expect(PackageRules.connectionReady(remote: "x", outgoing: false, endpoint: "", credential: ""))
        #expect(!PackageRules.connectionReady(remote: "x", outgoing: true, endpoint: "not a url", credential: "TOKEN"))
        #expect(PackageRules.connectionReady(remote: "x", outgoing: true, endpoint: "https://hub.example", credential: "TOKEN"))
        let body = PackageRules.connectionBody(remote: " x ", outgoing: true, endpoint: "https://hub.example", credential: "HUB_TOKEN")
        #expect(body["remoteSpaceId"] as? String == "x" && body["direction"] as? String == "outgoing" && body["tokenEnv"] as? String == "HUB_TOKEN")
        #expect(PackageRules.connectionBody(remote: "x", outgoing: false, endpoint: "e", credential: "c")["url"] == nil)
        #expect(PackageRules.peerText(SpaceLink.Peer(name: "mac", state: "peer")) == "Shown here as peer mac")
        #expect(PackageRules.uploadHeaders(id: "k", unsigned: true, upgrade: false) == ["Content-Type": "application/octet-stream", "idempotency-key": "k", "x-space-allow-unsigned": "true"])
        #expect(PendingPackage(id: "k", upgrade: true).listPath == "/api/panel/packages/changes")
    }

    static let catalogue = #"{"spaceId":"s-1","apps":[{"app":"notes","title":"Notes","version":"1.2.0","page":true,"state":"running","runtime":{"state":"running","kind":"process","mode":"on-demand","declaredMode":"on-demand","pid":42},"sourceIncluded":true}],"shareable":[{"app":"notes","title":"Notes","page":true},{"app":"api","title":"API","page":false}],"remotes":[]}"#

    func store(_ s: ScriptedSpace, defaults: UserDefaults, upload: ((Data, [String: String]) async throws -> (status: Int, data: Data))? = nil) -> PackagesStore {
        PackagesStore(api: s.api, pendingKey: "p", defaults: defaults, fetch: s.fetch, send: s.send, upload: upload ?? { _, _ in (200, Data(#"{"ok":true}"#.utf8)) })
    }

    @Test func storeManagesAppsAndConnections() async throws {
        let s = ScriptedSpace()
        s.gets["/api/panel/package-catalogue"] = Self.catalogue
        s.gets["/api/panel/connections"] = #"{"connections":[{"id":"c1","remoteSpaceId":"r","direction":"outgoing","apps":["notes"],"enabled":true,"connected":true,"scopes":["panel"],"alias":null}]}"#
        s.gets["/api/panel/packages"] = #"{"operations":[{"id":"op-old","app":"notes","version":"1.1.0","state":"retired"},{"id":"op-now","app":"notes","version":"1.2.0","state":"installed"}]}"#
        let d = UserDefaults(suiteName: "pkg-\(UUID().uuidString)")!
        let store = store(s, defaults: d)
        await store.refresh()
        let app = try #require(store.catalogue?.apps?.elements.first)
        #expect(store.catalogue?.grantable.map(\.app) == ["notes", "api"])
        #expect(PackageRules.rollbacks("notes", in: store.operations).map(\.id) == ["op-old"])

        await store.control(app, .stop)
        #expect(s.writes.last == "POST /api/panel/packages/apps/notes/runtime" && s.sent.last?.body["action"] as? String == "stop")
        await store.setMode(app, "on-demand")
        #expect(s.sent.last?.body["mode"] as? String == "default")
        await store.rollback(app, to: store.operations[0])
        #expect(s.sent.last?.body["operationId"] as? String == "op-old")
        s.answers["/api/panel/packages/apps/notes"] = [(409, #"{"ok":false,"error":"app is in use"}"#)]
        await store.remove(app)
        #expect(store.saveError == "app is in use (HTTP 409)")

        let link = store.links[0]
        await store.setAlias(link, "  ")
        #expect(s.sent.last?.body["alias"] is NSNull)
        await store.setScope(link, "tasks", true)
        #expect(s.sent.last?.body["scopes"] as? [String] == ["panel", "tasks"])
        await store.setFullTrust(link, true)
        #expect(s.sent.last?.body["fullTrust"] as? Bool == true)
        await store.setShared(link, app: "api", true)
        #expect(s.sent.last?.body["apps"] as? [String] == ["notes", "api"])
        await store.removeLink(link)
        #expect(s.writes.last == "DELETE /api/panel/connections/c1")
        s.answers["/api/panel/connections"] = [(200, #"{"ok":true,"token":"tok-123"}"#)]
        #expect(await store.addLink(remote: "r2", outgoing: false, endpoint: "", credential: ""))
        #expect(store.invite == "tok-123")
    }

    @Test func anUploadThatDoesNotFinishIsKeptAndChecked() async {
        let s = ScriptedSpace()
        s.gets["/api/panel/package-catalogue"] = Self.catalogue
        let d = UserDefaults(suiteName: "pkg-\(UUID().uuidString)")!
        var sentHeaders: [String: String] = [:]
        let store = store(s, defaults: d, upload: { _, h in
            sentHeaders = h
            return (202, Data(#"{"ok":true,"operation":{"id":"op-1","state":"installing"}}"#.utf8))
        })
        await store.install(Data([1, 2, 3]), unsigned: false, upgrade: false, id: "op-1")
        #expect(sentHeaders["idempotency-key"] == "op-1")
        #expect(store.pending == PendingPackage(id: "op-1", upgrade: false))
        // Kept for the next launch.
        let again = self.store(s, defaults: d)
        #expect(again.pending?.id == "op-1")

        s.gets["/api/panel/packages"] = #"{"operations":[]}"#
        await again.check()
        #expect(again.progress == "Not recorded yet. The upload may still be arriving; check again before retrying.")
        s.gets["/api/panel/packages"] = #"{"operations":[{"id":"op-1","app":"notes","state":"installed"}]}"#
        await again.check()
        #expect(again.pending == nil && again.progress == "Installed")

        let failing = self.store(s, defaults: d, upload: { _, _ in (400, Data(#"{"ok":false,"error":"signature missing"}"#.utf8)) })
        await failing.install(Data([1]), unsigned: false, upgrade: true, id: "op-2")
        #expect(failing.saveError == "signature missing (HTTP 400)")
        #expect(failing.pending?.upgrade == true)
        failing.dismissPending()
        #expect(failing.pending == nil && d.data(forKey: "p") == nil)
    }
}
