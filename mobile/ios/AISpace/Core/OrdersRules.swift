import Foundation

/// The Orders page's rules without a view (src/web/orders-rules.ts, whose tests are ported to
/// AISpaceTests/OrdersRulesTests.swift): how the topics are grouped, which delegations nest under a
/// topic and in what order, what opens first and what stays open when the list changes, the lines
/// rows and cards show, unread topics, search, the board's cards, the composer's commands, the
/// lead's runtime and what it can take, short times. The words they make are in both languages
/// (`OrdersWords`), from src/web/messages.ts.
enum OrdersRules {
    static let directorAgent = "space/director"
    /// The lead of a topic from an older Space that names none.
    static let directorLead = LeadView(agent: directorAgent, role: "director", title: "Director", i18n: ["zh": LocalizedText(title: "总管")], permission: .ask)

    static func lead(of topic: TopicView) -> LeadView { topic.lead ?? directorLead }

    /// A member's name in the language, looked up by role in the current team (so a delegation or a
    /// topic stored with the English title is drawn as 工程师 in Chinese), else the stored name.
    static func memberName(_ lang: String, _ members: [OrdersMember], role: String, fallback: String) -> String {
        guard !role.isEmpty, let m = members.first(where: { $0.role == role }) else { return fallback }
        return m.name(lang)
    }

    /// A delegate's name: the team member's, localized, else the delegation's stored title, role or agent.
    static func delegateLabel(_ lang: String, _ members: [OrdersMember], _ d: DelegationView) -> String {
        let stored = !d.to.title.isEmpty ? d.to.title : !d.to.role.isEmpty ? d.to.role : d.to.agent
        return memberName(lang, members, role: d.to.role, fallback: stored)
    }

    /// The machine of a member on another machine (`<peer>/<app>/<agent>`); empty for this Space's.
    static func machine(of agent: String) -> String {
        let parts = agent.split(separator: "/", omittingEmptySubsequences: false)
        return parts.count == 3 ? String(parts[0]) : ""
    }

    /// The route base of `<app>/<agent>` on this Space, or on the peer `machine` names.
    static func agentPath(_ agent: String, machine: String? = nil) -> String {
        let parts = agent.split(separator: "/", omittingEmptySubsequences: false).map(String.init)
        let app = parts.first ?? "", name = parts.count > 1 ? parts[1] : ""
        let peer = (machine ?? "").isEmpty ? "/api" : "/api/peers/\(SpacePath.escape(machine!))"
        return "\(peer)/agents/\(SpacePath.escape(app))/\(SpacePath.escape(name))"
    }

    // MARK: Groups and order

    /// The left column's groups, in this order.
    enum Group: String { case needs, working, ended }

    /// The one status glyph set: working, needs you, done, failed, idle.
    enum Glyph: Equatable { case working, needs, done, failed, idle }

    static func glyph(_ state: TopicState) -> Glyph {
        switch state {
        case .working: return .working
        case .needsYou: return .needs
        case .done: return .done
        case .failed: return .failed
        }
    }

    static func glyph(_ state: DelegationView.State) -> Glyph {
        switch state {
        case .running: return .working
        case .waiting: return .needs
        case .done: return .done
        case .stopped: return .idle
        case .error, .timeout, .interrupted: return .failed
        }
    }

    private static func group(of state: TopicState) -> Group {
        switch state {
        case .needsYou: return .needs
        case .working: return .working
        case .done, .failed: return .ended
        }
    }

    /// Unix ms of an instant, 0 for none or an unreadable one.
    static func time(_ iso: String?) -> Double {
        guard let iso, let d = ISO8601.parse(iso) else { return 0 }
        return d.timeIntervalSince1970 * 1000
    }

    /// The topics under their group: needs you, working, ended (done and failed); most recently
    /// active first; empty groups left out.
    static func groups(_ topics: [TopicView]) -> [(group: Group, topics: [TopicView])] {
        let sorted = topics.sorted { a, b in
            let ta = time(a.lastActiveAt), tb = time(b.lastActiveAt)
            return ta != tb ? ta > tb : a.id > b.id
        }
        return [Group.needs, .working, .ended].map { g in (g, sorted.filter { group(of: $0.state) == g }) }.filter { !$0.1.isEmpty }
    }

    /// Ended topics split by the local day: today's and earlier ones, each most recent first.
    static func endedSplit(_ ended: [TopicView], now: Date = Date(), calendar: Calendar = .current) -> (today: [TopicView], earlier: [TopicView]) {
        let start = calendar.startOfDay(for: now).timeIntervalSince1970 * 1000
        return (ended.filter { time($0.lastActiveAt) >= start }, ended.filter { time($0.lastActiveAt) < start })
    }

    /// Earlier ended topics fold away when there are more than this many.
    static let earlierFold = 8

    private static func rank(_ d: DelegationView) -> Int { d.state == .waiting ? 0 : d.state == .running ? 1 : 2 }

    /// A topic's delegations: waiting first, then running (each newest started first), then ended
    /// ones by when they ended, newest first.
    static func orderDelegations(_ delegations: [DelegationView]) -> [DelegationView] {
        delegations.sorted { a, b in
            if rank(a) != rank(b) { return rank(a) < rank(b) }
            let ta = rank(a) == 2 ? time(a.endedAt ?? a.createdAt) : time(a.createdAt)
            let tb = rank(b) == 2 ? time(b.endedAt ?? b.createdAt) : time(b.createdAt)
            return ta != tb ? ta > tb : a.id > b.id
        }
    }

    /// The delegations nested under a topic's row: those that have not ended.
    static func runningDelegations(_ topic: TopicView) -> [DelegationView] {
        orderDelegations(topic.delegations ?? []).filter { !$0.ended }
    }

    /// What opens first: the first topic that needs the person, else the first working one, else the most recent.
    static func defaultTopic(_ topics: [TopicView]) -> Int? { groups(topics).first?.topics.first?.id }

    /// What the page has open.
    enum Selection: Hashable {
        case newOrder
        case topic(Int)
        case delegation(topic: Int, delegation: Int)
    }

    /// What stays open once the list changed: a topic that left it (archived, deleted) closes, and
    /// a delegation its topic no longer lists falls back to the topic.
    static func resolve(_ sel: Selection?, _ topics: [TopicView]) -> Selection? {
        switch sel {
        case nil, .newOrder?: return sel
        case .topic(let id)?: return topics.contains { $0.id == id } ? sel : nil
        case .delegation(let t, let d)?:
            guard let topic = topics.first(where: { $0.id == t }) else { return nil }
            return (topic.delegations ?? []).contains { $0.id == d } ? sel : .topic(t)
        }
    }

    // MARK: Words of a conversation

    private static func regex(_ pattern: String, _ options: NSRegularExpression.Options = []) -> NSRegularExpression {
        // The patterns are constants of this file.
        try! NSRegularExpression(pattern: pattern, options: options)
    }

    private static func replace(_ text: String, _ re: NSRegularExpression, with template: String) -> String {
        re.stringByReplacingMatches(in: text, range: NSRange(text.startIndex..., in: text), withTemplate: template)
    }

    private static let statusLine = regex(#"^\s*[〔\[【]\s*(?:状态|狀態|status)\s*[:：]\s*(working|needs-you|done|failed)\b[^〕\]】\n]*[〕\]】]\s*$"#, [.caseInsensitive])
    private static let statusTail = regex(#"(^|\n)[ \t]*[〔【\[][ \t]*(?:状态?|狀態?|s(?:t(?:a(?:t(?:u(?:s)?)?)?)?)?)?(?:[ \t]*[:：][^\n〕\]】]{0,20})?$"#, [.caseInsensitive])
    private static let orderLabel = regex(#"^〔Order #\d+[^〕]*〕\n?"#, [.anchorsMatchLines])

    /// The reply without the Director's status line (src/space/orders/status.ts `stripStatus`).
    static func stripStatus(_ text: String) -> String {
        var lines = text.replacingOccurrences(of: #"\s+$"#, with: "", options: .regularExpression).components(separatedBy: "\n")
        if let last = lines.last, statusLine.firstMatch(in: last, range: NSRange(last.startIndex..., in: last)) != nil {
            lines.removeLast()
            while let l = lines.last, l.trimmingCharacters(in: .whitespaces).isEmpty { lines.removeLast() }
        }
        return lines.joined(separator: "\n")
    }

    /// The Director's words without the status line, also while it is still being written.
    static func liveWords(_ text: String) -> String { replace(stripStatus(text), statusTail, with: "") }

    /// A person's message without the order labels the turn message carries.
    static func personWords(_ text: String) -> String {
        replace(text, orderLabel, with: "").trimmingCharacters(in: .whitespacesAndNewlines)
    }

    /// The first line of a text that has words, without a Markdown heading's, list's, bold or code mark.
    static func firstWords(_ text: String) -> String {
        let line = text.components(separatedBy: "\n").first { !$0.trimmingCharacters(in: .whitespaces).isEmpty } ?? ""
        return line.trimmingCharacters(in: .whitespaces)
            .replacingOccurrences(of: #"^(?:#{1,6}\s+|[-*+]\s+|>\s*)"#, with: "", options: .regularExpression)
            .replacingOccurrences(of: #"\*\*|__|`"#, with: "", options: .regularExpression)
            .trimmingCharacters(in: .whitespaces)
    }

    /// A question or a plan as plain words on one line: Markdown's heading, list and emphasis marks taken out.
    static func plainWords(_ text: String) -> String {
        text.replacingOccurrences(of: #"(^|\s)(?:#{1,6}|[-*+]|>)\s+"#, with: "$1", options: .regularExpression)
            .replacingOccurrences(of: #"\*\*|__|`"#, with: "", options: .regularExpression)
            .replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
            .trimmingCharacters(in: .whitespaces)
    }

    /// A run's latest step as one line: a tool's or an approval's name, else the first line of its text.
    static func stepLine(_ steps: [ChatStep]) -> String {
        for s in steps.reversed() {
            let line: String
            switch s.kind {
            case .tool, .approval:
                let name = s.title.trimmingCharacters(in: .whitespaces)
                line = name.isEmpty ? firstWords(s.text) : name
            case .delegation: line = ""
            default:
                let words = firstWords(s.text)
                line = words.isEmpty ? s.title.trimmingCharacters(in: .whitespaces) : words
            }
            if !line.isEmpty { return line }
        }
        return ""
    }

    /// An ended delegation's result as one line: the first line of its last result note.
    static func resultLine(_ d: DelegationView) -> String {
        d.notes.last { $0.kind == "result" }.map { firstWords($0.text) } ?? ""
    }

    /// The marker a runtime writes as the person's message when a turn was stopped: not the person's words.
    static func isInterruptMark(_ text: String) -> Bool {
        text.trimmingCharacters(in: .whitespacesAndNewlines).range(of: #"^\[Request interrupted by user[^\]]*\]$"#, options: .regularExpression) != nil
    }

    /// The delegation a delivered result is about, from its first line (`〔Delegation #3 · engineer · done〕`).
    static func resultHeader(_ text: String) -> (id: Int, role: String, state: String)? {
        let t = String(text.drop { $0.isWhitespace || $0.isNewline })
        guard let m = regex(#"^〔Delegation #(\d+) · ([a-z][a-z0-9-]*) · ([a-z]+)〕"#).firstMatch(in: t, range: NSRange(t.startIndex..., in: t)),
              let a = Range(m.range(at: 1), in: t), let b = Range(m.range(at: 2), in: t), let c = Range(m.range(at: 3), in: t) else { return nil }
        return (Int(t[a]) ?? 0, String(t[b]), String(t[c]))
    }

    /// A delivered result's body, without its header line.
    static func resultBody(_ text: String) -> String {
        String(text.drop { $0.isWhitespace || $0.isNewline }).replacingOccurrences(of: #"^〔[^〕]*〕\s*"#, with: "", options: .regularExpression)
    }

    /// A session's transcript up to a turn still running on it (src/web/run-follow.ts `historyBeforeRun`):
    /// cut at the last of the person's messages that holds the run's message.
    static func historyBeforeRun(_ history: [ChatStored], message: String?) -> [ChatStored] {
        let own = (message ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard !own.isEmpty, let at = history.lastIndex(where: { $0.role == "user" && ($0.text ?? "").contains(own) }) else { return history }
        return Array(history[..<at])
    }

    // MARK: Orders added to a running turn

    private static func flat(_ s: String) -> String {
        personWords(s).replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression).trimmingCharacters(in: .whitespaces)
    }

    /// The orders added to a running turn (steered, or sent now from the queue) that the transcript
    /// does not hold: `after` maps the index of the history's user message that started their turn
    /// to them; `live` are those of the turn running now, apart from the message that started it.
    static func steeredOrders(_ history: [ChatStored], _ orders: [OrderView], live: (runId: String?, message: String?)? = nil) -> (after: [Int: [OrderView]], live: [OrderView]) {
        let users = history.enumerated().compactMap { i, m in m.role == "user" ? (i, flat(m.text ?? "")) : nil }
        func holds(_ o: OrderView) -> [Int] {
            let f = flat(o.text)
            return f.isEmpty ? [] : users.filter { $0.1.contains(f) }.map(\.0)
        }
        var byRun: [(String, [OrderView])] = []
        for o in orders {
            guard let run = o.runId, !o.waiting, o.queued != true else { continue }
            if let i = byRun.firstIndex(where: { $0.0 == run }) { byRun[i].1.append(o) } else { byRun.append((run, [o])) }
        }
        var after: [Int: [OrderView]] = [:]
        var liveOut: [OrderView] = []
        for (run, group) in byRun {
            let missing = group.filter { holds($0).isEmpty }
            if missing.isEmpty { continue }
            if let liveRun = live?.runId, run == liveRun {
                let started = flat(live?.message ?? "")
                liveOut += missing.filter { !(started.isEmpty == false && started.contains(flat($0.text))) }
                continue
            }
            let anchors = group.flatMap(holds)
            guard let at = anchors.max() else { continue }
            after[at, default: []] += missing
        }
        return (after, liveOut)
    }

    // MARK: A delegate's conversation

    /// A delegation's brief as the delegate's session holds it: the message starts (after any note
    /// the platform put before it) with `〔Delegation #3 · from the Director〕`. Nil for a message
    /// without one (the person typed it in the delegate's own chat).
    static func parseBrief(_ text: String) -> (id: Int, from: String, text: String)? {
        guard let m = regex(#"(?:^|\n)〔Delegation #(\d+) · from ([^〕\n]+)〕[ \t]*\n?"#).firstMatch(in: text, range: NSRange(text.startIndex..., in: text)),
              let whole = Range(m.range, in: text), let a = Range(m.range(at: 1), in: text), let b = Range(m.range(at: 2), in: text) else { return nil }
        return (Int(text[a]) ?? 0, text[b].trimmingCharacters(in: .whitespaces), text[whole.upperBound...].trimmingCharacters(in: .whitespacesAndNewlines))
    }

    /// The messages added to a delegation (`say` notes) that none of `texts` holds.
    static func missingSays(_ notes: [DelegationNote], _ texts: [String]) -> [DelegationNote] {
        let held = texts.map(flat).filter { !$0.isEmpty }
        return notes.filter { n in n.kind == "say" && !flat(n.text).isEmpty && !held.contains { $0.contains(flat(n.text)) } }
    }

    // MARK: Search and moving through the list

    /// The topics whose title, summary or lead's name holds every word of the query, any case.
    static func search(_ topics: [TopicView], _ query: String) -> [TopicView] {
        let words = query.lowercased().split(whereSeparator: \.isWhitespace).map(String.init)
        guard !words.isEmpty else { return topics }
        return topics.filter { t in
            let hay = [t.title, t.summary, t.lead?.title ?? "", t.lead?.i18n?["zh"]?.title ?? ""].joined(separator: "\n").lowercased()
            return words.allSatisfy { hay.contains($0) }
        }
    }

    /// The topics in the order the list shows them.
    static func listOrder(_ topics: [TopicView]) -> [TopicView] { groups(topics).flatMap(\.topics) }

    /// The topic before or after the open one (the first or last when none is open); nil when there is none.
    static func neighbour(_ topics: [TopicView], _ current: Int?, step: Int) -> Int? {
        let ids = listOrder(topics).map(\.id)
        guard !ids.isEmpty else { return nil }
        guard let current, let at = ids.firstIndex(of: current) else { return step == 1 ? ids.first : ids.last }
        let next = at + step
        return ids.indices.contains(next) ? ids[next] : nil
    }

    /// The next topic that needs the person after the open one, wrapping round; nil when none does.
    static func nextNeedsYou(_ topics: [TopicView], _ current: Int?) -> Int? {
        let needs = listOrder(topics).filter { $0.state == .needsYou }.map(\.id)
        guard !needs.isEmpty else { return nil }
        let at = current.flatMap { needs.firstIndex(of: $0) } ?? -1
        return needs[(at + 1) % needs.count]
    }

    // MARK: A row's second line and short times

    enum LineKind: Equatable { case asking, working, ended }

    private static func clip(_ s: String, _ n: Int) -> String { s.count > n ? String(s.prefix(n - 1)) + "…" : s }

    /// A topic row's second line: what it asks, who works on it, or how it ended, in a few words.
    static func topicLine(_ topic: TopicView, lang: String, members: [OrdersMember] = []) -> (kind: LineKind, text: String) {
        switch topic.state {
        case .needsYou:
            let text = topic.asking?.first.map(plainWords) ?? firstWords(topic.summary)
            return (.asking, clip(text, 120))
        case .working:
            let who = runningDelegations(topic).first.map { delegateLabel(lang, members, $0) } ?? lead(of: topic).name(lang)
            return (.working, OrdersWords.t("row.working", lang, ["who": who]))
        case .done, .failed:
            return (.ended, clip(firstWords(stripStatus(topic.summary)), 120))
        }
    }

    /// A short relative time for a row's corner: now, 5m, 3h, 2d, then the date.
    static func shortAgo(_ iso: String, lang: String, now: Date = Date()) -> String {
        let t = time(iso)
        guard t > 0 else { return "" }
        let ms = now.timeIntervalSince1970 * 1000 - t
        let m = Int((ms / 60_000).rounded(.down))
        if m < 1 { return OrdersWords.t("ago.now", lang) }
        if m < 60 { return OrdersWords.t("ago.m", lang, ["n": "\(m)"]) }
        let h = m / 60
        if h < 24 { return OrdersWords.t("ago.h", lang, ["n": "\(h)"]) }
        let d = h / 24
        if d < 7 { return OrdersWords.t("ago.d", lang, ["n": "\(d)"]) }
        let f = DateFormatter()
        f.locale = Locale(identifier: lang == "zh" ? "zh-CN" : "en")
        f.setLocalizedDateFormatFromTemplate("MMMd")
        return f.string(from: Date(timeIntervalSince1970: t / 1000))
    }

    /// A running turn's elapsed time as m:ss, or h:mm:ss past an hour.
    static func elapsed(since startMs: Double, now: Date = Date()) -> String {
        let s = max(0, Int(((now.timeIntervalSince1970 * 1000 - startMs) / 1000).rounded(.down)))
        let h = s / 3600, mm = (s % 3600) / 60, ss = s % 60
        return h > 0 ? String(format: "%d:%02d:%02d", h, mm, ss) : String(format: "%d:%02d", mm, ss)
    }

    // MARK: The lead's runtime and what it takes

    /// The runtime the lead's next turn runs on, as the server decides it: the conversation's, else
    /// the chosen model's, else the member's team model's, else (the Director) the runtime a new
    /// conversation starts on, else the agent's own runtime. Nil when nothing tells.
    static func leadRuntime(topicRuntime: String? = nil, chosenModel: String? = nil, memberModel: String? = nil, director: Bool = false,
                            directorRuntime: String? = nil, agentRuntime: String? = nil) -> String? {
        func prefix(_ v: String?) -> String? {
            guard let v, let slash = v.firstIndex(of: "/") else { return nil }
            return String(v[..<slash])
        }
        func some(_ v: String?) -> String? { (v ?? "").isEmpty ? nil : v }
        return some(topicRuntime) ?? prefix(chosenModel) ?? prefix(memberModel) ?? (director ? some(directorRuntime) : nil) ?? some(agentRuntime)
    }

    /// What a runtime takes; one the page does not know (or none) takes plan and effort, and an added message, as asked.
    static func features(_ caps: [String: ChatFeatures]?, _ runtime: String?) -> ChatFeatures {
        runtime.flatMap { caps?[$0] } ?? .all
    }

    static let efforts = ["low", "medium", "high", "xhigh", "max"]

    enum When: String { case now, queue }

    /// What sending the box's words does while a turn runs: add to it now, or queue for the next.
    static func sendWhen(running: Bool, canSteer: Bool, queue: Bool) -> When {
        guard running else { return .now }
        return queue || !canSteer ? .queue : .now
    }

    // MARK: The composer's commands

    enum Command: String, CaseIterable {
        case new, plan, model, effort, to, stop, queue, schedule, rename, archive, board, settings, help
    }

    /// The commands the box offers where it is, filtered by what was typed after `/`.
    static func slashMatches(_ typed: String, inTopic: Bool, running: Bool, effort: Bool) -> [Command] {
        let q = (typed.hasPrefix("/") ? String(typed.dropFirst()) : typed).lowercased()
        return Command.allCases.filter { c in
            if c == .to && inTopic { return false }
            if (c == .rename || c == .archive) && !inTopic { return false }
            if c == .stop && !running { return false }
            if c == .effort && !effort { return false }
            return c.rawValue.hasPrefix(q)
        }
    }

    /// `/<command> <words>` typed whole: the command and its words; nil for anything else.
    static func slashWithText(_ text: String) -> (command: Command, rest: String)? {
        let t = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let m = regex(#"^/([a-z]+)\s+([\s\S]+)$"#).firstMatch(in: t, range: NSRange(t.startIndex..., in: t)),
              let a = Range(m.range(at: 1), in: t), let b = Range(m.range(at: 2), in: t), let c = Command(rawValue: String(t[a])) else { return nil }
        return (c, t[b].trimmingCharacters(in: .whitespacesAndNewlines))
    }

    /// `/…` alone: the command being typed.
    static func slashQuery(_ text: String) -> String? {
        text.range(of: #"^/[a-zA-Z]*$"#, options: .regularExpression) != nil ? text : nil
    }

    /// `@…` alone: the member being typed, without the `@`.
    static func atQuery(_ text: String) -> String? {
        text.range(of: #"^@[^\s@]*$"#, options: .regularExpression) != nil ? String(text.dropFirst()) : nil
    }

    /// The members `@…` names: enabled ones whose role or title holds what was typed.
    static func atMatches(_ members: [OrdersMember], _ typed: String) -> [OrdersMember] {
        let q = typed.lowercased()
        return members.filter { m in
            m.enabled && (q.isEmpty || m.role.contains(q) || m.title.lowercased().contains(q) || (m.i18n?["zh"]?.title ?? "").contains(typed))
        }
    }

    // MARK: The board

    enum Column: String, CaseIterable { case needs, working, done }

    /// One unit of work on the board: a topic's lead turn, or a delegation.
    struct Card: Identifiable, Hashable {
        var key: String
        var column: Column
        var topic: TopicView
        var delegation: DelegationView?
        var agent: String
        var at: String
        var id: String { key }
    }

    /// The board's cards: each delegation that runs, waits or ended in the last 24 h, and each
    /// topic's lead turn when the topic needs the person (and no delegation of it waits), works
    /// (and no delegation of it runs or waits), or ended in the last 24 h. Newest first.
    static func boardCards(_ topics: [TopicView], now: Date = Date()) -> [Column: [Card]] {
        let nowMs = now.timeIntervalSince1970 * 1000, day = 24 * 3600_000.0
        var out: [Column: [Card]] = [.needs: [], .working: [], .done: []]
        for tp in topics {
            let ds = tp.delegations ?? []
            for d in ds {
                let column: Column? = d.state == .waiting ? .needs : d.state == .running ? .working : nowMs - time(d.endedAt ?? d.createdAt) <= day ? .done : nil
                guard let column else { continue }
                let agent = d.to.machine.isEmpty ? d.to.agent : "\(d.to.machine)/\(d.to.agent)"
                out[column, default: []].append(Card(key: "d\(d.id)", column: column, topic: tp, delegation: d, agent: agent, at: column == .done ? d.endedAt ?? d.createdAt : d.createdAt))
            }
            let waiting = ds.contains { $0.state == .waiting }, running = ds.contains { $0.state == .running }
            let column: Column?
            switch tp.state {
            case .needsYou: column = waiting ? nil : .needs
            case .working: column = running || waiting ? nil : .working
            case .done, .failed: column = nowMs - time(tp.lastActiveAt) <= day ? .done : nil
            }
            if let column { out[column, default: []].append(Card(key: "t\(tp.id)", column: column, topic: tp, agent: lead(of: tp).agent, at: tp.lastActiveAt)) }
        }
        for c in Column.allCases {
            out[c] = (out[c] ?? []).sorted { a, b in
                let ta = time(a.at), tb = time(b.at)
                return ta != tb ? ta > tb : a.key > b.key
            }
        }
        return out
    }

    /// The running cards that get a live stream: the first `max` working ones.
    static func liveKeys(_ cards: [Column: [Card]], max: Int = 8) -> Set<String> { Set((cards[.working] ?? []).prefix(max).map(\.key)) }

    enum MemberState: Equatable { case needs(Int), working(Int), idle }

    /// A member's state on the team strip: waiting for the person, working on n things, or idle.
    static func memberState(_ agent: String, _ cards: [Column: [Card]]) -> MemberState {
        let needs = (cards[.needs] ?? []).filter { $0.agent == agent }.count
        let working = (cards[.working] ?? []).filter { $0.agent == agent }.count
        if needs > 0 { return .needs(needs) }
        if working > 0 { return .working(working) }
        return .idle
    }

    /// A monogram for a name: its first character, upper case.
    static func monogram(_ name: String) -> String {
        name.trimmingCharacters(in: .whitespaces).first.map { String($0).uppercased() } ?? "?"
    }
}

/// What the person has seen, kept on the phone per Space (src/web/orders-rules.ts `SeenRecord`):
/// per topic the `lastActiveAt` seen when it was last open, and `since`, when the record began, so a
/// first opening does not mark everything unread.
struct OrdersSeen: Codable, Equatable {
    var since: String
    var topics: [String: String]

    /// At most this many topics are remembered, the most recently seen kept.
    static let max = 400

    static func empty(now: Date = Date()) -> OrdersSeen { OrdersSeen(since: OrdersSchedules.isoString(now), topics: [:]) }

    /// A stored record read back; anything unusable starts a new one.
    static func parse(_ data: Data?, now: Date = Date()) -> OrdersSeen {
        guard let data, let v = try? JSONDecoder().decode(OrdersSeen.self, from: data) else { return empty(now: now) }
        return v
    }

    /// Whether a topic changed since the person last had it open.
    func isUnread(id: Int, lastActiveAt: String) -> Bool {
        OrdersRules.time(lastActiveAt) > OrdersRules.time(topics[String(id)] ?? since)
    }

    /// The record with a topic seen as it is now; equal to this one when nothing changed.
    func marking(id: Int, lastActiveAt: String) -> OrdersSeen {
        let key = String(id)
        guard topics[key] != lastActiveAt else { return self }
        var next = topics
        next[key] = lastActiveAt
        if next.count > Self.max {
            let drop = next.keys.sorted { OrdersRules.time(next[$0]) < OrdersRules.time(next[$1]) }.prefix(next.count - Self.max)
            for k in drop { next[k] = nil }
        }
        return OrdersSeen(since: since, topics: next)
    }
}

/// The words the rules make, in English and Chinese (src/web/messages.ts `orders.*`).
enum OrdersWords {
    private static let table: [String: (en: String, zh: String)] = [
        "row.working": ("{who} is on it", "{who} 正在处理"),
        "ago.now": ("now", "刚刚"),
        "ago.m": ("{n}m", "{n} 分钟"),
        "ago.h": ("{n}h", "{n} 小时"),
        "ago.d": ("{n}d", "{n} 天"),
        "sched.dailyAt": ("Every day at {time}", "每天 {time}"),
        "sched.weekdaysAt": ("Every weekday at {time}", "每个工作日 {time}"),
        "sched.weeklyAt": ("Every {day} at {time}", "每{day} {time}"),
        "sched.everyHour": ("Every hour", "每小时"),
        "sched.everyHours": ("Every {n} hours", "每 {n} 小时"),
        "sched.everyMinutes": ("Every {n} minutes", "每 {n} 分钟"),
        "sched.onceOn": ("Once, {when}", "仅一次，{when}"),
        "sched.inZone": ("{text} ({zone})", "{text}（{zone}）"),
        "sched.day0": ("Sunday", "周日"), "sched.day1": ("Monday", "周一"), "sched.day2": ("Tuesday", "周二"),
        "sched.day3": ("Wednesday", "周三"), "sched.day4": ("Thursday", "周四"), "sched.day5": ("Friday", "周五"),
        "sched.day6": ("Saturday", "周六"),
    ]

    static func t(_ key: String, _ lang: String, _ args: [String: String] = [:]) -> String {
        guard let pair = table[key] else { return key }
        var out = lang == "zh" ? pair.zh : pair.en
        for (k, v) in args { out = out.replacingOccurrences(of: "{\(k)}", with: v) }
        return out
    }
}
