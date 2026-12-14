import Foundation
import Testing
#if canImport(AISpace)
@testable import AISpace
#endif

/// A Space answering a chat by script: reads by path, writes recorded, event streams by path.
@MainActor
private final class ChatScript {
    var reads: [String: String] = [:]
    var calls: [(method: String, path: String, body: [String: Any])] = []
    var opened: [(method: String, path: String, body: [String: Any]?)] = []
    var failCalls: Set<String> = []
    var callAnswer: [String: String] = [:]
    /// Event lines per path; a POST to …/chat answers with run id `new`.
    var events: [String: [String]] = [:]
    /// The watch stream's frames, handed out once.
    var watch: [String] = []
    /// Runs before a read answers, for a test that acts while one is on its way.
    var onRead: ((String) async -> Void)?
    /// A call's error by path, in place of the 409 of `failCalls`.
    var callErrors: [String: Error] = [:]
    /// Stream opens that fail, by path, counted down.
    var failOpens: [String: Int] = [:]

    func store(base: String = "/api/agents/notes/writer", defaults: UserDefaults) -> ChatStore {
        ChatStore(api: SpaceAPI(base: URL(string: "http://127.0.0.1:9")!, cookies: { [] }), base: base, space: "S", defaults: defaults,
                  fetch: { path in
                      await self.onRead?(path)
                      guard let text = self.reads[path] else { throw URLError(.fileDoesNotExist) }
                      return Data(text.utf8)
                  },
                  call: { method, path, body in
                      self.calls.append((method, path, body))
                      if let e = self.callErrors[path] { throw e }
                      if self.failCalls.contains(path) { throw SpaceAPIError.http(409, "refused") }
                      return Data((self.callAnswer[path] ?? "{}").utf8)
                  },
                  stream: { method, path, body in
                      self.opened.append((method, path, body))
                      if path.hasSuffix("/watch") {
                          let frames = self.watch
                          self.watch = []
                          return (nil, Self.lines(frames, numbered: false))
                      }
                      if let n = self.failOpens[path], n > 0 {
                          self.failOpens[path] = n - 1
                          throw URLError(.timedOut)
                      }
                      let key = method == "POST" ? path : path
                      return (method == "POST" ? "new" : nil, Self.lines(self.events[key] ?? [], numbered: true))
                  },
                  sleep: { _ in try await Task.sleep(nanoseconds: 50_000_000) })
    }

    static func lines(_ lines: [String], numbered: Bool) -> AsyncThrowingStream<SSEMessage, Error> {
        AsyncThrowingStream { c in
            for (i, l) in lines.enumerated() { c.yield(SSEMessage(id: numbered ? i + 1 : nil, data: l)) }
            c.finish()
        }
    }
}

private let done = #"{"type":"done"}"#
private func say(_ text: String) -> String { #"{"type":"assistant","message":{"content":[{"type":"text","text":"\#(text)"}]}}"# }
private let team = #"{"members":[{"role":"writer","title":"Writer","agent":"notes/writer","summary":"","permission":"ask","enabled":true,"builtin":false}]}"#

@MainActor
struct ChatStoreFollowTests {
    private func defaults() -> UserDefaults { UserDefaults(suiteName: "chat-follow-\(UUID().uuidString)")! }
    private func settle(_ chat: ChatStore) async {
        for _ in 0..<200 where chat.isRunning { try? await Task.sleep(nanoseconds: 10_000_000) }
        for _ in 0..<5 { await Task.yield() }
    }

    @Test func aTurnGoesWithThePickedModelAndPermission() async {
        let s = ChatScript(), d = defaults()
        s.events["/api/agents/notes/writer/chat"] = [say("ok"), done]
        let chat = s.store(defaults: d)
        chat.facts = AgentFacts(app: "notes", name: "writer", runtime: "claude",
                                modelOptions: [ModelChoice(value: "claude/basic", runtime: "claude", tier: "basic", model: "haiku")])
        chat.pickModel("claude/basic")
        await chat.pickPermission(.editFiles)
        chat.send(text: "hello")
        await settle(chat)
        let body = s.opened.first { $0.method == "POST" }?.body
        #expect(body?["model"] as? String == "claude/basic" && body?["permissionMode"] as? String == "acceptEdits")
        #expect(chat.bubbles.last?.text == "ok")
        // Remembered on the phone for the Space.
        let again = s.store(defaults: d)
        #expect(again.baseModel == "claude/basic" && again.permission == .editFiles)
    }

    @Test func aMembersPermissionIsWrittenToTheTeam() async {
        let s = ChatScript()
        s.reads["/api/team"] = team
        s.callAnswer["/api/team"] = team.replacingOccurrences(of: #""permission":"ask""#, with: #""permission":"full""#)
        let chat = s.store(defaults: defaults())
        chat.facts = AgentFacts(app: "notes", name: "writer", runtime: "claude", modelOptions: nil)
        await chat.loadTeam()
        #expect(chat.member?.role == "writer" && chat.turnPermission == .readOnly)
        #expect(await chat.pickPermission(.all))
        #expect(s.calls.last?.method == "PUT" && s.calls.last?.path == "/api/team")
        #expect(((s.calls.last?.body["members"] as? [[String: String]])?.first?["permission"]) == "full")
        #expect(chat.turnPermission == .all && chat.permission == .readOnly)
        s.failCalls = ["/api/team"]
        #expect(!(await chat.pickPermission(.readOnly)))
        #expect(chat.permError?.hasPrefix("The team's permission was not changed") == true && chat.turnPermission == .all)
    }

    @Test func grantAndRetryRaisesThePermissionAndAsksAgain() async {
        let s = ChatScript()
        s.events["/api/agents/notes/writer/chat"] = [
            #"{"type":"assistant","message":{"content":[{"type":"tool_use","id":"t","name":"Bash","input":{"command":"rm x"}}]}}"#,
            #"{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"t","is_error":true,"content":"This command requires approval"}]}}"#, done]
        let chat = s.store(defaults: defaults())
        chat.send(text: "clean up")
        await settle(chat)
        #expect(chat.bubbles.last?.denied == ["Bash"])
        await chat.grantAndRetry(["Bash"])
        await settle(chat)
        #expect(chat.permission == .all)
        let retry = s.opened.filter { $0.method == "POST" }.last?.body
        #expect(retry?["permissionMode"] as? String == "bypassPermissions")
        #expect((retry?["message"] as? String)?.hasPrefix("I have granted more permissions") == true)
    }

    @Test func openingTheChatRestoresTheLatestRun() async {
        let s = ChatScript()
        s.reads["/api/agents/runs?recent=1800"] = #"{"runs":[{"id":"r9","agent":"notes/writer","message":"draft it","status":"running","startedAt":5,"lastSeq":2,"sessionId":"s1","sid":"s1"},{"id":"r1","agent":"other/x","message":"m","status":"running","startedAt":9,"lastSeq":0}]}"#
        s.reads["/api/agents/notes/writer/sessions/s1"] = #"{"messages":[{"role":"user","text":"hello"},{"role":"assistant","text":"hi"},{"role":"user","text":"draft it"}]}"#
        s.events["/api/agents/notes/writer/runs/r9/events?after=0"] = [say("Here is the draft"), done]
        let chat = s.store(defaults: defaults())
        await chat.restore()
        await settle(chat)
        #expect(chat.bubbles.map(\.text) == ["hello", "hi", "draft it", "Here is the draft"])
        #expect(chat.sessionID == "s1" && !chat.isRunning)
        // Once per opening.
        await chat.restore()
        #expect(s.opened.filter { $0.path.contains("/runs/r9/") }.count == 1)
    }

    @Test func anEarlierChatWithATurnRunningIsFollowedAndCanBeLeft() async {
        let s = ChatScript()
        s.reads["/api/agents/notes/writer/sessions/s2"] = #"{"messages":[{"role":"user","text":"from orders"}]}"#
        s.reads["/api/agents/notes/writer/runs?recent=0"] = #"{"runs":[{"id":"o1","agent":"notes/writer","message":"from orders","status":"running","startedAt":1,"lastSeq":0,"sessionId":"s2","trigger":"user"}]}"#
        // A stream that never ends: the run goes on elsewhere.
        let chat = s.store(defaults: defaults())
        await chat.open(ChatSessionInfo(sid: "s2"))
        for _ in 0..<5 { await Task.yield() }
        #expect(chat.isRunning && chat.canLeave)
        #expect(chat.bubbles.first?.text == "from orders" && chat.bubbles.last?.live == true)
        chat.newChat()
        #expect(!chat.isRunning && chat.bubbles.isEmpty)
        // Leaving does not stop it.
        #expect(!s.calls.contains { $0.path.hasSuffix("/stop") })
    }

    @Test func watchNewsBringsJobsAndTurnsStartedElsewhere() async {
        let s = ChatScript()
        s.reads["/api/agents/notes/writer/sessions/s3"] = #"{"messages":[{"role":"user","text":"watch the build"},{"role":"assistant","text":"watching"}]}"#
        s.reads["/api/agents/notes/writer/runs?recent=0"] = #"{"runs":[]}"#
        s.events["/api/agents/notes/writer/runs/bg1/events?after=0"] = [say("The build is green"), done]
        let chat = s.store(defaults: defaults())
        await chat.open(ChatSessionInfo(sid: "s3"))
        await chat.take(.jobs(agent: "notes/writer", sessionID: "s3", jobs: [ChatJob(id: "j", kind: "monitor", status: "running", startedAt: 1)]))
        #expect(chat.jobs.count == 1)
        await chat.take(.jobs(agent: "notes/writer", sessionID: "other", jobs: []))
        #expect(chat.jobs.count == 1)
        await chat.take(.run(ChatRun(id: "bg1", agent: "notes/writer", message: "", status: "running", startedAt: 2, lastSeq: 0, sessionId: "s3", trigger: "background")))
        await settle(chat)
        #expect(chat.bubbles.last?.background == true && chat.bubbles.last?.text == "The build is green")
        #expect(chat.bubbles.count == 3)
        // The same run again is not followed twice; another agent's news is not this chat's.
        await chat.take(.run(ChatRun(id: "bg1", agent: "notes/writer", message: "", status: "running", startedAt: 2, lastSeq: 0, sessionId: "s3", trigger: "background")))
        await chat.take(.run(ChatRun(id: "x", agent: "else/one", message: "", status: "running", startedAt: 2, lastSeq: 0, sessionId: "s3")))
        #expect(!chat.isRunning && s.opened.filter { $0.path.contains("/runs/") }.count == 1)
    }

    @Test func theWatchStreamIsReadFromTheAgentsRoot() async {
        let s = ChatScript()
        s.reads["/api/peers/seoul/agents/notes/writer/sessions/s4"] = #"{"messages":[]}"#
        s.reads["/api/peers/seoul/agents/notes/writer/runs?recent=0"] = #"{"runs":[]}"#
        s.watch = [#"{"type":"jobs","agent":"notes/writer","sessionId":"s4","jobs":[{"id":"j","kind":"bash","status":"completed","startedAt":1,"endedAt":2}]}"#]
        let chat = s.store(base: "/api/peers/seoul/agents/notes/writer", defaults: defaults())
        #expect(chat.agentID == "notes/writer" && chat.root == "/api/peers/seoul/agents" && chat.peer == "seoul")
        await chat.open(ChatSessionInfo(sid: "s4"))
        let task = Task { await chat.watch() }
        for _ in 0..<50 where chat.jobs.isEmpty { try? await Task.sleep(nanoseconds: 10_000_000) }
        task.cancel()
        #expect(s.opened.first { $0.path.hasSuffix("/watch") }?.path == "/api/peers/seoul/agents/watch")
        #expect(chat.jobs.first?.status == "completed")
    }

    @Test func aDelegationIsReadFollowedAndStopped() async {
        var sent: [String] = []
        let body = #"{"delegation":{"id":7,"label":"Fix it","to":{"agent":"space/engineer","role":"engineer","title":"Engineer","machine":"","session":"d1"},"state":"done","notes":[]},"notes":[{"seq":1,"at":"2026-12-08T00:00:00Z","kind":"result","text":"Fixed."}]}"#
        let d = DelegationStore(api: SpaceAPI(base: URL(string: "http://127.0.0.1:9")!, cookies: { [] }), id: 7,
                                fetch: { path in
                                    if path == "/api/delegations/7" { return Data(body.utf8) }
                                    if path.hasSuffix("/sessions/d1") { return Data(#"{"messages":[{"role":"user","text":"brief"},{"role":"assistant","text":"Fixed."}]}"#.utf8) }
                                    throw URLError(.fileDoesNotExist)
                                },
                                send: { path, _ in sent.append(path) }, sleep: { _ in })
        await d.load()
        #expect(d.delegation?.notes.first?.text == "Fixed." && d.messages?.count == 2 && !d.unread)
        await d.stop()
        #expect(sent == ["/api/delegations/7/stop"] && !d.stopping)
        await d.watch()
        #expect(d.delegation?.ended == true)
    }
}

@MainActor
struct ChatStoreReviewTests {
    private func defaults() -> UserDefaults { UserDefaults(suiteName: "chat-review-\(UUID().uuidString)")! }
    private func settle(_ chat: ChatStore) async {
        for _ in 0..<200 where chat.isRunning { try? await Task.sleep(nanoseconds: 10_000_000) }
        for _ in 0..<5 { await Task.yield() }
    }

    @Test func restoreLeavesAnEarlierChatOpenedDuringTheWaitAlone() async {
        let s = ChatScript()
        s.reads["/api/agents/runs?recent=1800"] = #"{"runs":[{"id":"r9","agent":"notes/writer","message":"draft it","status":"running","startedAt":5,"lastSeq":2,"sessionId":"s1","sid":"s1"}]}"#
        s.reads["/api/agents/notes/writer/sessions/s1"] = #"{"messages":[{"role":"user","text":"draft it"}]}"#
        // An earlier chat with nothing to show: the page is as empty as before.
        s.reads["/api/agents/notes/writer/sessions/s2"] = #"{"messages":[]}"#
        s.reads["/api/agents/notes/writer/runs?recent=0"] = #"{"runs":[]}"#
        let chat = s.store(defaults: defaults())
        var opened = false
        s.onRead = { path in
            // While restore waits for the runs, the person opens an earlier chat.
            guard path.hasSuffix("recent=1800"), !opened else { return }
            opened = true
            await chat.open(ChatSessionInfo(sid: "s2"))
        }
        await chat.restore()
        await settle(chat)
        #expect(chat.sessionID == "s2" && chat.bubbles.isEmpty && !chat.isRunning)
        #expect(!s.opened.contains { $0.path.contains("/runs/r9/") })
    }

    @Test func theFirstOpenOfAnAttachedRunIsTriedAgain() async {
        let s = ChatScript()
        s.reads["/api/agents/runs?recent=1800"] = #"{"runs":[{"id":"r9","agent":"notes/writer","message":"go","status":"running","startedAt":5,"lastSeq":0}]}"#
        s.events["/api/agents/notes/writer/runs/r9/events?after=0"] = [say("back"), done]
        s.failOpens["/api/agents/notes/writer/runs/r9/events?after=0"] = 1
        let chat = s.store(defaults: defaults())
        await chat.restore()
        await settle(chat)
        #expect(s.opened.filter { $0.path.hasSuffix("/runs/r9/events?after=0") }.count == 2)
        #expect(chat.bubbles.last?.text == "back" && chat.bubbles.last?.note == nil)
    }

    @Test func watchNewsDroppedOnTheWayIsTakenTheNextTime() async {
        let s = ChatScript()
        s.reads["/api/agents/notes/writer/sessions/s3"] = #"{"messages":[{"role":"user","text":"hi"}]}"#
        s.reads["/api/agents/notes/writer/runs?recent=0"] = #"{"runs":[]}"#
        s.events["/api/agents/notes/writer/runs/o1/events?after=0"] = [say("from the order"), done]
        let chat = s.store(defaults: defaults())
        await chat.open(ChatSessionInfo(sid: "s3"))
        let news = ChatRun(id: "o1", agent: "notes/writer", message: "order", status: "running", startedAt: 2, lastSeq: 0, sessionId: "s3", trigger: "user")
        var reopened = false
        s.onRead = { path in
            // The transcript read for the news meets the same chat opened again: the news is dropped.
            guard path.hasSuffix("/sessions/s3"), !reopened else { return }
            reopened = true
            await chat.open(ChatSessionInfo(sid: "s3"))
        }
        await chat.take(.run(news))
        #expect(!chat.isRunning)
        await chat.take(.run(news))
        await settle(chat)
        #expect(chat.bubbles.last?.text == "from the order")
    }

    @Test func aSteerIsSentAgainOnlyWhenTheSpaceRefusedIt() async {
        #expect(ChatSteer.refused(SpaceAPIError.http(409, "ended")) && ChatSteer.refused(SpaceAPIError.http(400, "bad")))
        #expect(!ChatSteer.refused(URLError(.timedOut)) && !ChatSteer.refused(SpaceAPIError.http(502, "gateway")))
        let s = ChatScript()
        s.reads["/api/agents/runs?recent=1800"] = #"{"runs":[{"id":"r9","agent":"notes/writer","message":"go","status":"running","startedAt":5,"lastSeq":0}]}"#
        s.callErrors["/api/agents/notes/writer/runs/r9/steer"] = URLError(.timedOut)
        // A stream that never ends: the turn runs on.
        let chat = s.store(defaults: defaults())
        await chat.restore()
        for _ in 0..<20 { await Task.yield() }
        #expect(chat.isRunning)
        chat.send(text: "and this")
        for _ in 0..<50 where chat.error == nil { try? await Task.sleep(nanoseconds: 10_000_000) }
        // Not queued as a turn of its own: the agent may have it.
        #expect(chat.error?.hasPrefix("The message may not have reached the agent") == true)
        #expect(!chat.bubbles.contains { $0.isUser && $0.text == "and this" })
    }

    @Test func aRefusalIsTheSpacesOwnWords() throws {
        #expect(throws: SpaceAPIError.http(403, "only the owner may change the team")) {
            try HubStore.checked((403, Data(#"{"error":"only the owner may change the team"}"#.utf8)))
        }
        #expect(throws: SpaceAPIError.authenticationRequired) { try HubStore.checked((302, Data())) }
        #expect(try HubStore.checked((200, Data("{}".utf8))) == Data("{}".utf8))
    }
}

@MainActor
struct RunFollowerTokenTests {
    @Test func aFollowLetGoOfWritesNothingMore() async {
        var feed: AsyncThrowingStream<SSEMessage, Error>.Continuation?
        let f = RunFollower(api: SpaceAPI(base: URL(string: "http://127.0.0.1:9")!, cookies: { [] }),
                            get: { _ in Data(#"{"run":{"status":"running","message":"m"}}"#.utf8) },
                            events: { _ in AsyncThrowingStream { feed = $0 } },
                            send: { _, _ in }, sleep: { _ in })
        let first = Task { await f.follow(base: "/api/agents/a/b", runID: "one") }
        for _ in 0..<50 where feed == nil { await Task.yield() }
        #expect(f.live)
        f.clear()
        feed?.yield(SSEMessage(id: 1, data: say("late")))
        feed?.finish()
        await first.value
        #expect(f.steps.isEmpty && f.runID == nil && !f.live && f.error == nil)
    }

    @Test func aFirstOpenThatFailsIsTriedAgain() async {
        var opens = 0
        let f = RunFollower(api: SpaceAPI(base: URL(string: "http://127.0.0.1:9")!, cookies: { [] }),
                            get: { _ in Data(#"{"run":{"status":"running"}}"#.utf8) },
                            events: { _ in
                                opens += 1
                                if opens == 1 { throw URLError(.timedOut) }
                                return AsyncThrowingStream { c in c.yield(SSEMessage(id: 1, data: say("ok"))); c.yield(SSEMessage(id: 2, data: done)); c.finish() }
                            },
                            send: { _, _ in }, sleep: { _ in })
        var ended = false
        await f.follow(base: "/api/agents/a/b", runID: "one") { ended = true }
        #expect(opens == 2 && ended && f.error == nil)
    }
}

@MainActor
struct ChatStoreFirstTurnTests {
    @Test func newsDuringTheFirstTurnOfANewChatIsKept() async {
        let s = ChatScript()
        s.events["/api/agents/notes/writer/chat"] = [#"{"type":"system","subtype":"init","session_id":"s9"}"#, #"{"type":"assistant","message":{"content":[{"type":"text","text":"started"}]}}"#]
        s.events["/api/agents/notes/writer/runs/new/events?after=2"] = []
        s.events["/api/agents/notes/writer/runs/bg/events?after=0"] = [#"{"type":"assistant","message":{"content":[{"type":"text","text":"woke 1"}]}}"#, #"{"type":"done"}"#]
        let chat = s.store(defaults: UserDefaults(suiteName: "first-\(UUID().uuidString)")!)
        chat.send(text: "bg:1")
        for _ in 0..<100 where chat.sessionID == nil { try? await Task.sleep(nanoseconds: 10_000_000) }
        #expect(chat.sessionID == "s9")
        await chat.take(.run(ChatRun(id: "bg", agent: "notes/writer", message: "", status: "running", startedAt: 2, lastSeq: 0, sessionId: "s9", trigger: "background")))
        #expect(chat.isRunning)
    }
}
