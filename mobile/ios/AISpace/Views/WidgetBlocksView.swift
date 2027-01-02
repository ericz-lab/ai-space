import SwiftUI

/// A widget's blocks as a state card, as the panel draws them (src/web/widgets/WidgetBlocks.tsx): the
/// first block is the hero, the rest compact rows, as many as the card's size holds on a page; more
/// rows are paged, with dots under them, a swipe across the rows moving one page
/// (`WidgetInteract.swipePage`). Each block carries what the card's store says of it: a check or a
/// button, Copy, a value that just changed, a point read under a finger.
struct WidgetBlocksView: View {
    let blocks: [WidgetBlock]
    let size: String?
    @ObservedObject var card: WidgetCardStore
    let widget: CatalogWidget
    let viewKey: String
    /// Whether the write-back controls work: a card of this Space.
    let acts: Bool
    /// Opens a block's link.
    let open: (String) -> Void

    var body: some View {
        if let hero = blocks.first {
            let rest = Array(blocks.dropFirst())
            let per = WidgetLayout.rows(size: size)
            let pages = WidgetInteract.pages(rest, per: per)
            VStack(alignment: .leading, spacing: 12) {
                linked(hero) { BlockHero(block: hero, ctx: ctx(0)) }
                if pages.count == 1, !rest.isEmpty {
                    rowStack(rest, from: 1)
                } else if pages.count > 1 {
                    paged(pages, per: per)
                }
            }
        }
    }

    private func ctx(_ index: Int) -> BlockContext {
        BlockContext(index: index, card: card, widget: widget, key: viewKey, acts: acts)
    }

    private func rowStack(_ rows: [WidgetBlock], from first: Int) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            ForEach(Array(rows.enumerated()), id: \.offset) { i, block in
                linked(block) { BlockRow(block: block, ctx: ctx(first + i)) }
            }
        }
        .frame(maxWidth: .infinity, alignment: .topLeading)
    }

    /// Pages side by side in a scroll view of their own: a horizontal swipe there moves the rows
    /// by one page under the panel's rule, and the vertical scroll and the screens' pager keep theirs.
    private func paged(_ pages: [[WidgetBlock]], per: Int) -> some View {
        let current = min(card.page, pages.count - 1)
        return VStack(spacing: 8) {
            ScrollView(.horizontal) {
                HStack(alignment: .top, spacing: 0) {
                    ForEach(Array(pages.enumerated()), id: \.offset) { pi, rows in
                        rowStack(rows, from: 1 + pi * per)
                            .containerRelativeFrame(.horizontal)
                            .id(pi)
                    }
                }
                .scrollTargetLayout()
            }
            .scrollIndicators(.hidden)
            .scrollTargetBehavior(WidgetPaging(pages: pages.count))
            .scrollPosition(id: Binding<Int?>(get: { current }, set: { if let p = $0, p != card.page { card.page = p; card.hover = nil } }))
            HStack(spacing: 6) {
                ForEach(0..<pages.count, id: \.self) { i in
                    Button { withAnimation { card.page = i } } label: {
                        Circle().fill(i == current ? Theme.text.opacity(0.7) : Theme.text.opacity(0.2)).frame(width: 6, height: 6)
                            .padding(5).contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityHidden(true)
                }
            }
            .frame(maxWidth: .infinity)
            .accessibilityElement()
            .accessibilityLabel(Text(String(format: String(localized: "Page %lld of %lld"), current + 1, pages.count)))
            .accessibilityAdjustableAction { dir in
                withAnimation { card.page = WidgetInteract.step(current, pages: pages.count, forward: dir == .increment) }
            }
        }
    }

    @ViewBuilder private func linked<Content: View>(_ block: WidgetBlock, @ViewBuilder _ content: () -> Content) -> some View {
        if let url = block.url, !url.isEmpty {
            Button { open(url) } label: { content().contentShape(Rectangle()) }.buttonStyle(.plain)
        } else {
            content()
        }
    }
}

/// Where a swipe across a card's rows settles: one page on from where it began when it went 40
/// points or more (the momentum counted), else back, as `WidgetInteract.swipePage` rules.
struct WidgetPaging: ScrollTargetBehavior {
    let pages: Int

    func updateTarget(_ target: inout ScrollTarget, context: TargetContext) {
        let width = context.containerSize.width
        guard width > 0 else { return }
        let start = Int((context.originalTarget.rect.minX / width).rounded())
        let dx = Double(target.rect.minX - CGFloat(start) * width)
        // The panel's dx is the finger's travel: moving the content forward is a swipe to the left.
        let page = WidgetInteract.swipePage(start, pages: pages, dx: -dx, dy: 0)
        target.rect.origin.x = CGFloat(page) * width
    }
}

/// What a block of a card needs of the card: its place, the card's store, whether it acts, and
/// the card's state as it was when drawn (values, so a change of them draws the block again).
struct BlockContext {
    let index: Int
    let card: WidgetCardStore
    let widget: CatalogWidget
    let key: String
    let acts: Bool
    let tickedIDs: Set<String>
    let busy: String?
    let copied: Bool
    let hover: Int?
    let mark: BlockChange?

    @MainActor init(index: Int, card: WidgetCardStore, widget: CatalogWidget, key: String, acts: Bool) {
        (self.index, self.card, self.widget, self.key, self.acts) = (index, card, widget, key, acts)
        tickedIDs = card.ticked
        busy = card.busy
        copied = card.copied == index
        hover = card.hover.flatMap { $0.key == key && $0.block == index ? $0.point : nil }
        mark = card.mark(index, key: key)
    }

    func action(_ b: WidgetBlock) -> WidgetAction? { acts ? b.action : nil }
    func ticked(_ b: WidgetBlock) -> Bool { b.action.map(ticked) ?? false }
    /// As the Space says it, turned over while the touch is on its way.
    func ticked(_ a: WidgetAction) -> Bool { a.kind == .check && tickedIDs.contains(a.id) != a.done }
    @MainActor func setHover(_ p: Int?) {
        let next = p.map { WidgetCardStore.Hover(key: key, block: index, point: $0) }
        if card.hover != next, p != nil || card.hover?.block == index { card.hover = next }
    }
    @MainActor func run(_ a: WidgetAction) { Task { await card.request(a, on: widget) } }
}

/// A round check in place of the status dot: ticked at once while its action is on the way.
struct BlockCheck: View {
    let action: WidgetAction
    let ctx: BlockContext
    var size: CGFloat = 18

    var body: some View {
        let on = ctx.ticked(action)
        Button { ctx.run(action) } label: {
            ZStack {
                Circle().strokeBorder(on ? Theme.accent : Theme.text.opacity(0.35), lineWidth: 1.5)
                if on {
                    Circle().fill(Theme.accent)
                    Image(systemName: "checkmark").font(.system(size: size * 0.5, weight: .bold)).foregroundStyle(.white)
                }
            }
            .frame(width: size, height: size).padding(4).contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(ctx.busy != nil && !ctx.tickedIDs.contains(action.id))
        .accessibilityLabel(Text(verbatim: action.label.text()))
        .accessibilityAddTraits(on ? [.isSelected] : [])
    }
}

/// A block's trailing controls: Copy (saying Copied for 1.5 s), then its button.
struct BlockControls: View {
    let block: WidgetBlock
    let ctx: BlockContext

    var body: some View {
        let button = ctx.action(block).flatMap { $0.kind == .button ? $0 : nil }
        if block.copy != nil || button != nil {
            HStack(spacing: 6) {
                if let copy = block.copy {
                    let done = ctx.copied
                    Button { ctx.card.copy(copy, block: ctx.index) } label: {
                        Group {
                            if done { Text("Copied").font(.caption2.weight(.semibold)) } else { Image(systemName: "doc.on.doc").font(.caption) }
                        }
                        .foregroundStyle(done ? Theme.accent : Color.secondary)
                        .frame(minWidth: 24, minHeight: 24).contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(Text(done ? "Copied" : "Copy"))
                }
                if let button {
                    Button { ctx.run(button) } label: {
                        Group {
                            if ctx.busy == button.id { ProgressView().controlSize(.mini) } else { Text(verbatim: button.label.text()).lineLimit(1) }
                        }
                        .font(.caption.weight(.semibold)).foregroundStyle(Theme.accent)
                        .padding(.horizontal, 10).frame(height: 24)
                        .background(Capsule().fill(Theme.accent.opacity(0.12)))
                        .contentShape(Capsule())
                    }
                    .buttonStyle(.plain)
                    .disabled(ctx.busy != nil)
                }
            }
        }
    }
}

extension View {
    /// A value that just changed: a brief tint behind it, green going up, red going down.
    func flashed(_ mark: BlockChange?) -> some View {
        let color: Color = mark == .up ? Theme.success : mark == .down ? Theme.danger : Theme.accent
        return padding(.horizontal, mark == nil ? 0 : 3)
            .background { if mark != nil { RoundedRectangle(cornerRadius: 4).fill(color.opacity(0.18)).transition(.opacity) } }
            .animation(.easeOut(duration: 0.6), value: mark)
    }
}

/// The first block, drawn large: its label, its value, and what its type adds. While a finger
/// rests on its chart the value is that point's and the caption its date.
struct BlockHero: View {
    let block: WidgetBlock
    let ctx: BlockContext

    var body: some View {
        let read = WidgetInteract.readout(block, point: ctx.hover)
        let value = read.map { $0.value } ?? block.shown()
        let tone = block.effectiveTone
        let check = ctx.action(block).flatMap { $0.kind == .check ? $0 : nil }
        let caption = read?.date ?? block.caption?.text()
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 6) {
                if let check, block.type != .status { BlockCheck(action: check, ctx: ctx, size: 16) }
                Text(verbatim: block.label.text()).font(.caption).foregroundStyle(.secondary).lineLimit(1)
                Spacer(minLength: 4)
                BlockControls(block: block, ctx: ctx)
            }
            if block.type == .status {
                HStack(spacing: 8) {
                    if let check { BlockCheck(action: check, ctx: ctx) } else {
                        Circle().fill(tone?.color ?? Color.secondary).frame(width: 10, height: 10)
                    }
                    Text(verbatim: value ?? "").font(.headline).foregroundStyle(Theme.text).lineLimit(2)
                        .strikethrough(ctx.ticked(block)).flashed(ctx.mark)
                }
                if let date = block.time.flatMap(Times.parse) {
                    Text(verbatim: Times.ago(date)).font(.caption).foregroundStyle(.secondary)
                }
            } else if block.type == .tanks {
                TanksView(block: block)
            } else {
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    Text(verbatim: value ?? WidgetBlock.noData)
                        .font(.system(.title, design: .rounded).weight(.semibold)).monospacedDigit()
                        .foregroundStyle(value == nil ? Color.secondary : (block.type == .gauge && tone != nil && tone != .neutral ? tone!.color : Theme.text))
                        .lineLimit(1).minimumScaleFactor(0.6)
                        .flashed(ctx.mark)
                    if block.type == .metric, let delta = block.delta { BlockDelta(delta: delta, showsLabel: true) }
                }
            }
            switch block.type {
            case .trend: Spark(block: block, hover: ctx.hover, onHover: ctx.setHover).frame(height: 48)
            case .progress: ProgressBar(block: block)
            case .gauge: GaugeScale(block: block)
            default: EmptyView()
            }
            if let caption, !caption.isEmpty {
                Text(verbatim: caption).font(.caption).foregroundStyle(read != nil ? Theme.text : Color.secondary).lineLimit(2)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .contain)
    }
}

/// A block after the first, on one line: label left, value right, its drawing below.
struct BlockRow: View {
    let block: WidgetBlock
    let ctx: BlockContext

    var body: some View {
        let read = WidgetInteract.readout(block, point: ctx.hover)
        let value = read.map { $0.value } ?? block.shown()
        let tone = block.effectiveTone
        let toned = (block.type == .gauge || block.type == .metric) && tone != nil && tone != .neutral
        let check = ctx.action(block).flatMap { $0.kind == .check ? $0 : nil }
        VStack(alignment: .leading, spacing: 5) {
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                if let check {
                    BlockCheck(action: check, ctx: ctx, size: 16).alignmentGuide(.firstTextBaseline) { $0[.bottom] - 6 }
                } else if block.type == .status {
                    Circle().fill(tone?.color ?? Color.secondary).frame(width: 7, height: 7).alignmentGuide(.firstTextBaseline) { $0[.bottom] - 2 }
                }
                Text(verbatim: block.label.text()).font(.subheadline).foregroundStyle(Theme.text.opacity(0.78)).lineLimit(1)
                    .strikethrough(ctx.ticked(block))
                Spacer(minLength: 8)
                if block.type != .tanks {
                    Text(verbatim: value ?? WidgetBlock.noData)
                        .font(.subheadline.weight(.medium)).monospacedDigit()
                        .foregroundStyle(value == nil ? Color.secondary : (toned ? tone!.color : Theme.text))
                        .lineLimit(1).layoutPriority(1)
                        .flashed(ctx.mark)
                }
                if block.type == .metric, let delta = block.delta { BlockDelta(delta: delta, showsLabel: false) }
                if block.type == .status, let date = block.time.flatMap(Times.parse) {
                    Text(verbatim: Times.ago(date)).font(.caption).foregroundStyle(.secondary).lineLimit(1)
                }
                if let read { Text(verbatim: read.date).font(.caption).foregroundStyle(Theme.text).lineLimit(1) }
                BlockControls(block: block, ctx: ctx)
            }
            switch block.type {
            case .trend: Spark(block: block, hover: ctx.hover, onHover: ctx.setHover).frame(height: 22)
            case .progress: ProgressBar(block: block)
            case .tanks: TanksView(block: block, small: true)
            case .gauge: GaugeScale(block: block)
            default: EmptyView()
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .contain)
    }
}
