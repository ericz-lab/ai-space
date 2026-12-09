import Foundation

/// Input on the phone as the host takes it (docs/desktop.md#the-socket): keys as DOM `code` and
/// `key`, typed text, pointer positions as fractions of the picture with the DOM buttons bitmask,
/// and the wheel in pixels. Foundation only: the stage (Views/DesktopStage.swift) turns touches
/// and UIKit's keys into calls here.
enum DesktopKeys {
    /// A modifier the key row holds for the next key (sticky), and the code it presses.
    enum Modifier: String, CaseIterable, Identifiable {
        case ctrl, alt, shift, meta
        var id: String { rawValue }
        var code: String {
            switch self {
            case .ctrl: return "ControlLeft"
            case .alt: return "AltLeft"
            case .shift: return "ShiftLeft"
            case .meta: return "MetaLeft"
            }
        }
    }

    /// A character on a US layout: its key's code and whether Shift is needed.
    struct Stroke: Equatable {
        var code: String
        var shift: Bool
    }

    private static let shifted: [Character: (String, Character)] = [
        "!": ("Digit1", "1"), "@": ("Digit2", "2"), "#": ("Digit3", "3"), "$": ("Digit4", "4"), "%": ("Digit5", "5"),
        "^": ("Digit6", "6"), "&": ("Digit7", "7"), "*": ("Digit8", "8"), "(": ("Digit9", "9"), ")": ("Digit0", "0"),
        "_": ("Minus", "-"), "+": ("Equal", "="), "{": ("BracketLeft", "["), "}": ("BracketRight", "]"), "|": ("Backslash", "\\"),
        ":": ("Semicolon", ";"), "\"": ("Quote", "'"), "<": ("Comma", ","), ">": ("Period", "."), "?": ("Slash", "/"), "~": ("Backquote", "`"),
    ]
    private static let plain: [Character: String] = [
        "-": "Minus", "=": "Equal", "[": "BracketLeft", "]": "BracketRight", "\\": "Backslash", ";": "Semicolon",
        "'": "Quote", ",": "Comma", ".": "Period", "/": "Slash", "`": "Backquote", " ": "Space",
    ]

    /// The key that types `ch` on a US layout, or nil (another script, an accent, an emoji).
    static func stroke(_ ch: Character) -> Stroke? {
        guard ch.unicodeScalars.count == 1, let s = ch.unicodeScalars.first, s.isASCII else { return nil }
        switch s.value {
        case 0x61...0x7A: return Stroke(code: "Key" + String(ch).uppercased(), shift: false)
        case 0x41...0x5A: return Stroke(code: "Key" + String(ch), shift: true)
        case 0x30...0x39: return Stroke(code: "Digit" + String(ch), shift: false)
        default: break
        }
        if let code = plain[ch] { return Stroke(code: code, shift: false) }
        if let (code, _) = shifted[ch] { return Stroke(code: code, shift: true) }
        return nil
    }

    /// A press and release of `code`, with the held modifiers around it (pressed in order, let go in reverse).
    static func press(_ code: String, key: String = "", modifiers: [Modifier] = []) -> [DesktopViewerMessage] {
        let mods = modifiers.map(\.code)
        return mods.map { .key(code: $0, key: "", down: true) }
            + [.key(code: code, key: key, down: true), .key(code: code, key: key, down: false)]
            + mods.reversed().map { .key(code: $0, key: "", down: false) }
    }

    /// A combination a phone keyboard has no keys for, as the panel's Keyboard menu sends them.
    struct Combo: Identifiable, Equatable {
        let id: String
        let codes: [String]
        var title: String {
            switch id {
            case "cad": return String(localized: "Ctrl+Alt+Del")
            case "super": return String(localized: "Super (Windows key)")
            case "alttab": return String(localized: "Alt+Tab")
            case "esc": return String(localized: "Esc")
            case "print": return String(localized: "Print Screen")
            case "taskmgr": return String(localized: "Ctrl+Shift+Esc")
            default: return id
            }
        }
    }

    /// The panel's `SPECIAL_KEYS`, in its order.
    static let combos: [Combo] = [
        Combo(id: "cad", codes: ["ControlLeft", "AltLeft", "Delete"]),
        Combo(id: "super", codes: ["MetaLeft"]),
        Combo(id: "alttab", codes: ["AltLeft", "Tab"]),
        Combo(id: "esc", codes: ["Escape"]),
        Combo(id: "print", codes: ["PrintScreen"]),
        Combo(id: "taskmgr", codes: ["ControlLeft", "ShiftLeft", "Escape"]),
    ]

    /// All pressed, then all let go in reverse, as given.
    static func combo(_ codes: [String]) -> [DesktopViewerMessage] {
        codes.map { .key(code: $0, key: "", down: true) } + codes.reversed().map { .key(code: $0, key: "", down: false) }
    }

    /// A key's code as the host gets it: with "⌘ as Ctrl" on, the Command keys are the Control keys.
    static func mapMeta(_ code: String, metaAsCtrl: Bool) -> String {
        guard metaAsCtrl else { return code }
        return code == "MetaLeft" ? "ControlLeft" : code == "MetaRight" ? "ControlRight" : code
    }

    /// A hardware key's code from its USB HID usage (UIKit's `UIKey.keyCode`), as a browser names it.
    static func code(hidUsage u: Int) -> String? {
        switch u {
        case 0x04...0x1D: return "Key" + String(UnicodeScalar(UInt8(0x41 + u - 0x04)))
        case 0x1E...0x26: return "Digit\(u - 0x1E + 1)"
        case 0x27: return "Digit0"
        case 0x3A...0x45: return "F\(u - 0x3A + 1)"
        case 0x68...0x73: return "F\(u - 0x68 + 13)"
        case 0x59...0x61: return "Numpad\(u - 0x59 + 1)"
        case 0x62: return "Numpad0"
        default: return hid[u]
        }
    }

    private static let hid: [Int: String] = [
        0x28: "Enter", 0x29: "Escape", 0x2A: "Backspace", 0x2B: "Tab", 0x2C: "Space", 0x2D: "Minus", 0x2E: "Equal",
        0x2F: "BracketLeft", 0x30: "BracketRight", 0x31: "Backslash", 0x32: "Backslash", 0x33: "Semicolon", 0x34: "Quote",
        0x35: "Backquote", 0x36: "Comma", 0x37: "Period", 0x38: "Slash", 0x39: "CapsLock", 0x46: "PrintScreen",
        0x47: "ScrollLock", 0x48: "Pause", 0x49: "Insert", 0x4A: "Home", 0x4B: "PageUp", 0x4C: "Delete", 0x4D: "End",
        0x4E: "PageDown", 0x4F: "ArrowRight", 0x50: "ArrowLeft", 0x51: "ArrowDown", 0x52: "ArrowUp", 0x53: "NumLock",
        0x54: "NumpadDivide", 0x55: "NumpadMultiply", 0x56: "NumpadSubtract", 0x57: "NumpadAdd", 0x58: "NumpadEnter",
        0x63: "NumpadDecimal", 0x64: "IntlBackslash", 0x65: "ContextMenu", 0x67: "NumpadEqual",
        0xE0: "ControlLeft", 0xE1: "ShiftLeft", 0xE2: "AltLeft", 0xE3: "MetaLeft",
        0xE4: "ControlRight", 0xE5: "ShiftRight", 0xE6: "AltRight", 0xE7: "MetaRight",
    ]
}

/// What the soft keyboard types becomes on the socket. A character a US key types goes as that key
/// (with Shift when it needs it, and the sticky modifiers of the key row on the first one), so
/// shortcuts work; anything else (Chinese, accents, emoji) goes as text the host types by itself.
enum DesktopTyping {
    static func messages(for text: String, modifiers: [DesktopKeys.Modifier] = []) -> [DesktopViewerMessage] {
        var out: [DesktopViewerMessage] = []
        var run = ""
        var mods = modifiers
        func flush() {
            guard !run.isEmpty else { return }
            out.append(.text(DesktopText.clip(run).text))
            run = ""
        }
        for ch in text {
            if ch == "\n" || ch == "\r" || ch == "\r\n" {
                flush()
                out += DesktopKeys.press("Enter", modifiers: mods)
            } else if ch == "\t" {
                flush()
                out += DesktopKeys.press("Tab", modifiers: mods)
            } else if let s = DesktopKeys.stroke(ch) {
                flush()
                var held = mods
                if s.shift, !held.contains(.shift) { held.append(.shift) }
                out += DesktopKeys.press(s.code, key: String(ch), modifiers: held)
            } else {
                run.append(ch)
            }
            mods = []
        }
        flush()
        return out
    }
}

/// The mouse as a finger plays it. Positions are fractions of the picture, 0 to 1.
enum DesktopPointer {
    static let left = 1, right = 2, middle = 4

    static func clamp(_ v: Double) -> Double { min(1, max(0, v)) }

    /// Moves there, presses and lets go: one click.
    static func click(x: Double, y: Double, button: Int = left) -> [DesktopViewerMessage] {
        let x = clamp(x), y = clamp(y)
        return [.pointer(x: x, y: y, buttons: 0), .pointer(x: x, y: y, buttons: button), .pointer(x: x, y: y, buttons: 0)]
    }

    /// A two-finger drag as the wheel, the way content follows a finger: fingers up scroll down.
    /// `scale` turns the stage's points into the host's pixels.
    static func wheel(dx: Double, dy: Double, scale: Double = 2) -> DesktopViewerMessage {
        .wheel(dx: -dx * scale, dy: -dy * scale)
    }

    /// Whether a two-finger drag in touch mode scrolls the machine (true) or pans the stage: it
    /// pans while the picture is zoomed beyond the stage, which has somewhere to go; at rest it scrolls.
    static func twoFingerScrolls(mode: DesktopPointerMode, zoomed: Bool) -> Bool {
        mode == .trackpad || !zoomed
    }
}

/// The trackpad mode's cursor: the finger moves it by how far it travels, not where it touches, at a
/// speed that grows with the finger's, as a laptop's trackpad does.
struct DesktopCursor: Equatable {
    var x = 0.5
    var y = 0.5

    /// `dx`, `dy` in the stage's points, `size` the picture's size on the stage in points.
    mutating func move(dx: Double, dy: Double, size: (w: Double, h: Double)) {
        guard size.w > 0, size.h > 0 else { return }
        let speed = (dx * dx + dy * dy).squareRoot()
        // Slow strokes are precise, quick ones cross the screen.
        let gain = 1 + min(speed / 12, 1.5)
        x = DesktopPointer.clamp(x + dx * gain / size.w)
        y = DesktopPointer.clamp(y + dy * gain / size.h)
    }
}

/// A second tap close to the first, soon after it, lands on the first's spot, so the host counts a
/// double click (its own tolerance is 4 pixels, finer than a finger).
struct DesktopTapSnap {
    static let interval: TimeInterval = 0.5
    /// In the stage's points.
    static let distance = 24.0
    private var last: (x: Double, y: Double, px: Double, py: Double, at: TimeInterval)?

    /// `x`, `y` the fractions; `px`, `py` the touch in points; returns the fractions to click at.
    mutating func place(x: Double, y: Double, px: Double, py: Double, at now: TimeInterval) -> (x: Double, y: Double) {
        if let l = last, now - l.at <= Self.interval, ((px - l.px) * (px - l.px) + (py - l.py) * (py - l.py)).squareRoot() <= Self.distance {
            last = (l.x, l.y, px, py, now)
            return (l.x, l.y)
        }
        last = (x, y, px, py, now)
        return (x, y)
    }
}

/// Text an input method composes (Pinyin, Kana, Hangul) on its way to the machine. While the
/// keyboard holds marked text, nothing is sent: the Latin keys typed to compose it are the input
/// method's, not the machine's. When the composition ends (a candidate is picked, or the marked
/// text is accepted as it stands), the result goes once, as text the host types by itself.
/// Without a composition, what is typed goes as keys (DesktopTyping).
struct DesktopComposer: Equatable {
    enum Out: Equatable {
        /// The composed text, sent as `{type:"text"}`.
        case commit(String)
        /// Plain typing, sent as keys where a US key types it.
        case typed(String)
        /// Backspace on the machine.
        case backspace
    }

    /// The text being composed; nil when nothing is.
    private(set) var marked: String?

    var isComposing: Bool { marked != nil }

    /// The input method shows new marked text; nil or empty ends the composition without a result
    /// (the person deleted it all).
    mutating func setMarked(_ text: String?) {
        marked = (text?.isEmpty ?? true) ? nil : text
    }

    /// The input method accepts the marked text as it stands.
    mutating func unmark() -> [Out] {
        defer { marked = nil }
        guard let marked, !marked.isEmpty else { return [] }
        return [.commit(marked)]
    }

    /// Text inserted: during a composition it is the composition's result and replaces the
    /// marked text; otherwise it is plain typing.
    mutating func insert(_ text: String) -> [Out] {
        if marked != nil {
            marked = nil
            return text.isEmpty ? [] : [.commit(text)]
        }
        return text.isEmpty ? [] : [.typed(text)]
    }

    /// Backspace: it edits the marked text while there is some, and reaches the machine otherwise.
    mutating func deleteBackward() -> [Out] {
        guard var m = marked else { return [.backspace] }
        m.removeLast()
        marked = m.isEmpty ? nil : m
        return []
    }
}
