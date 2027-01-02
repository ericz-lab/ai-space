import SwiftUI
import UIKit

/// One of the panel's themes (PRESETS in src/web/theme.ts) as the phone draws it: the ground,
/// the text, the accent, the three glows and the radius, for light and for dark. The presets
/// that have drawn artwork behind the panel (Orbit, Northern Lights, Paper Cut, Prism) name it;
/// the Space serves it and BackdropStore draws it, over the theme's ground until it has.
struct ThemePreset: Identifiable, Equatable {
    struct Palette: Equatable {
        var ground: UInt32
        var text: UInt32
        var solid: UInt32
        var accent: UInt32
        var glowA: UInt32 = 0, glowB: UInt32 = 0, glowC: UInt32 = 0
        /// `--panel`, the reading surface of settings and the chat, and its alpha.
        var panel: UInt32 = 0xFFFFFF
        var panelAlpha: CGFloat = 0.94
        /// This mode's own radius and glow, when the person set them (ThemePrefs overrides).
        var radius: CGFloat?
        var glow: Bool?
    }

    var id: String
    var name: String
    var light: Palette
    var dark: Palette
    /// The soft glows over the ground; Simple is flat.
    var glow = true
    var radius: CGFloat = 18
    /// Drawn artwork behind the pages, by the name the Space serves it under (`/backdrops/<name>.html`).
    var backdrop: String?

    private static let lightGlow: (UInt32, UInt32, UInt32) = (0xC7D2FE, 0xFBCFE8, 0xA5F3FC)
    private static let darkGlow: (UInt32, UInt32, UInt32) = (0x2A2872, 0x5F1642, 0x134354)

    private static func light(_ ground: UInt32, accent: UInt32, text: UInt32 = 0x0E1116, solid: UInt32 = 0xFFFFFF, glow: (UInt32, UInt32, UInt32) = lightGlow,
                              panel: (UInt32, CGFloat) = (0xFFFFFF, 0.94)) -> Palette {
        Palette(ground: ground, text: text, solid: solid, accent: accent, glowA: glow.0, glowB: glow.1, glowC: glow.2, panel: panel.0, panelAlpha: panel.1)
    }

    private static func dark(_ ground: UInt32, accent: UInt32, text: UInt32 = 0xF1F4F8, solid: UInt32 = 0x2C3145, glow: (UInt32, UInt32, UInt32) = darkGlow,
                             panel: (UInt32, CGFloat) = (0x282D3E, 0.97)) -> Palette {
        Palette(ground: ground, text: text, solid: solid, accent: accent, glowA: glow.0, glowB: glow.1, glowC: glow.2, panel: panel.0, panelAlpha: panel.1)
    }

    static let aurora = ThemePreset(id: "aurora", name: "Aurora", light: light(0xF6F7FB, accent: 0x8B5CF6), dark: dark(0x1C2030, accent: 0x8B5CF6))
    static let all: [ThemePreset] = [
        aurora,
        ThemePreset(id: "simple", name: "Simple", light: light(0xF4F5F7, accent: 0x2563EB, panel: (0xFFFFFF, 1)),
                    dark: dark(0x16181D, accent: 0x3B82F6, text: 0xECEEF2, solid: 0x2A2D35, panel: (0x1F2228, 1)), glow: false, radius: 10),
        ThemePreset(id: "warm", name: "Warm",
                    light: light(0xFAF6F0, accent: 0xC2410C, text: 0x2B2118, solid: 0xFFFAF3, glow: (0xFDE3C4, 0xFBD0C0, 0xFEF3C7), panel: (0xFFFBF6, 0.96)),
                    dark: dark(0x211A15, accent: 0xF0A46B, text: 0xF6EDE4, solid: 0x3A2F27, glow: (0x5A3418, 0x5C1F2A, 0x4A3C12), panel: (0x342A23, 0.97)), radius: 20),
        ThemePreset(id: "orbit", name: "Orbit", light: light(0xD3D2F6, accent: 0x5550B8), dark: dark(0x04050E, accent: 0x93A4FF, solid: 0x1C2140, panel: (0x14182E, 0.97)), backdrop: "orbit"),
        ThemePreset(id: "northern", name: "Northern Lights", light: light(0xF3F1FA, accent: 0x0B7FC9), dark: dark(0x040816, accent: 0x4BE3A8, solid: 0x182540, panel: (0x10182C, 0.97)), backdrop: "northern"),
        ThemePreset(id: "papercut", name: "Paper Cut", light: light(0xF8F5EF, accent: 0x4D79DE), dark: dark(0x1A2337, accent: 0x7CC4EA, solid: 0x26324C, panel: (0x1E283E, 0.97)), backdrop: "papercut"),
        ThemePreset(id: "prism", name: "Prism", light: light(0xE6E8ED, accent: 0x7257FF), dark: dark(0x12141C, accent: 0xA394FF, solid: 0x242838, panel: (0x1C1F2C, 0.97)), backdrop: "prism"),
        // Three more with a backdrop; Window Light is what a phone that never chose one gets.
        ThemePreset(id: "window", name: "Window Light",
                    light: light(0xECE6D9, accent: 0x3560D8, text: 0x1C1A17, solid: 0xFFFDF7, panel: (0xFFFDF7, 0.96)),
                    dark: dark(0x141822, accent: 0x8FB0FF, text: 0xEEF1F6, solid: 0x232937, panel: (0x1E2330, 0.97)), backdrop: "window"),
        ThemePreset(id: "contour", name: "Contour",
                    light: light(0xE9ECE3, accent: 0x1F7A5A, text: 0x18201B, solid: 0xFCFEF9, panel: (0xFCFEF9, 0.96)),
                    dark: dark(0x111815, accent: 0x6FD3A8, text: 0xECF2EE, solid: 0x1E2A24, panel: (0x1A241F, 0.97)), backdrop: "contour"),
        ThemePreset(id: "ribbons", name: "Ribbons",
                    light: light(0xF6EFE9, accent: 0xBA3567, text: 0x231A1D, solid: 0xFFFCFA, panel: (0xFFFCFA, 0.96)),
                    dark: dark(0x1A1320, accent: 0xFF8FB1, text: 0xF4EEF2, solid: 0x2A2030, panel: (0x281E2E, 0.97)), backdrop: "ribbons"),
    ]

    /// The preset of a phone that stored no choice (the panel's DEFAULT_PRESET_ID).
    static let defaultID = "window"

    /// A stored id that names no preset falls back to Aurora, as the panel's stored data does.
    static func named(_ id: String) -> ThemePreset { all.first { $0.id == id } ?? aurora }

    /// The preset with the person's adjustments for each mode: the colors the phone draws (background,
    /// text, solid, accent, glows, panel), the radius and the glow. Blur, surface opacity and the other
    /// tokens travel in the file but have no surface here.
    func applying(_ prefs: ThemePrefs) -> ThemePreset {
        var out = self
        func apply(_ p: inout Palette, _ o: ThemeOverrides) {
            if let c = o.color("background") { p.ground = c.hex }
            if let c = o.color("text") { p.text = c.hex }
            if let c = o.color("solid") { p.solid = c.hex }
            if let c = o.color("accent") { p.accent = c.hex }
            if let c = o.color("glowA") { p.glowA = c.hex }
            if let c = o.color("glowB") { p.glowB = c.hex }
            if let c = o.color("glowC") { p.glowC = c.hex }
            if let c = o.color("panel") {
                p.panel = c.hex
                p.panelAlpha = c.a
            }
            if let r = o.number("radius") { p.radius = r }
            if let g = o.bool("glow") { p.glow = g }
        }
        apply(&out.light, prefs.light)
        apply(&out.dark, prefs.dark)
        return out
    }

    func radius(dark: Bool) -> CGFloat { (dark ? self.dark.radius : light.radius) ?? radius }
    func glow(dark: Bool) -> Bool { (dark ? self.dark.glow : light.glow) ?? glow }
    /// Radius or glow differ between the modes, so a change of mode must draw the views again.
    var modesDiffer: Bool { radius(dark: true) != radius(dark: false) || glow(dark: true) != glow(dark: false) }
}

/// The tokens of the theme on show, by the panel's names (src/web/styles.css), so the phone
/// reads as the same product. `current` is this phone's choice (AppModel keeps it); the views
/// are rebuilt when it changes.
enum Theme {
    /// Whether the views are drawn dark now, for the tokens a mode may set apart (radius, glow); RootView keeps it.
    static var isDark = false
    static var current = ThemePreset.aurora {
        // App pages opened from here take this theme's accent through `{accent}` (docs/ui-kit.md#accent).
        didSet { PagePlaceholders.accent = PagePlaceholders.accent(light: current.light.accent, dark: current.dark.accent) }
    }

    static var accent: Color { Color(light: current.light.accent, dark: current.dark.accent) }
    static let link = Color(hex: 0x6366F1)
    static let success = Color(hex: 0x34C759)
    static let warning = Color(hex: 0xFF9500)
    static let danger = Color(hex: 0xEF4444)
    static var ground: Color { Color(light: current.light.ground, dark: current.dark.ground) }
    static var text: Color { Color(light: current.light.text, dark: current.dark.text) }
    static var solid: Color { Color(light: current.light.solid, dark: current.dark.solid) }
    static var glowA: Color { Color(light: current.light.glowA, dark: current.dark.glowA) }
    static var glowB: Color { Color(light: current.light.glowB, dark: current.dark.glowB) }
    static var glowC: Color { Color(light: current.light.glowC, dark: current.dark.glowC) }
    /// The agent tile's rings (docs/design-guidelines.md section 8): the working arc is the accent
    /// mixed with the text (75% accent in light, 55% in dark), the waiting ring the warning amber
    /// mixed with the text (50% in light, 70% in dark), so both follow every preset.
    static var agentWork: Color {
        Color(light: mix(current.light.accent, current.light.text, 0.75), dark: mix(current.dark.accent, current.dark.text, 0.55))
    }
    static var agentWait: Color {
        Color(light: mix(0xF59E0B, current.light.text, 0.5), dark: mix(0xF59E0B, current.dark.text, 0.7))
    }
    /// `a` at `share` over `b`, as CSS color-mix in sRGB.
    static func mix(_ a: UInt32, _ b: UInt32, _ share: Double) -> UInt32 {
        func ch(_ v: UInt32, _ s: UInt32) -> Double { Double((v >> s) & 0xFF) }
        func m(_ s: UInt32) -> UInt32 { UInt32((ch(a, s) * share + ch(b, s) * (1 - share)).rounded()) << s }
        return m(16) | m(8) | m(0)
    }
    static let hairline = Color(UIColor { $0.userInterfaceStyle == .dark ? UIColor(white: 1, alpha: 0.12) : UIColor(red: 14 / 255, green: 17 / 255, blue: 22 / 255, alpha: 0.08) })
    /// `--radius` and the two radii derived from it.
    static var radius: CGFloat { current.radius(dark: isDark) }
    static var radiusMedium: CGFloat { max(radius - 2, 6) }
    static var radiusSmall: CGFloat { max(radius - 4, 6) }
    /// The glows (and a preset's artwork) are on.
    static var glow: Bool { current.glow(dark: isDark) }
    /// `--panel`: the reading surface, nearly opaque.
    static var panel: Color {
        Color(UIColor { traits in
            let p = traits.userInterfaceStyle == .dark ? current.dark : current.light
            return UIColor(Color(hex: p.panel)).withAlphaComponent(p.panelAlpha)
        })
    }
    /// The sheet of settings and the agent chat (src/web/styles.css, `.panel.settings, .chat`):
    /// `--panel` at 80% over the blur, and in dark mode first pulled 60% toward near-black, then at
    /// 74%, so the backdrop shows through as colour while text keeps its contrast.
    static var sheet: Color {
        Color(UIColor { traits in
            if traits.userInterfaceStyle == .dark {
                let p = current.dark
                let ink = UIColor(Color(hex: 0x05060A)), panel = UIColor(Color(hex: p.panel))
                var (r1, g1, b1, r2, g2, b2, a): (CGFloat, CGFloat, CGFloat, CGFloat, CGFloat, CGFloat, CGFloat) = (0, 0, 0, 0, 0, 0, 0)
                panel.getRed(&r1, green: &g1, blue: &b1, alpha: &a)
                ink.getRed(&r2, green: &g2, blue: &b2, alpha: &a)
                // color-mix weighs each colour by its alpha; the ink is opaque.
                let wp = 0.4 * p.panelAlpha, wi: CGFloat = 0.6, sum = wp + wi
                return UIColor(red: (r1 * wp + r2 * wi) / sum, green: (g1 * wp + g2 * wi) / sum, blue: (b1 * wp + b2 * wi) / sum, alpha: sum * 0.74)
            }
            return UIColor(Color(hex: current.light.panel)).withAlphaComponent(current.light.panelAlpha * 0.8)
        })
    }
    /// `--glass` and `--glass-border`: a field or a card on a surface.
    static let glass = Color(UIColor { $0.userInterfaceStyle == .dark ? UIColor(white: 1, alpha: 0.09) : UIColor(white: 1, alpha: 0.55) })
    static let glassBorder = Color(UIColor { $0.userInterfaceStyle == .dark ? UIColor(white: 1, alpha: 0.16) : UIColor(white: 1, alpha: 0.65) })
    /// `--code-bg`: a block of code or a call's input and output.
    static let codeBackground = Color(UIColor { $0.userInterfaceStyle == .dark ? UIColor(white: 0, alpha: 0.3) : UIColor(red: 14 / 255, green: 17 / 255, blue: 22 / 255, alpha: 0.06) })
}

extension Theme {
    /// `color-mix(in srgb, a share, b)`, resolved for the light or dark appearance on show.
    static func mix(_ a: Color, _ b: Color, _ share: CGFloat) -> Color {
        Color(UIColor { traits in
            var (r1, g1, b1, a1): (CGFloat, CGFloat, CGFloat, CGFloat) = (0, 0, 0, 0)
            var (r2, g2, b2, a2): (CGFloat, CGFloat, CGFloat, CGFloat) = (0, 0, 0, 0)
            UIColor(a).resolvedColor(with: traits).getRed(&r1, green: &g1, blue: &b1, alpha: &a1)
            UIColor(b).resolvedColor(with: traits).getRed(&r2, green: &g2, blue: &b2, alpha: &a2)
            let t = 1 - share
            return UIColor(red: r1 * share + r2 * t, green: g1 * share + g2 * t, blue: b1 * share + b2 * t, alpha: a1 * share + a2 * t)
        })
    }
}

extension Color {
    init(hex: UInt32) {
        self.init(.sRGB, red: Double((hex >> 16) & 0xFF) / 255, green: Double((hex >> 8) & 0xFF) / 255, blue: Double(hex & 0xFF) / 255, opacity: 1)
    }

    init(light: UInt32, dark: UInt32) {
        self.init(UIColor { UIColor(Color(hex: $0.userInterfaceStyle == .dark ? dark : light)) })
    }
}
