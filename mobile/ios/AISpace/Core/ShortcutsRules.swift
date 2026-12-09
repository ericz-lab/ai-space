import Foundation

/// The Shortcuts page (docs/shortcuts.md#user-experience, src/web/Shortcuts.tsx): which actions it
/// lists for a search, how a run's line reads, when a run can be retried; and the command box's
/// last layer, the model's reading of a longer sentence (docs/shortcuts.md#model-interpretation,
/// src/space/shortcuts/interpret.ts). Foundation only.
enum ShortcutsRules {
    /// The actions that can run, narrowed by the search: one the catalogue marks unavailable is left
    /// out until something provides it. The search reads the titles, description, app and keywords
    /// in every language.
    static func shown(_ actions: [ShortcutAction], query: String, lang: String = Lang.current) -> [ShortcutAction] {
        let needle = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return actions.filter { a in
            guard a.available else { return false }
            guard !needle.isEmpty else { return true }
            var words = [a.displayTitle, a.displayDescription ?? "", a.title, a.app ?? ""] + (a.keywords ?? [])
            for t in (a.i18n ?? [:]).values { words += [t.title ?? ""] + (t.keywords ?? []) }
            return words.contains { $0.lowercased().contains(needle) }
        }
    }

    /// The catalogue's action a run was made by: same id, same machine.
    static func action(of run: ShortcutRun, in actions: [ShortcutAction]) -> ShortcutAction? {
        actions.first { $0.id == run.action && ($0.peer ?? "") == (run.peer ?? "") }
    }

    /// The arguments of a run on one line, as typed; a task run's task.
    static func summary(_ run: ShortcutRun) -> String {
        if run.result?.kind == "task", let task = run.result?.task { return task }
        let values = (run.args ?? [:]).sorted { $0.key < $1.key }.map(\.value.compact).filter { !$0.isEmpty && $0 != "null" }
        return String(values.joined(separator: " · ").prefix(80))
    }

    /// A failed run may be sent again unless it ran a task; one whose answer was lost only when its
    /// provider recognises a repeated request (src/web/ActionRunner.tsx `RunCard`).
    static func retryable(_ run: ShortcutRun, action: ShortcutAction?) -> Bool {
        if run.status == "error" { return run.effect != "run" }
        return run.status == "unknown" && action?.idempotent == true
    }

    /// Recent runs are followed every 2 seconds while one runs, every 15 otherwise.
    static func pollInterval(_ runs: [ShortcutRun]) -> Double {
        runs.contains { $0.status == "running" } ? 2 : 15
    }

    // MARK: Model interpretation

    /// Interpretation starts at six units for Chinese or mixed text, four for text in Latin letters alone.
    static let minUnits = 6
    static let minWordsLatin = 4
    /// The model is asked after a longer pause than the deterministic resolver.
    static let guessDelay: Double = 0.6

    /// How long the text is, as a person counts it: a run of Latin letters and digits (`meeting`,
    /// `2026`, `15:30`, `12pm`) is one unit, any other letter (a Chinese character) is one; spaces
    /// and punctuation do not count (interpret.ts `countUnits`).
    static func countUnits(_ text: String) -> Int {
        var count = 0
        var inRun = false
        var lastWasDigit = false
        let scalars = Array(text.unicodeScalars)
        for (i, u) in scalars.enumerated() {
            let digit = CharacterSet.decimalDigits.contains(u) && u.isASCII
            let latin = isLatinLetter(u) || u == "'" || u == "-"
            // A separator between digits (`15:30`, `1,234.5`) keeps the run going.
            let joiner = (u == "." || u == "," || u == ":") && lastWasDigit && i + 1 < scalars.count
                && CharacterSet.decimalDigits.contains(scalars[i + 1]) && scalars[i + 1].isASCII
            if digit || latin || (joiner && inRun) {
                if !inRun { count += 1; inRun = true }
            } else {
                inRun = false
                switch u.properties.generalCategory {
                case .nonspacingMark, .spacingMark, .enclosingMark: count += 1
                default: if u.properties.isAlphabetic { count += 1 }
                }
            }
            lastWasDigit = digit
        }
        return count
    }

    private static func isLatinLetter(_ u: Unicode.Scalar) -> Bool {
        guard u.properties.isAlphabetic else { return false }
        // Basic Latin, Latin-1, Latin Extended A/B and Additional: the Latin script's letters.
        switch u.value {
        case 0x41...0x5A, 0x61...0x7A, 0xAA, 0xBA, 0xC0...0x24F, 0x1E00...0x1EFF, 0xFF21...0xFF3A, 0xFF41...0xFF5A: return true
        default: return false
        }
    }

    /// Arithmetic the box answers itself: digits and operators only, with at least one operator
    /// (a close reading of calc.ts `isExpression`; the server's own check stays the last word).
    static func looksLikeArithmetic(_ text: String) -> Bool {
        let src = text.applyingTransform(.fullwidthToHalfwidth, reverse: false) ?? text
        let allowed = CharacterSet(charactersIn: "0123456789.,+-*/^%×÷() \t")
        guard src.unicodeScalars.allSatisfy({ allowed.contains($0) }), src.contains(where: \.isNumber) else { return false }
        let body = src.trimmingCharacters(in: .whitespaces).drop { $0 == "-" || $0 == "+" }
        return body.contains { "-+*/^%×÷(".contains($0) }
    }

    /// Whether the text is worth a model call: long enough and not arithmetic. A conversion the
    /// box reads itself is skipped by the Space (`skipped: true`), and its row hides the line.
    static func wantsInterpretation(_ text: String) -> Bool {
        let q = text.trimmingCharacters(in: .whitespacesAndNewlines)
        let latinOnly = !q.unicodeScalars.contains { $0.properties.isAlphabetic && !isLatinLetter($0) }
        return countUnits(q) >= (latinOnly ? minWordsLatin : minUnits) && !looksLikeArithmetic(q)
    }
}

/// The model's reading of a sentence (`POST /api/shortcuts/interpret`): an action with its form
/// filled, or an agent intent. Only a suggestion: nothing runs until the person submits the form
/// or picks the agent.
enum ShortcutInterpretation: Decodable, Equatable {
    case action(key: String, action: ShortcutAction, args: [String: JSONValue])
    case agent(ShortcutAgentIntent)

    private enum Keys: String, CodingKey { case kind, key, action, args, intent }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Keys.self)
        switch try c.decode(String.self, forKey: .kind) {
        case "action":
            let action = try c.decode(ShortcutAction.self, forKey: .action)
            self = .action(key: try c.decodeIfPresent(String.self, forKey: .key) ?? "model:\(action.key)", action: action,
                           args: try c.decodeIfPresent([String: JSONValue].self, forKey: .args) ?? [:])
        case "agent":
            self = .agent(try c.decode(ShortcutAgentIntent.self, forKey: .intent))
        default:
            throw DecodingError.dataCorruptedError(forKey: .kind, in: c, debugDescription: "unknown interpretation")
        }
    }

    static func == (a: Self, b: Self) -> Bool {
        switch (a, b) {
        case let (.action(k1, _, _), .action(k2, _, _)): return k1 == k2
        case let (.agent(i1), .agent(i2)): return i1.id == i2.id
        default: return false
        }
    }

    /// The answer's suggestion; nil when the Space skipped the text, the call failed, or the model found nothing.
    static func read(_ data: Data) -> ShortcutInterpretation? {
        struct Body: Decodable { var interpretation: ShortcutInterpretation? }
        return (try? JSONDecoder().decode(Body.self, from: data))?.interpretation
    }

    /// The guess's row is shown last, unless an agent row above already names the same intent.
    func shown(beside agents: [ShortcutAgentIntent]) -> Bool {
        if case .agent(let intent) = self { return !agents.contains { $0.id == intent.id } }
        return true
    }
}
