#if DEBUG
import Foundation

/// A scripted walk through the chat or the Orders page for live checks, from the environment of a
/// debug build: `AISPACE_CHAT_SCRIPT` (with `AISPACE_HUB=chat:<agent key>`) and
/// `AISPACE_ORDERS_SCRIPT` (with `AISPACE_HUB=orders`). Steps are separated by `;` and call what the
/// page's own controls call, so a check without a tap tool goes through the same store code:
///
/// chat:   `model=<value>` `perm=readOnly|editFiles|all` `send=<text>` `allow` `deny`
///         `answer=<option>` (the waiting question's first) `delegation` (open the reply's
///         delegation over the chat) `stop` `open=<sid>` `new`
/// orders: `order=<text>` (a new order; the topic it makes is the one after) `say=<text>` (the
///         topic's composer: added to a running turn, else a new order in it) `allow` `deny` `stop`
/// both:   `wait=running|idle|approval|question|delegation` (up to 60 s) `sleep=<seconds>`
///
/// `AISPACE_DELEGATION_STOP=1` presses Stop on a delegation page opened over the chat once it runs.
enum DebugScript {
    static var stopDelegationOnOpen: Bool { ProcessInfo.processInfo.environment["AISPACE_DELEGATION_STOP"] == "1" }

    private static func steps(_ script: String) -> [(String, String)] {
        script.split(separator: ";").map { s in
            let parts = s.split(separator: "=", maxSplits: 1).map(String.init)
            return (parts[0].trimmingCharacters(in: .whitespaces), parts.count > 1 ? parts[1] : "")
        }
    }

    /// An approval step's request id (the step's id is `approval:<id>`).
    private static func rid(_ step: String) -> String { step.hasPrefix("approval:") ? String(step.dropFirst(9)) : step }

    private static func until(_ ok: @MainActor () -> Bool) async {
        for _ in 0..<600 {
            if await ok() { return }
            try? await Task.sleep(nanoseconds: 100_000_000)
        }
        NSLog("ai-space: script wait timed out")
    }

    @MainActor static func chat(_ script: String, _ chat: ChatStore) async {
        func waiting(_ question: Bool) -> (String, ChatAsk?)? {
            guard let b = chat.bubbles.last(where: { !$0.isUser && $0.live }),
                  let s = b.steps.last(where: { $0.kind == .approval && $0.state == .waiting }) else { return nil }
            let ask = b.asks[s.id]
            return (ask != nil) == question ? (s.id, ask) : nil
        }
        for (verb, arg) in steps(script) {
            NSLog("ai-space: chat script %@ %@", verb, arg)
            switch verb {
            case "model": chat.pickModel(arg)
            case "perm": if let p = ChatPermission(rawValue: arg) { await chat.pickPermission(p) }
            case "send": chat.send(text: arg)
            case "allow", "deny":
                if let (id, _) = waiting(false) { NSLog("ai-space: answer %@", await chat.answer(rid(id), allow: verb == "allow") ?? "ok") }
            case "answer":
                if let (id, ask) = waiting(true), let q = ask?.questions.first {
                    NSLog("ai-space: answer %@", await chat.answer(rid(id), allow: true, answers: [q.id: [arg]]) ?? "ok")
                }
            case "delegation":
                let all: [ChatStep] = chat.bubbles.flatMap(\.steps)
                let step: ChatStep? = all.last { $0.kind == .delegation }
                var id: Int? = step?.delegationID
                if id == nil, let data = step?.output.data(using: .utf8) { id = (try? JSONDecoder().decode(DelegationView.self, from: data))?.id }
                if let id { chat.delegationShown = ChatDelegationRef(id: id) }
            case "stop": chat.stop()
            case "open": await chat.open(ChatSessionInfo(sid: arg))
            case "new": chat.newChat()
            case "wait":
                switch arg {
                case "running": await until { chat.isRunning }
                case "idle": await until { !chat.isRunning }
                case "approval": await until { waiting(false) != nil }
                case "question": await until { waiting(true) != nil }
                case "delegation": await until { chat.bubbles.contains { $0.steps.contains { $0.kind == .delegation } } }
                default: break
                }
            case "sleep": try? await Task.sleep(nanoseconds: UInt64((Double(arg) ?? 1) * 1_000_000_000))
            default: NSLog("ai-space: unknown chat script step %@", verb)
            }
        }
        NSLog("ai-space: chat script done")
    }

    @MainActor static func orders(_ script: String, _ store: OrdersStore) async {
        var topic: Int?
        let run = store.leadRun
        func waiting(_ question: Bool) -> String? {
            guard let s = run.steps.last(where: { $0.kind == .approval && $0.state == .waiting }) else { return nil }
            return (run.asks[s.id] != nil) == question ? s.id : nil
        }
        for (verb, arg) in steps(script) {
            NSLog("ai-space: orders script %@ %@", verb, arg)
            switch verb {
            case "order":
                store.setText(arg, nil)
                topic = await store.sendOrder(nil, when: .now)
                NSLog("ai-space: order topic %@ %@", String(describing: topic), store.boxError ?? "")
                // The order's answer may not name its topic yet: the newest topic is the one it opened.
                if topic == nil {
                    for _ in 0..<30 where topic == nil {
                        await store.refresh()
                        topic = store.topics.map(\.id).max()
                        if topic == nil { try? await Task.sleep(nanoseconds: 300_000_000) }
                    }
                }
                if let topic { store.path = [.topic(topic)] }
            case "say":
                guard let id = topic, let t = store.topic(id) else { break }
                store.setText(arg, t)
                _ = await store.sendOrder(t, when: store.sendWhen(t))
            case "allow", "deny":
                if let id = waiting(false) { NSLog("ai-space: answer %@", await run.answer(rid(id), allow: verb == "allow", answers: nil) ?? "ok") }
            case "stop":
                if let id = topic, let t = store.topic(id) { await store.stopLead(t) }
            case "wait":
                switch arg {
                case "running": await until { run.live }
                case "idle": await until { !run.live }
                case "approval": await until { waiting(false) != nil }
                case "question": await until { waiting(true) != nil }
                default: break
                }
            case "sleep": try? await Task.sleep(nanoseconds: UInt64((Double(arg) ?? 1) * 1_000_000_000))
            default: NSLog("ai-space: unknown orders script step %@", verb)
            }
        }
        NSLog("ai-space: orders script done")
    }
}
#endif
