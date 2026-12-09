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

    func store(base: String = "/api/agents/notes/writer", defaults: UserDefaults) -> ChatStore {
        ChatStore(api: SpaceAPI(base: URL(string: "http://127.0.0.1:9")!, cookies: { [] }), base: base, space: "S", defaults: defaults,
                  fetch: { path in
                      guard let text = self.reads[path] else { throw URLError(.fileDoesNotExist) }
                      return Data(text.utf8)
                  },
                  call: { method, path, body in
                      self.calls.append((method, path, body))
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
