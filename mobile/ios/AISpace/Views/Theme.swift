import SwiftUI
import UIKit

/// The agent chat as the panel draws it: a translucent sheet over the Space's
/// backdrop, which shows through a strong blur as colour. Under Reduce Transparency it is the
/// opaque reading surface. On a phone the sheet fills the screen, so it has no border.
struct Sheet: View {
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency

    var body: some View {
        Group {
            if reduceTransparency {
                Theme.ground.overlay(Theme.panel)
            } else {
                // The thinnest material is the blur with the least tint of its own; the sheet's
                // colour over it does the darkening, as the panel's fill does over its blur.
                Rectangle().fill(.ultraThinMaterial).overlay(Theme.sheet)
            }
        }
        .ignoresSafeArea()
        .accessibilityHidden(true)
    }
}

/// The panel's aurora: three soft glows over the ground colour, or the ground alone in a flat theme.
struct Backdrop: View {
    var body: some View {
        if Theme.glow { glows } else { Theme.ground.ignoresSafeArea() }
    }

    private var glows: some View {
        GeometryReader { geo in
            let w = geo.size.width, h = geo.size.height
            ZStack {
                Theme.ground
                Circle().fill(Theme.glowA).frame(width: w * 0.9).position(x: w * 0.12, y: h * 0.08)
                Circle().fill(Theme.glowB).frame(width: w * 0.8).position(x: w * 0.95, y: h * 0.32)
                Circle().fill(Theme.glowC).frame(width: w * 0.85).position(x: w * 0.3, y: h * 0.92)
            }
            .blur(radius: 70)
            .opacity(0.9)
            .background(Theme.ground)
            // One picture, drawn when the size or the scheme changes. A live blur this wide is
            // drawn again by the render server on every frame anything over it moves.
            .drawingGroup()
        }
        .ignoresSafeArea()
    }
}

/// What is behind the pages of a Space: the theme's glows, or its artwork once the Space has sent it.
struct SpaceBackdrop: View {
    @ObservedObject var store: BackdropStore
    @Environment(\.colorScheme) private var scheme

    var body: some View {
        if let name = Theme.current.backdrop, Theme.glow {
            GeometryReader { geo in
                ZStack {
                    Theme.ground
                    if let image = store.image(name, dark: scheme == .dark, size: geo.size) {
                        Image(uiImage: image).resizable().scaledToFill()
                            .frame(width: geo.size.width, height: geo.size.height).clipped()
                            .transition(.opacity)
                    }
                }
            }
            .ignoresSafeArea()
            .accessibilityHidden(true)
        } else {
            Backdrop()
        }
    }
}

/// A glass surface as the panel draws its cards: translucent, hairline border, soft shadow.
/// The shadow is a picture of its own behind the surface. Cast by the card with `.shadow`, it
/// made the render server draw everything in the card again off screen on every frame of a
/// scroll; cast by the material fill alone, the material stops blurring what is behind it.
/// A widget card has no border at all, as on the panel: its edge is the glass and the shadow.
struct Glass: ViewModifier {
    var radius: CGFloat?
    var bordered = true

    func body(content: Content) -> some View {
        let radius = radius ?? Theme.radius
        content
            .background(.regularMaterial, in: RoundedRectangle(cornerRadius: radius, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: radius, style: .continuous).strokeBorder(bordered ? Theme.hairline : .clear))
            .background { GlassShadow(radius: radius) }
    }
}

/// The shadow of a rounded surface, drawn once for its size and then only moved.
private struct GlassShadow: View {
    let radius: CGFloat
    private static let color = Color(hex: 0x1F2687).opacity(0.08)
    private static let blur: CGFloat = 16
    private static let drop: CGFloat = 6
    /// How far past the surface the picture reaches, so the blur is not cut off.
    private static let reach = blur * 2 + drop

    var body: some View {
        Canvas { context, size in
            let surface = CGRect(origin: .zero, size: size).insetBy(dx: Self.reach, dy: Self.reach)
            context.addFilter(.shadow(color: Self.color, radius: Self.blur, x: 0, y: Self.drop, options: .shadowOnly))
            context.fill(Path(roundedRect: surface, cornerRadius: radius, style: .continuous), with: .color(.black))
        }
        .padding(-Self.reach)
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }
}

extension View {
    func glass(radius: CGFloat? = nil, bordered: Bool = true) -> some View { modifier(Glass(radius: radius, bordered: bordered)) }
}

/// The ai-space mark (docs/logo.svg), shipped as a bitmap.
struct Logo: View {
    var size: CGFloat = 72
    /// A plain file in the bundle, so it needs no asset catalog to be found.
    private static let image = Bundle.main.url(forResource: "Logo", withExtension: "png").flatMap { UIImage(contentsOfFile: $0.path) } ?? UIImage()

    var body: some View {
        Image(uiImage: Self.image).resizable().interpolation(.high).frame(width: size, height: size)
            .accessibilityHidden(true)
    }
}

/// The mark while the Space is being reached: its three circles and then its leaf dip in turn,
/// a signal going round. Drawn as shapes from the logo's own geometry (docs/logo.svg, a 512
/// square) so each part moves alone; still under Reduce Motion.
struct ConnectingMark: View {
    var size: CGFloat = 64
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private static let circles: [CGPoint] = [CGPoint(x: 159, y: 159), CGPoint(x: 159, y: 353), CGPoint(x: 353, y: 353)]
    private static let leaf = CGRect(x: 269, y: 71, width: 174, height: 175)
    private static let blue = Color(hex: 0x3F63CF)
    private static let cyan = Color(hex: 0x2CC8DC)
    /// One round, the time a part takes to dip and return, and the gap between two parts.
    private static let period = 1.8, dip = 0.7, step = 0.2

    var body: some View {
        TimelineView(.animation(paused: reduceMotion)) { timeline in
            let time = reduceMotion ? nil : timeline.date.timeIntervalSinceReferenceDate
            let unit = size / 512
            ZStack(alignment: .topLeading) {
                ForEach(0..<3, id: \.self) { index in
                    part(Circle().fill(Self.blue), in: CGRect(x: Self.circles[index].x - 97, y: Self.circles[index].y - 97, width: 194, height: 194),
                         unit: unit, depth: Self.depth(index, at: time))
                }
                part(UnevenRoundedRectangle(topLeadingRadius: 71 * unit, bottomTrailingRadius: 71 * unit).fill(Self.cyan),
                     in: Self.leaf, unit: unit, depth: Self.depth(3, at: time))
            }
            .frame(width: size, height: size, alignment: .topLeading)
        }
        .accessibilityHidden(true)
    }

    private func part(_ shape: some View, in rect: CGRect, unit: CGFloat, depth: Double) -> some View {
        shape
            .frame(width: rect.width * unit, height: rect.height * unit)
            .scaleEffect(1 - 0.2 * depth)
            .opacity(1 - 0.45 * depth)
            .offset(x: rect.minX * unit, y: rect.minY * unit)
    }

    /// How far into its dip a part is, 0 at rest and 1 at the bottom.
    static func depth(_ index: Int, at time: TimeInterval?) -> Double {
        guard let time else { return 0 }
        let local = (time - Double(index) * step).truncatingRemainder(dividingBy: period)
        guard local >= 0, local < dip else { return 0 }
        return sin(.pi * local / dip)
    }
}

/// Fade the untinted blur into the page instead of ending at a visible status-bar seam.
/// Attach once outside the pager, confined to the status safe area. Keeping it separate from
/// the search capsule avoids overlapping refractive surfaces as pages move.
struct LauncherHeaderBlur: ViewModifier {
    func body(content: Content) -> some View {
        content.overlay {
            GeometryReader { viewport in
                glass
                    .frame(height: viewport.safeAreaInsets.top)
                    .mask(LinearGradient(stops: [
                        .init(color: .black, location: 0),
                        .init(color: .black, location: 0.5),
                        .init(color: .clear, location: 1),
                    ], startPoint: .top, endPoint: .bottom))
                    .offset(y: -viewport.safeAreaInsets.top)
            }
            .allowsHitTesting(false)
            .accessibilityHidden(true)
        }
    }

    @ViewBuilder private var glass: some View {
        if #available(iOS 26.0, *) {
            GeometryReader { bounds in
                Color.clear
                    .frame(width: bounds.size.width + 128, height: bounds.size.height + 128)
                    .glassEffect(.clear.tint(nil), in: Rectangle())
                    .offset(x: -64, y: -64)
            }
            .clipped()
        } else {
            Rectangle().fill(.ultraThinMaterial)
        }
    }
}

/// Frost the search backdrop enough to keep moving labels from refracting into its text.
/// No custom tint or solid fill is added.
struct LauncherCapsuleGlass: ViewModifier {
    @ViewBuilder func body(content: Content) -> some View {
        if #available(iOS 26.0, *) {
            content.glassEffect(.regular.tint(nil), in: Capsule())
        } else {
            // No outer border, as the panel's command box has none.
            content.background(.ultraThinMaterial, in: Capsule())
        }
    }
}
