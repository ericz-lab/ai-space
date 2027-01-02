import SwiftUI

/// What a widget's blocks are drawn with, in the app's cards and on the Home Screen: the tones, a trend, a bar, a
/// scale, the tanks.

extension BlockTone {
    /// A tone in a card: the status color pulled a little toward the text, so a green number
    /// reads as a value rather than a light (src/web/styles.css, `--tone-*`).
    var color: Color {
        switch self {
        case .positive: return Theme.mix(Theme.success, Theme.text, 0.82)
        case .negative: return Theme.mix(Theme.danger, Theme.text, 0.84)
        case .warning: return Theme.mix(Theme.warning, Theme.text, 0.84)
        case .neutral: return .secondary
        }
    }
}

extension WidgetBlock {
    /// Stands where the app could not obtain a value.
    static var noData: String { String(localized: "No data") }
}

/// A change is colored only when the app says whether it is good or bad: up is not always good.
struct BlockDelta: View {
    let delta: WidgetBlock.Delta
    let showsLabel: Bool

    var body: some View {
        let arrow = delta.value > 0 ? "▲ " : (delta.value < 0 ? "▼ " : "")
        let label = showsLabel ? (delta.label?.text() ?? "") : ""
        Text(verbatim: arrow + BlockFormat.string(abs(delta.value), delta.number) + (label.isEmpty ? "" : " \(label)"))
            .font(.caption.weight(.medium)).monospacedDigit()
            .foregroundStyle(delta.tone?.color ?? Color.secondary)
            .lineLimit(1)
    }
}

/// A trend's points as a line or bars. A line breaks at a missing point rather than bridging it,
/// with a faint area under each unbroken run; bars stand on a zero line, the latest at full
/// strength and the history behind it quieter, so today reads at a glance. Each part is one shape: a view per bar made a card
/// with a chart many times heavier to lay out and to scroll than one without.
struct Spark: View {
    let block: WidgetBlock
    /// The point a finger rests on: its bar at full strength, or a rule and a dot over a line.
    var hover: Int? = nil
    /// Nil where nothing can be read under a finger (the Home Screen).
    var onHover: ((Int?) -> Void)?

    var body: some View {
        let points = block.points ?? []
        let values = points.compactMap(\.v)
        if values.isEmpty {
            Text("No history yet").font(.caption).foregroundStyle(.secondary).frame(maxWidth: .infinity, alignment: .leading)
        } else {
            let fromZero = block.signed == true || block.style == "bar"
            let lo = fromZero ? min(0, values.min() ?? 0) : (values.min() ?? 0)
            let hi = fromZero ? max(0, values.max() ?? 0) : (values.max() ?? 0)
            let scale = SparkScale(points: points, lo: lo, span: hi - lo == 0 ? 1 : hi - lo)
            let last = hover ?? points.lastIndex { $0.v != nil }
            Group {
                if block.style != "bar" {
                    ZStack {
                        SparkLine(scale: scale, area: true).fill(Theme.accent.opacity(0.14))
                        SparkLine(scale: scale).stroke(Theme.accent, style: StrokeStyle(lineWidth: 2, lineCap: .round, lineJoin: .round))
                    }
                } else {
                    ZStack {
                        if block.signed == true {
                            SparkBars(scale: scale, positive: true, only: last).fill(BlockTone.positive.color)
                            SparkBars(scale: scale, positive: true, except: last).fill(BlockTone.positive.color.opacity(0.6))
                            SparkBars(scale: scale, positive: false, only: last).fill(BlockTone.negative.color)
                            SparkBars(scale: scale, positive: false, except: last).fill(BlockTone.negative.color.opacity(0.6))
                        } else {
                            SparkBars(scale: scale, only: last).fill(Theme.accent)
                            SparkBars(scale: scale, except: last).fill(Theme.accent.opacity(0.6))
                        }
                        SparkBaseline(scale: scale).stroke(Theme.text.opacity(0.18), lineWidth: 1)
                    }
                }
            }
            .overlay {
                GeometryReader { geo in
                    let rect = CGRect(origin: .zero, size: geo.size)
                    if block.style != "bar", let i = hover, points.indices.contains(i) {
                        let x = scale.step(in: rect) * (CGFloat(i) + 0.5)
                        Rectangle().fill(Theme.text.opacity(0.25)).frame(width: 1, height: geo.size.height).position(x: x, y: geo.size.height / 2)
                        if let v = points[i].v {
                            Circle().fill(Theme.accent).overlay(Circle().stroke(Theme.solid, lineWidth: 1.5))
                                .frame(width: 7, height: 7).position(x: x, y: scale.y(v, in: rect))
                        }
                    }
                    // A finger on the chart reads it, the nearest point to it.
                    if let onHover {
                        Color.clear.contentShape(Rectangle())
                            .simultaneousGesture(DragGesture(minimumDistance: 0)
                                .onChanged { g in onHover(WidgetInteract.nearestIndex(Double(g.location.x), width: Double(geo.size.width), count: points.count)) }
                                .onEnded { _ in onHover(nil) })
                    }
                }
            }
            .accessibilityHidden(true)
        }
    }
}

/// Where a trend's points fall in the rectangle its chart is given.
private struct SparkScale {
    let points: [WidgetBlock.Point]
    let lo: Double
    let span: Double

    func step(in rect: CGRect) -> CGFloat { rect.width / CGFloat(max(points.count, 2)) }
    func y(_ v: Double, in rect: CGRect) -> CGFloat { rect.height - CGFloat((v - lo) / span) * rect.height }
}

private struct SparkBars: Shape {
    let scale: SparkScale
    /// The bars at or above zero, those below it, or all of them for nil.
    var positive: Bool?
    /// Only the bar at this index, or every bar but it.
    var only: Int?
    var except: Int?

    func path(in rect: CGRect) -> Path {
        let step = scale.step(in: rect), zero = scale.y(0, in: rect)
        var path = Path()
        for (i, point) in scale.points.enumerated() {
            guard let v = point.v, positive == nil || (v >= 0) == positive else { continue }
            if let only, i != only { continue }
            if let except, i == except { continue }
            let y = scale.y(v, in: rect)
            let bar = CGRect(x: CGFloat(i) * step + step * 0.15, y: min(y, zero), width: max(step * 0.7, 1), height: max(abs(y - zero), 1))
            path.addRoundedRect(in: bar, cornerSize: CGSize(width: min(1.2, bar.width / 2), height: min(1.2, bar.height / 2)))
        }
        return path
    }
}

private struct SparkBaseline: Shape {
    let scale: SparkScale

    func path(in rect: CGRect) -> Path {
        var path = Path()
        path.move(to: CGPoint(x: 0, y: scale.y(0, in: rect)))
        path.addLine(to: CGPoint(x: rect.width, y: scale.y(0, in: rect)))
        return path
    }
}

/// The line through the points, or with `area` the region under each unbroken run of it down to
/// the chart's floor.
private struct SparkLine: Shape {
    let scale: SparkScale
    var area = false

    func path(in rect: CGRect) -> Path {
        let step = scale.step(in: rect)
        var path = Path()
        var run: [CGPoint] = []
        func close() {
            defer { run = [] }
            guard area, run.count > 1, let first = run.first, let last = run.last else { return }
            path.move(to: CGPoint(x: first.x, y: rect.height))
            run.forEach { path.addLine(to: $0) }
            path.addLine(to: CGPoint(x: last.x, y: rect.height))
            path.closeSubpath()
        }
        for (i, point) in scale.points.enumerated() {
            guard let v = point.v else {
                close()
                continue
            }
            let at = CGPoint(x: CGFloat(i) * step + step / 2, y: scale.y(v, in: rect))
            if !area { if run.isEmpty { path.move(to: at) } else { path.addLine(to: at) } }
            run.append(at)
        }
        close()
        return path
    }
}

struct ProgressBar: View {
    let block: WidgetBlock

    var body: some View {
        Capsule().fill(Theme.hairline)
            .overlay { ProgressFill(fraction: block.fraction).fill(block.tone != nil && block.tone != .neutral ? block.tone!.color : Theme.accent) }
            .frame(height: 6)
            .accessibilityHidden(true)
    }
}

/// The filled part of a progress bar: a capsule over the leading share of its track.
private struct ProgressFill: Shape {
    let fraction: Double

    func path(in rect: CGRect) -> Path {
        let width = rect.width * fraction
        return Path(roundedRect: CGRect(x: 0, y: 0, width: width, height: rect.height), cornerRadius: min(width, rect.height) / 2)
    }
}

/// A gauge's scale: its zones in their tones, and a marker where the value is.
struct GaugeScale: View {
    let block: WidgetBlock

    var body: some View {
        GeometryReader { geo in
            ZStack(alignment: .leading) {
                if let zones = block.zones, !zones.isEmpty {
                    ForEach(Array(segments(zones).enumerated()), id: \.offset) { _, s in
                        Rectangle().fill(s.tone.color.opacity(0.85))
                            .frame(width: max(geo.size.width * (s.end - s.start), 0))
                            .offset(x: geo.size.width * s.start)
                    }
                } else {
                    Rectangle().fill(Theme.hairline)
                }
            }
            .frame(width: geo.size.width, height: 6, alignment: .leading)
            .clipShape(Capsule())
            .overlay(alignment: .leading) {
                if let value = block.value {
                    // A round marker ringed in the surface color, lifted off the zones by a soft shadow.
                    Circle().fill(Theme.text).frame(width: 12, height: 12)
                        .background(Circle().fill(Theme.solid).padding(-3).shadow(color: .black.opacity(0.3), radius: 2, y: 1))
                        .offset(x: geo.size.width * block.position(value) - 6)
                }
            }
            .frame(height: 12)
        }
        .frame(height: 12)
        .accessibilityHidden(true)
    }

    private func segments(_ zones: [WidgetBlock.Zone]) -> [(start: Double, end: Double, tone: BlockTone)] {
        var from = block.min ?? 0
        return zones.map { z in
            let s = (block.position(from), block.position(Swift.min(z.to, block.max ?? 100)), z.tone)
            from = z.to
            return s
        }
    }
}

/// Up to three upright tanks side by side, each with its name and a short value (WidgetBlocks.tsx `Tanks`).
struct TanksView: View {
    let block: WidgetBlock
    var small = false
    /// Of a tank that stands above its words.
    var height: CGFloat = 63

    var body: some View {
        HStack(alignment: .bottom, spacing: small ? 10 : 8) {
            ForEach(Array((block.tanks ?? []).enumerated()), id: \.offset) { _, tank in
                let name = tank.label.text()
                let value = tank.shown()
                if small {
                    HStack(spacing: 6) {
                        TankShape(tank: tank).frame(width: 22, height: 29)
                        VStack(alignment: .leading, spacing: 0) {
                            Text(verbatim: name).font(.caption2).foregroundStyle(.secondary).lineLimit(1)
                            Text(verbatim: value ?? WidgetBlock.noData).font(.caption.weight(.semibold)).monospacedDigit().foregroundStyle(value == nil ? Color.secondary : Theme.text).lineLimit(1)
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                } else {
                    VStack(spacing: 2) {
                        TankShape(tank: tank).frame(width: height * 48 / 63, height: height)
                        Text(verbatim: name).font(.caption).foregroundStyle(.secondary).lineLimit(1).truncationMode(.tail)
                        Text(verbatim: value ?? WidgetBlock.noData).font(.subheadline.weight(.semibold)).monospacedDigit().foregroundStyle(value == nil ? Color.secondary : Theme.text).lineLimit(1)
                    }
                    .frame(maxWidth: .infinity)
                }
            }
        }
        .frame(maxWidth: .infinity)
    }
}

/// One cylinder filled to value / max in the tank's tone (the accent without one); past max it fills
/// and spills over the rim. Drawn in the web panel's units, a 64 x 84 box.
struct TankShape: View {
    let tank: WidgetBlock.Tank

    var body: some View {
        Canvas { ctx, size in
            let sx = size.width / 64, sy = size.height / 84
            let l = 8.0, r = 56.0, top = 12.0, bottom = 72.0, rx = 24.0, ry = 6.0, cx = 32.0
            func rect(_ x: Double, _ y: Double, _ w: Double, _ h: Double) -> CGRect { CGRect(x: x * sx, y: y * sy, width: w * sx, height: h * sy) }
            func ellipse(_ x: Double, _ y: Double, _ ex: Double, _ ey: Double) -> Path { Path(ellipseIn: rect(x - ex, y - ey, ex * 2, ey * 2)) }
            /// The side from height `y` down, with the rounded bottom.
            func side(_ x1: Double, _ x2: Double, _ y: Double) -> Path {
                var p = Path(rect(x1, y, x2 - x1, bottom - y))
                p.addPath(Path(ellipseIn: rect(x1, bottom - ry, x2 - x1, ry * 2)))
                return p
            }
            let level = tank.level
            let color = tank.tone.flatMap { $0 == .neutral ? nil : $0.color } ?? Theme.accent
            ctx.fill(ellipse(cx, bottom + ry + 3, rx + 4, 3), with: .color(Theme.text.opacity(0.14)))
            ctx.fill(side(l, r, top), with: .color(Theme.text.opacity(0.09)))
            ctx.stroke(side(l, r, top), with: .color(Theme.text.opacity(0.22)), lineWidth: 1)
            if tank.value != nil, level > 0.002 {
                let y = bottom - min(1, level) * (bottom - top)
                ctx.fill(side(l + 1.5, r - 1.5, y), with: .color(color))
                var shade = ctx
                shade.clip(to: Path(rect(cx + 8, 0, r - cx - 8, 84)))
                shade.fill(side(l + 1.5, r - 1.5, y), with: .color(.black.opacity(0.14)))
                ctx.fill(ellipse(cx, y, rx - 1.5, ry - 0.8), with: .color(color))
                ctx.fill(ellipse(cx, y, rx - 1.5, ry - 0.8), with: .color(.white.opacity(0.28)))
            }
            ctx.fill(Path(rect(l + 5, top + 4, 3, bottom - top - 5)), with: .color(.white.opacity(0.22)))
            ctx.fill(ellipse(cx, top, rx, ry), with: .color(Theme.text.opacity(0.07)))
            ctx.stroke(ellipse(cx, top, rx, ry), with: .color(Theme.text.opacity(0.32)), lineWidth: 1.2)
            if level > 1 {
                var spill = Path()
                spill.addEllipse(in: rect(cx - 13, top - 3, 14, 7))
                spill.addRoundedRect(in: rect(cx - 9, top, 6, 20), cornerSize: CGSize(width: 3 * sx, height: 3 * sy))
                ctx.fill(spill, with: .color(color))
            }
        }
        .accessibilityHidden(true)
    }
}
