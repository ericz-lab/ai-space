import Foundation

/// The panel's appearance file (src/web/theme.ts): the colors it accepts, the overrides one may set per
/// light/dark mode, and the strict import and export of the theme in the web's own format
/// (`{format:"ai-space-panel-theme", version:1, mode, presetId, overrides:{light, dark}}`), so a theme
/// moves between a browser and this phone unchanged. Foundation only.

struct ThemeRGBA: Equatable {
    var r: Int, g: Int, b: Int
    var a: Double

    /// `0xRRGGBB`, ignoring alpha.
    var hex: UInt32 { UInt32(r) << 16 | UInt32(g) << 8 | UInt32(b) }
}

enum ThemeColor {
    private static let hexRE = try! NSRegularExpression(pattern: "^#([0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$")
    private static let rgbRE = try! NSRegularExpression(pattern: "^[rR][gG][bB][aA]?\\(\\s*(\\d{1,3})\\s*,\\s*(\\d{1,3})\\s*,\\s*(\\d{1,3})\\s*(?:,\\s*(\\d*\\.?\\d+)\\s*)?\\)$")

    /// Hex (#rgb, #rgba, #rrggbb, #rrggbbaa) or rgb()/rgba() with comma-separated numbers; nothing else.
    static func parse(_ value: Any?) -> ThemeRGBA? {
        guard let s = value as? String, s.count <= 40 else { return nil }
        let v = s.trimmingCharacters(in: .whitespaces)
        let range = NSRange(v.startIndex..., in: v)
        if let m = hexRE.firstMatch(in: v, range: range), let r = Range(m.range(at: 1), in: v) {
            let h = String(v[r])
            let full = h.count <= 4 ? h.map { "\($0)\($0)" }.joined() : h
            let chars = Array(full)
            func n(_ i: Int) -> Int { Int(String(chars[i..<i + 2]), radix: 16)! }
            let a = full.count == 8 ? (Double(n(6)) / 255 * 1000).rounded() / 1000 : 1
            return ThemeRGBA(r: n(0), g: n(2), b: n(4), a: a)
        }
        guard let m = rgbRE.firstMatch(in: v, range: range) else { return nil }
        func group(_ i: Int) -> String? { Range(m.range(at: i), in: v).map { String(v[$0]) } }
        guard let r = Int(group(1)!), let g = Int(group(2)!), let b = Int(group(3)!) else { return nil }
        let a = group(4).flatMap(Double.init) ?? 1
        guard r <= 255, g <= 255, b <= 255, a >= 0, a <= 1 else { return nil }
        return ThemeRGBA(r: r, g: g, b: b, a: a)
    }

    /// `#rrggbb` when opaque, else `rgba(r, g, b, a)`.
    static func format(_ c: ThemeRGBA) -> String {
        if c.a >= 1 { return String(format: "#%02x%02x%02x", c.r, c.g, c.b) }
        return "rgba(\(c.r), \(c.g), \(c.b), \(ThemeJSON.number((c.a * 1000).rounded() / 1000)))"
    }

    static func hex(_ rgb: UInt32) -> String { String(format: "#%06x", rgb) }
}

/// One override value: a color (canonical text), a number, or a switch.
enum ThemeValue: Equatable {
    case color(String)
    case number(Double)
    case bool(Bool)
}

/// What the person adjusted on top of a preset for one mode; keys are the web's token names.
struct ThemeOverrides: Equatable {
    var values: [String: ThemeValue] = [:]

    var isEmpty: Bool { values.isEmpty }
    func color(_ token: String) -> ThemeRGBA? {
        if case .color(let c)? = values[token] { return ThemeColor.parse(c) }
        return nil
    }
    func number(_ token: String) -> Double? {
        if case .number(let n)? = values[token] { return n }
        return nil
    }
    func bool(_ token: String) -> Bool? {
        if case .bool(let b)? = values[token] { return b }
        return nil
    }
    mutating func set(_ token: String, _ value: ThemeValue?) { values[token] = value }
}

/// The whole choice: the mode (system/light/dark), the preset and the overrides of each mode.
struct ThemePrefs: Equatable {
    var mode: String
    var presetId: String
    var light = ThemeOverrides()
    var dark = ThemeOverrides()

    var hasOverrides: Bool { !light.isEmpty || !dark.isEmpty }
    subscript(dark isDark: Bool) -> ThemeOverrides {
        get { isDark ? dark : light }
        set { if isDark { dark = newValue } else { light = newValue } }
    }
}

/// A problem in an imported file, by the panel's `themeIssue.*` codes.
struct ThemeIssue: Equatable {
    enum Code: String { case notJson, tooLarge, wrongFormat, version, notObject, unknownField, notColor, notNumber, notBoolean, notMode, unknownPreset }
    var code: Code
    var path: String?
    var min: Double?
    var max: Double?

    var text: String {
        let p = path ?? ""
        switch code {
        case .notJson: return String(localized: "not valid JSON")
        case .tooLarge: return String(localized: "the file is larger than \(Int(max ?? 16)) KB")
        case .wrongFormat: return String(localized: "not an exported panel theme")
        case .version: return String(localized: "made by an unsupported version")
        case .notObject: return path == nil ? String(localized: "not an exported panel theme") : String(localized: "\(p): not an object")
        case .unknownField: return String(localized: "\(p): unknown field")
        case .notColor: return String(localized: "\(p): not a color")
        case .notNumber: return String(localized: "\(p): not a number from \(ThemeJSON.number(min ?? 0)) to \(ThemeJSON.number(max ?? 0))")
        case .notBoolean: return String(localized: "\(p): not true or false")
        case .notMode: return String(localized: "\(p): not system, light or dark")
        case .unknownPreset: return String(localized: "\(p): unknown theme")
        }
    }
}

/// Why a file was refused: every problem found in it.
struct ThemeImportError: Error, Equatable {
    var issues: [ThemeIssue]
    var text: String { issues.map(\.text).joined(separator: "; ") }
}

enum ThemeFile {
    static let format = "ai-space-panel-theme"
    static let version = 1
    static let maxBytes = 16 * 1024
    /// The color tokens, in the panel's order (COLOR_VARS).
    static let colorTokens = ["background", "text", "muted", "surface", "surfaceStrong", "panel", "solid", "border", "hairline", "shadow", "accent", "onAccent",
                              "link", "focus", "success", "warning", "danger", "glowA", "glowB", "glowC", "code", "terminal", "terminalText", "selection", "inverse", "scrim"]
    static let numberBounds: [(String, Double, Double)] = [("radius", 0, 28), ("blur", 0, 40)]
    /// The order an override's fields are written in.
    static let order = colorTokens + ["radius", "blur", "glow", "surfaceAlpha"]

    private static func isBool(_ v: Any) -> Bool { (v as? NSNumber).map { CFGetTypeID($0) == CFBooleanGetTypeID() } ?? false }
    private static func number(_ v: Any) -> Double? {
        guard let n = v as? NSNumber, !isBool(v) else { return nil }
        let d = n.doubleValue
        return d.isFinite ? d : nil
    }

    /// Checks one mode's overrides; known, valid fields are kept, everything else is an issue.
    static func validateTokens(_ raw: Any?, at where_: String) -> (ThemeOverrides, [ThemeIssue]) {
        var out = ThemeOverrides()
        guard let raw else { return (out, []) }
        guard let obj = raw as? [String: Any] else { return (out, [ThemeIssue(code: .notObject, path: where_)]) }
        var issues: [ThemeIssue] = []
        for k in obj.keys.sorted(by: { (order.firstIndex(of: $0) ?? 999, $0) < (order.firstIndex(of: $1) ?? 999, $1) }) {
            let v = obj[k]!
            let path = "\(where_).\(k)"
            if colorTokens.contains(k) {
                if let c = ThemeColor.parse(v) { out.values[k] = .color(ThemeColor.format(c)) } else { issues.append(ThemeIssue(code: .notColor, path: path)) }
            } else if let b = numberBounds.first(where: { $0.0 == k }) {
                if let n = number(v), n >= b.1, n <= b.2 { out.values[k] = .number(n) } else { issues.append(ThemeIssue(code: .notNumber, path: path, min: b.1, max: b.2)) }
            } else if k == "glow" {
                if isBool(v) { out.values[k] = .bool((v as! NSNumber).boolValue) } else { issues.append(ThemeIssue(code: .notBoolean, path: path)) }
            } else if k == "surfaceAlpha" {
                if let n = number(v), n >= 0, n <= 1 { out.values[k] = .number(n) } else { issues.append(ThemeIssue(code: .notNumber, path: path, min: 0, max: 1)) }
            } else {
                issues.append(ThemeIssue(code: .unknownField, path: path))
            }
        }
        return (out, issues)
    }

    /// Strict, as the panel: any unknown field, invalid color, out-of-range number or wrong version
    /// refuses the whole file. `presets` are the ids a file may name.
    static func `import`(_ data: Data, presets: [String]) -> Result<ThemePrefs, ThemeImportError> {
        if data.count > maxBytes { return .failure(ThemeImportError(issues: [ThemeIssue(code: .tooLarge, max: Double(maxBytes / 1024))])) }
        guard let raw = try? JSONSerialization.jsonObject(with: data, options: [.fragmentsAllowed]) else { return .failure(ThemeImportError(issues: [ThemeIssue(code: .notJson)])) }
        guard let obj = raw as? [String: Any], obj["format"] as? String == format else { return .failure(ThemeImportError(issues: [ThemeIssue(code: .wrongFormat)])) }
        guard let v = obj["version"], number(v) == Double(version) else { return .failure(ThemeImportError(issues: [ThemeIssue(code: .version, path: "version")])) }
        var prefs = ThemePrefs(mode: "system", presetId: "aurora")
        var issues: [ThemeIssue] = []
        for k in obj.keys.sorted() where !["format", "version", "mode", "presetId", "overrides"].contains(k) { issues.append(ThemeIssue(code: .unknownField, path: k)) }
        if let m = obj["mode"] {
            if let s = m as? String, ["system", "light", "dark"].contains(s) { prefs.mode = s } else { issues.append(ThemeIssue(code: .notMode, path: "mode")) }
        }
        if let p = obj["presetId"] {
            if let s = p as? String, presets.contains(s) { prefs.presetId = s } else { issues.append(ThemeIssue(code: .unknownPreset, path: "presetId")) }
        }
        if let o = obj["overrides"] {
            if let o = o as? [String: Any] {
                for k in o.keys.sorted() {
                    guard k == "light" || k == "dark" else {
                        issues.append(ThemeIssue(code: .unknownField, path: "overrides.\(k)"))
                        continue
                    }
                    let (t, i) = validateTokens(o[k], at: "overrides.\(k)")
                    prefs[dark: k == "dark"] = t
                    issues += i
                }
            } else {
                issues.append(ThemeIssue(code: .notObject, path: "overrides"))
            }
        }
        return issues.isEmpty ? .success(prefs) : .failure(ThemeImportError(issues: issues))
    }

    /// The file, as `JSON.stringify(…, null, 2)` writes it.
    static func export(_ p: ThemePrefs) -> String {
        func block(_ o: ThemeOverrides, indent: String) -> String {
            let keys = order.filter { o.values[$0] != nil } + o.values.keys.filter { !order.contains($0) }.sorted()
            guard !keys.isEmpty else { return "{}" }
            let lines = keys.map { k -> String in
                let v: String
                switch o.values[k]! {
                case .color(let c): v = ThemeJSON.string(c)
                case .number(let n): v = ThemeJSON.number(n)
                case .bool(let b): v = b ? "true" : "false"
                }
                return "\(indent)  \(ThemeJSON.string(k)): \(v)"
            }
            return "{\n" + lines.joined(separator: ",\n") + "\n\(indent)}"
        }
        return """
        {
          "format": \(ThemeJSON.string(format)),
          "version": \(version),
          "mode": \(ThemeJSON.string(p.mode)),
          "presetId": \(ThemeJSON.string(p.presetId)),
          "overrides": {
            "light": \(block(p.light, indent: "    ")),
            "dark": \(block(p.dark, indent: "    "))
          }
        }
        """
    }

    /// The overrides alone, as this phone keeps them between launches.
    static func store(_ p: ThemePrefs) -> Data { Data(export(p).utf8) }

    /// What `store` kept; nothing readable is no overrides.
    static func restore(_ data: Data?, mode: String, presetId: String) -> ThemePrefs {
        var prefs = ThemePrefs(mode: mode, presetId: presetId)
        guard let data, let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any], let o = obj["overrides"] as? [String: Any] else { return prefs }
        prefs.light = validateTokens(o["light"], at: "overrides.light").0
        prefs.dark = validateTokens(o["dark"], at: "overrides.dark").0
        return prefs
    }
}

/// JSON text as JavaScript writes it.
enum ThemeJSON {
    static func string(_ s: String) -> String {
        let data = try! JSONSerialization.data(withJSONObject: [s], options: [.withoutEscapingSlashes])
        let text = String(decoding: data, as: UTF8.self)
        return String(text.dropFirst().dropLast())
    }

    /// 18, 0.5, 0.125: integers without a point, others in the shortest form.
    static func number(_ n: Double) -> String {
        if n == n.rounded(), abs(n) < 1e15 { return String(Int(n)) }
        return "\(n)"
    }
}
