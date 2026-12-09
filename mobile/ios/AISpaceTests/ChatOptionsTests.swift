import Foundation
import Testing
#if canImport(AISpace)
@testable import AISpace
#endif

struct ChatOptionsTests {
    private let options: [ModelChoice] = [
        ModelChoice(value: "claude/advanced", runtime: "claude", tier: "advanced", model: "opus"),
        ModelChoice(value: "claude/basic", runtime: "claude", tier: "basic", model: "haiku"),
        ModelChoice(value: "codex/advanced", runtime: "codex", tier: "advanced", model: "sol", unavailable: "signed-out"),
    ]

    @Test func aTurnCarriesItsModelAndPermission() {
        let body = ChatTurnRequest(message: "hi", permission: .editFiles, model: "claude/basic").body(sessionID: "s1")
        #expect(body["model"] as? String == "claude/basic")
        #expect(body["permissionMode"] as? String == "acceptEdits")
        #expect(body["sessionId"] as? String == "s1" && body["interactive"] as? Bool == true)
        let plain = ChatTurnRequest(message: "hi", permission: .readOnly, model: "").body(sessionID: nil)
        #expect(plain["model"] == nil && plain["permissionMode"] == nil)
    }

    @Test func theModelMenuFollowsTheAgentsChoices() {
        let withOptions = AgentFacts(app: "notes", name: "writer", runtime: "claude", modelOptions: options)
        let older = AgentFacts(app: "notes", name: "writer", runtime: "claude", modelOptions: nil)
        let assistant = AgentFacts(app: "space", name: "assistant", runtime: "claude", modelOptions: nil)
        #expect(ChatModelMenu.picksRuntime(withOptions) && ChatModelMenu.picksRuntime(assistant) && !ChatModelMenu.picksRuntime(older))
        #expect(ChatModelMenu.turnModel(withOptions, base: "claude/basic", shared: "opus") == "claude/basic")
        #expect(ChatModelMenu.turnModel(older, base: "claude/basic", shared: "opus") == "opus")
        #expect(ChatModelMenu.turnModel(withOptions, base: "", shared: "opus") == nil)
        let groups = ChatModelMenu.groups(options)
        #expect(groups.map(\.runtime) == ["claude", "codex"])
        #expect(groups[0].options.map(\.label) == ["claude · Advanced · opus", "claude · Basic · haiku"])
        #expect(groups[1].options[0].reason == "not signed in")
        #expect(ChatModelMenu.defaultLabel(withOptions) == "default model · claude")
        #expect(ChatModelMenu.savedNotOffered("gemini/basic", withOptions) && !ChatModelMenu.savedNotOffered("claude/basic", withOptions))
        #expect(ChatModelMenu.shown("gemini/basic", withOptions) == "gemini/basic (not available)")
        #expect(ChatModelMenu.shown("", withOptions) == "default model · claude")
        #expect(ChatModelMenu.shown("opus", older) == "opus · strong")
    }

    @Test func anotherRuntimeIsANewConversationAndASessionPicksItsChoice() {
        let a = AgentFacts(app: "notes", name: "writer", runtime: "claude", modelOptions: options)
        #expect(!ChatModelMenu.changesRuntime(from: "", to: "claude/basic", a))
        #expect(ChatModelMenu.changesRuntime(from: "claude/basic", to: "codex/advanced", a))
        #expect(ChatModelMenu.choice(of: ChatSessionInfo(sid: "s", model: "haiku", runtime: "claude"), a) == "claude/basic")
        #expect(ChatModelMenu.choice(of: ChatSessionInfo(sid: "s", model: "gpt-x", runtime: "codex"), a) == "codex/gpt-x")
        #expect(ChatModelMenu.choice(of: ChatSessionInfo(sid: "s"), a) == "")
    }

    @Test func aTeamMembersPermissionIsTheTeams() throws {
        let team = try JSONDecoder().decode(OrdersTeam.self, from: Data(#"{"members":[{"role":"engineer","title":"Engineer","agent":"space/engineer","summary":"","permission":"edit","enabled":true,"builtin":true},{"role":"lab","title":"Lab","agent":"seoul/lab/agent","summary":"","permission":"full","enabled":true,"builtin":false}]}"#.utf8))
        #expect(ChatTeam.member(team.members, app: "space", name: "engineer", peer: nil)?.role == "engineer")
        #expect(ChatTeam.member(team.members, app: "lab", name: "agent", peer: "seoul")?.role == "lab")
        #expect(ChatTeam.member(team.members, app: "lab", name: "agent", peer: nil) == nil)
        #expect(ChatTeam.chat(.edit) == .editFiles && ChatTeam.chat(.full) == .all && ChatTeam.chat(.ask) == .readOnly)
        #expect(ChatTeam.team(.all) == .full)
        let body = ChatTeam.body(role: "engineer", .all)
        #expect((body["members"] as? [[String: String]]) == [["role": "engineer", "permission": "full"]])
    }

    @Test func grantingRaisesThePermission() {
        #expect(ChatPermission.readOnly.granting(["Edit"]) == .editFiles)
        #expect(ChatPermission.readOnly.granting(["Bash"]) == .all)
        #expect(ChatPermission.editFiles.granting(["Write"]) == .all)
    }

    @Test func prefsAreKeptPerSpace() {
        let d = UserDefaults(suiteName: "chat-prefs-\(UUID().uuidString)")!
        let a = ChatPrefs(defaults: d, space: "A"), b = ChatPrefs(defaults: d, space: "B")
        a.permission = .all
        a.model = "opus"
        a.setBaseModel("notes/writer", "claude/basic")
        #expect(a.permission == .all && a.model == "opus" && a.baseModel("notes/writer") == "claude/basic")
        #expect(b.permission == .readOnly && b.model.isEmpty && b.baseModel("notes/writer").isEmpty)
    }

    @Test func restoringCutsTheTranscriptAtTheRunsMessage() {
        let runs = [ChatRun(id: "r1", agent: "a/b", message: "first", status: "done", startedAt: 1, lastSeq: 3),
                    ChatRun(id: "r2", agent: "a/b", message: "second", status: "running", startedAt: 5, lastSeq: 1, sessionId: "s1"),
                    ChatRun(id: "r3", agent: "x/y", message: "other", status: "running", startedAt: 9, lastSeq: 0)]
        #expect(ChatRestore.latest(runs, agent: "a/b")?.id == "r2")
        #expect(ChatRestore.running(runs, sid: "s1")?.id == "r2")
        #expect(ChatRestore.running(runs, sid: "s1", except: ["r2"]) == nil)
        let history: [(isUser: Bool, text: String)] = [(true, "hello"), (false, "hi"), (true, "second"), (false, "partial")]
        #expect(ChatRestore.keep(history, before: "second") == 2)
        #expect(ChatRestore.keep(history, before: "never said") == 4)
        #expect(ChatRestore.keep(history, before: nil) == 4)
    }

    @Test func watchNewsIsReadOrSkipped() {
        let run = ChatWatchNews.decode(#"{"type":"run","run":{"id":"r","agent":"a/b","message":"m","status":"running","startedAt":1,"lastSeq":0,"sid":"s","trigger":"background"}}"#)
        guard case .run(let r)? = run else { Issue.record("no run"); return }
        #expect(r.trigger == "background" && r.sid == "s")
        let jobs = ChatWatchNews.decode(#"{"type":"jobs","agent":"a/b","sessionId":"s","jobs":[{"id":"j","kind":"monitor","description":"tail","status":"running","startedAt":1,"endedAt":null},{"bad":1}]}"#)
        #expect(jobs == .jobs(agent: "a/b", sessionID: "s", jobs: [ChatJob(id: "j", kind: "monitor", description: "tail", status: "running", startedAt: 1)]))
        #expect(ChatWatchNews.decode(#"{"type":"hello"}"#) == nil)
        #expect(ChatWatchNews.decode("not json") == nil)
    }

    @Test func backgroundWorkIsFollowedToItsEnd() {
        var r = ChatReply()
        r.apply(#"{"type":"assistant","message":{"content":[{"type":"tool_use","id":"t1","name":"Monitor","input":{"description":"watch the build","command":"tail -f log"}},{"type":"tool_use","id":"t2","name":"Bash","input":{"command":"make","run_in_background":true}},{"type":"tool_use","id":"t3","name":"Bash","input":{"command":"ls"}}]}}"#)
        r.apply(#"{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"t1","content":"started"},{"type":"tool_result","tool_use_id":"t2","content":"started"},{"type":"tool_result","tool_use_id":"t3","content":"a b"}]}}"#)
        #expect(r.steps.first { $0.id == "tool:t1" }?.text == "watch the build\ntail -f log")
        #expect(r.steps.map(\.state) == [.background, .background, .succeeded])
        // The job's report ends the call that started it, and shows once as a notice.
        r.apply(#"{"type":"user","message":{"content":"<task-notification><task-id>b1</task-id><tool-use-id>t2</tool-use-id><status>completed</status><summary>make finished</summary></task-notification>"}}"#)
        r.apply(#"{"type":"user","message":{"content":"<task-notification><task-id>b1</task-id><tool-use-id>t2</tool-use-id><status>completed</status><summary>make finished</summary></task-notification>"}}"#)
        #expect(r.steps.first { $0.id == "tool:t2" }?.state == .succeeded)
        #expect(r.steps.filter { $0.kind == .notice }.map(\.text) == ["make finished"])
        r.apply(#"{"type":"system","subtype":"task_notification","task_id":"m1","tool_use_id":"t1","status":"stopped","summary":"monitor ended"}"#)
        #expect(r.steps.first { $0.id == "tool:t1" }?.state == .stopped)
        r.apply(#"{"type":"notice","text":"Build is green"}"#)
        #expect(r.steps.last?.kind == .notice && r.steps.last?.text == "Build is green")
    }

    @Test func aJobListEndsTheRowsStillInTheBackground() {
        let steps = [ChatStep(id: "tool:t1", kind: .tool, state: .background), ChatStep(id: "tool:t2", kind: .tool, state: .background), ChatStep(id: "tool:t3", kind: .tool, state: .succeeded)]
        let jobs = [ChatJob(id: "a", kind: "bash", status: "failed", startedAt: 1, toolUseId: "t1"), ChatJob(id: "b", kind: "monitor", status: "running", startedAt: 1, toolUseId: "t2")]
        #expect(ChatJob.apply(jobs, to: steps).map(\.state) == [.failed, .background, .succeeded])
        #expect(ChatJob.endState("killed") == .stopped && ChatJob.endState("running") == nil)
    }

    @Test func aTaskNotificationReadsAsItsLine() {
        let n = ChatNotice.parse("  <task-notification><task-id>m</task-id><summary>CPU watch</summary><event>load 3.2\nmore</event></task-notification>")
        #expect(n?.line == "CPU watch: load 3.2" && n?.status == nil && n?.detail == "CPU watch\nload 3.2\nmore")
        #expect(ChatNotice.parse("hello") == nil)
        #expect(ChatNotice.parse("<task-notification><task-id>x</task-id></task-notification>")?.line == "x")
    }

    @Test func theCatalogueCarriesAnAgentsChoices() throws {
        let agents = #"{"agents":[{"id":"notes/writer","app":"notes","name":"writer","title":"Writer","runtime":"claude","modelOptions":[{"value":"claude/basic","runtime":"claude","tier":"basic","model":"haiku"}]},{"id":"space/assistant","app":"space","name":"assistant","title":"Assistant","modelOptions":"nope"}]}"#
        let c = try Catalogue.decode(CataloguePayload(apps: Data(#"{"ok":true,"apps":[]}"#.utf8), agents: Data(agents.utf8),
                                                      widgets: Data(#"{"ok":true,"widgets":[]}"#.utf8), peers: nil, layout: nil, router: nil, fetchedAt: Date()))
        let writer = c.agents.first { $0.ref == "notes/writer" }?.agent
        #expect(writer?.modelOptions?.map(\.value) == ["claude/basic"] && writer?.runtime == "claude")
        let assistant = c.agents.first { $0.ref == "space/assistant" }?.agent
        #expect(assistant != nil && assistant?.modelOptions == nil && assistant?.app == "space")
    }

    @Test func voiceFallsBackToAClip() {
        #expect(VoiceRoutes.canTranscribe(Data(#"{"ok":true,"transcribe":true}"#.utf8)))
        #expect(!VoiceRoutes.canTranscribe(Data(#"{"ok":true}"#.utf8)) && !VoiceRoutes.canTranscribe(Data("x".utf8)))
        #expect(VoiceRoutes.transcribed(Data(#"{"text":"  hello  "}"#.utf8)) == "hello")
        #expect(VoiceRoutes.transcribed(Data(#"{"text":null}"#.utf8)) == nil)
        #expect(VoiceRoutes.linkEnd(status: 401, ready: false) == .signIn)
        #expect(VoiceRoutes.linkEnd(status: 403, ready: true) == .signIn)
        #expect(VoiceRoutes.linkEnd(status: 503, ready: false) == .clip)
        #expect(VoiceRoutes.linkEnd(status: nil, ready: false) == .clip)
        #expect(VoiceRoutes.linkEnd(status: nil, ready: true) == .fail)
        let pcm = Data([1, 2, 3, 4])
        let wav = VoiceRoutes.wav(pcm)
        #expect(wav.count == 48)
        #expect(Array(wav.prefix(4)) == Array("RIFF".utf8) && Array(wav[8..<16]) == Array("WAVEfmt ".utf8))
        #expect(Array(wav[4..<8]) == [40, 0, 0, 0])
        // PCM, mono, 16 kHz, 32000 B/s, block 2, 16 bits.
        #expect(Array(wav[20..<36]) == [1, 0, 1, 0, 0x80, 0x3E, 0, 0, 0, 0x7D, 0, 0, 2, 0, 16, 0])
        #expect(Array(wav[36..<44]) == Array("data".utf8) + [4, 0, 0, 0] && wav.suffix(4) == pcm)
        #expect(VoiceRoutes.maxClip == 90 * 32000)
    }
}
