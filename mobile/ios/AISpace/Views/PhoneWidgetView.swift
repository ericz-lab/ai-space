import SwiftUI
import WidgetKit

/// A widget as it stands on the Home Screen, in one of its three sizes: the title, the first block large and as many
/// rows as fit, or a list. The app's sheet shows the same picture before it is placed.
struct PhoneWidgetView: View {
    let state: PhoneWidgetState
    var note: PhoneWidgetNote?
    let size: PhoneWidgetSize
    /// What the times in it count from.
    let now: Date
    /// The place on the Home Screen this is, for its links and controls; nil in a picture of it.
    var pick: PhoneWidgetPick?
    /// A control that sends its action, around what it looks like.
    var control: (WidgetAction, AnyView) -> AnyView = { $1 }

    var body: some View {
        Group {
            switch state {
            case .card(let widget, let readAt): card(widget, readAt: readAt)
            case .failed(let widget, let why):
                says(widget.displayTitle(), String(localized: "No data right now"), why)
            case .unpicked(let noSpace):
                noSpace ? says("ai-space", String(localized: "Add a Space in the app first")) : says("ai-space", String(localized: "No widget picked"), String(localized: "Touch and hold, then Edit Widget."))
            case .signedOut(let space): says(space, String(localized: "Signed out"), String(localized: "Tap to sign in."))
            case .unpaired(let space): says(space, String(localized: "This device is not connected any more"), String(localized: "Tap to scan a new code."))
            case .spaceGone: says("ai-space", String(localized: "This Space was removed"), String(localized: "Touch and hold to pick another widget."))
            case .widgetGone(let space): says(space, String(localized: "This widget is gone"), String(localized: "Touch and hold to pick another."))
            case .unreachable(let space): says(space, String(localized: "The Space does not answer"), String(localized: "It is tried again by itself."))
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        // Larger than this, a line no longer holds its words.
        .dynamicTypeSize(...(size == .large ? DynamicTypeSize.accessibility1 : .xxxLarge))
    }

    // MARK: A sentence

    private func says(_ title: String, _ sentence: String, _ more: String = "") -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(verbatim: title).font(.footnote.weight(.semibold)).foregroundStyle(.secondary).lineLimit(1)
            Spacer(minLength: 0)
            Text(verbatim: sentence).font(.subheadline.weight(.semibold)).foregroundStyle(Theme.text).lineLimit(4).minimumScaleFactor(0.85)
            if !more.isEmpty { Text(verbatim: more).font(.footnote).foregroundStyle(.secondary).lineLimit(3).minimumScaleFactor(0.85) }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
        .accessibilityElement(children: .combine)
    }

    // MARK: A card

    private func card(_ widget: CatalogWidget, readAt: Date) -> some View {
        let lines = PhoneWidgetRules.lines(widget)
        let old = PhoneWidgetRules.age(widget, readAt: readAt, now: now)
        return Group {
            if lines.isEmpty {
                VStack(alignment: .leading, spacing: 6) {
                    head(widget, old: old, hidden: 0)
                    Spacer(minLength: 0)
                    Text("Nothing to show.").font(.subheadline).foregroundStyle(.secondary)
                    Spacer(minLength: 0)
                    if size == .small { foot(widget, old: old) }
                }
            } else {
                fitting(widget, lines, old: old)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
    }

    /// The fullest drawing that fits the size at the reader's type: whole sentences if there is room, then cut ones
    /// and less under the first block, then fewer rows.
    private func fitting(_ widget: CatalogWidget, _ lines: [PhoneWidgetLine], old: Date?) -> some View {
        let isList = PhoneWidgetRules.isList(lines)
        // A small one is its first block; only the lines of a list stand in it several together.
        let shown = size == .small && !isList ? Array(lines.prefix(1)) : lines
        return Room { height, line in
            ViewThatFits(in: .vertical) {
                ForEach(PhoneWidgetRules.counts(size, of: shown, isList: isList, height: height, line: line), id: \.self) { n in
                    drawing(widget, lines, n, isList: isList, old: old, text: 2, bare: false)
                    if size != .small, n > 1 { drawing(widget, lines, n, isList: isList, old: old, text: 1, bare: false) }
                    if size != .small, n > 1, !isList { drawing(widget, lines, n, isList: isList, old: old, text: 1, bare: true) }
                }
                drawing(widget, lines, 1, isList: isList, old: old, text: 2, bare: true)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        }
    }

    @ViewBuilder private func drawing(_ widget: CatalogWidget, _ lines: [PhoneWidgetLine], _ n: Int, isList: Bool, old: Date?, text: Int, bare: Bool) -> some View {
        let hidden = lines.count - n
        VStack(alignment: .leading, spacing: size == .large ? 10 : 6) {
            head(widget, old: old, hidden: hidden)
            if isList, size != .small || n > 1 {
                rows(widget, lines.prefix(n), text: text)
                Spacer(minLength: 0)
            } else if size == .medium, n > 1 {
                HStack(alignment: .top, spacing: 16) {
                    lead(widget, lines[0], bare: bare, narrow: true).frame(maxWidth: .infinity, alignment: .topLeading)
                    rows(widget, lines.prefix(n).dropFirst(), text: 1, narrow: true).frame(maxWidth: .infinity, alignment: .topLeading)
                }
                Spacer(minLength: 0)
            } else {
                lead(widget, lines[0], bare: bare, narrow: size == .small)
                if n > 1 { rows(widget, lines.prefix(n).dropFirst(), text: text).padding(.top, 4) }
                Spacer(minLength: 0)
            }
            if size == .small { foot(widget, old: old) }
        }
    }

    private func head(_ widget: CatalogWidget, old: Date?, hidden: Int) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 6) {
            Text(verbatim: widget.displayTitle()).font(.footnote.weight(.semibold)).foregroundStyle(.secondary).lineLimit(1)
            Spacer(minLength: 0)
            if size != .small, note != nil || old != nil || widget.stale == true {
                foot(widget, old: old).layoutPriority(1)
            } else if hidden > 0, size != .small || PhoneWidgetRules.isList(PhoneWidgetRules.lines(widget)) {
                Text(verbatim: "+\(hidden)").font(.footnote).monospacedDigit().foregroundStyle(.secondary)
                    .accessibilityLabel(Text("\(hidden) more"))
            }
        }
    }

    /// The word about the last touch, else how old the data is.
    @ViewBuilder private func foot(_ widget: CatalogWidget, old: Date?) -> some View {
        if let note {
            Text(verbatim: note.text).font(.caption.weight(.medium)).foregroundStyle(note.isError ? BlockTone.negative.color : Color.secondary).lineLimit(size == .small ? 2 : 1)
        } else if let old {
            Label { Text("As of \(PhoneWidgetClock.text(old, now: now))") } icon: { Image(systemName: "clock") }
                .labelStyle(Tight()).font(.caption).foregroundStyle(.secondary).lineLimit(1)
        } else if widget.stale == true {
            Text("Its machine is offline").font(.caption).foregroundStyle(.secondary).lineLimit(1)
        }
    }

    // MARK: Lines

    /// `text`: how many lines a label may take; `narrow`: in half the width, beside the first block.
    private func rows(_ widget: CatalogWidget, _ lines: some RandomAccessCollection<PhoneWidgetLine>, text: Int, narrow: Bool = false) -> some View {
        VStack(alignment: .leading, spacing: size == .large ? 9 : 5) {
            ForEach(Array(lines.enumerated()), id: \.offset) { _, line in
                switch line {
                case .item(let item): linked(line, widget) { self.item(item, text) }
                case .block(let block): row(block, widget, line, text, narrow)
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .topLeading)
    }

    private func item(_ item: CatalogWidget.Item, _ text: Int) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            Text(verbatim: item.text).font(size == .small ? .footnote : .subheadline).foregroundStyle(Theme.text).lineLimit(text)
            Spacer(minLength: 0)
            if size != .small, let date = item.time.flatMap(ISO8601.parse) { clock(date) }
        }
        .accessibilityElement(children: .combine)
    }

    @ViewBuilder private func row(_ block: WidgetBlock, _ widget: CatalogWidget, _ line: PhoneWidgetLine, _ text: Int, _ narrow: Bool) -> some View {
        let value = block.shown(), ticked = block.action?.done == true
        HStack(alignment: .center, spacing: 8) {
            mark(block, widget, size == .large ? 19 : 17)
            linked(line, widget) {
                VStack(alignment: .leading, spacing: 4) {
                    HStack(alignment: .firstTextBaseline, spacing: 6) {
                        Text(verbatim: block.label.text()).font(size == .small ? .footnote : .subheadline).lineLimit(text)
                            .foregroundStyle(ticked ? Color.secondary : block.type == .status ? Theme.text : Theme.text.opacity(0.78)).strikethrough(ticked)
                        Spacer(minLength: 0)
                        if block.type == .status {
                            // A ticked box says it already where there is no room for words.
                            if let value, size != .small || block.action?.kind != .check { Text(verbatim: value).font(.footnote).foregroundStyle(.secondary).lineLimit(1) }
                            if size != .small, let date = block.time.flatMap(ISO8601.parse) { clock(date) }
                        } else if block.type != .tanks {
                            Text(verbatim: value ?? WidgetBlock.noData).font((narrow ? Font.footnote : .subheadline).weight(.medium)).monospacedDigit()
                                .foregroundStyle(value == nil ? Color.secondary : tint(block) ?? Theme.text).lineLimit(1).layoutPriority(1)
                            if let delta = block.delta, block.type == .metric, size == .large { BlockDelta(delta: delta, showsLabel: false) }
                        }
                    }
                    switch block.type {
                    case .trend: if size == .large { Spark(block: block).frame(height: 22) }
                    case .progress: ProgressBar(block: block)
                    case .gauge: GaugeScale(block: block)
                    case .tanks: if narrow { tankRows(block) } else { TanksView(block: block, small: true) }
                    default: EmptyView()
                    }
                }
                .accessibilityElement(children: .combine)
            }
            if !narrow { button(block, widget) }
        }
        // Beside the words of a narrow row it would leave them no room.
        if narrow { button(block, widget) }
    }

    /// Tanks one below the other, where they have no room side by side.
    private func tankRows(_ block: WidgetBlock) -> some View {
        VStack(spacing: 4) {
            ForEach(Array((block.tanks ?? []).prefix(4).enumerated()), id: \.offset) { _, tank in
                HStack(spacing: 7) {
                    TankShape(tank: tank).frame(width: 15, height: 20)
                    Text(verbatim: tank.label.text()).font(.footnote).foregroundStyle(Theme.text.opacity(0.78)).lineLimit(1)
                    Spacer(minLength: 0)
                    Text(verbatim: tank.shown() ?? WidgetBlock.noData).font(.footnote.weight(.semibold)).monospacedDigit()
                        .foregroundStyle(tank.shown() == nil ? Color.secondary : Theme.text).lineLimit(1).layoutPriority(1)
                }
                .accessibilityElement(children: .combine)
            }
        }
    }

    // MARK: The first block

    private func lead(_ widget: CatalogWidget, _ line: PhoneWidgetLine, bare: Bool, narrow: Bool) -> some View {
        Group {
            switch line {
            case .item(let item):
                Text(verbatim: item.text).font(.headline).foregroundStyle(Theme.text).lineLimit(4)
            case .block(let block) where block.type == .status:
                status(block, widget)
            case .block(let block):
                value(block, widget, bare: bare, narrow: narrow)
            }
        }
        .frame(maxWidth: .infinity, alignment: .topLeading)
    }

    private func status(_ block: WidgetBlock, _ widget: CatalogWidget) -> some View {
        let ticked = block.action?.done == true
        return HStack(alignment: .firstTextBaseline, spacing: 8) {
            mark(block, widget, 23)
            VStack(alignment: .leading, spacing: 3) {
                Text(verbatim: block.label.text()).font(.headline).foregroundStyle(ticked ? Color.secondary : Theme.text).strikethrough(ticked).lineLimit(3)
                if let value = block.shown(), !value.isEmpty { Text(verbatim: value).font(.subheadline).foregroundStyle(.secondary).lineLimit(2) }
                if let date = block.time.flatMap(ISO8601.parse) { clock(date) }
                button(block, widget).padding(.top, 2)
            }
            .accessibilityElement(children: .contain)
        }
    }

    private func value(_ block: WidgetBlock, _ widget: CatalogWidget, bare: Bool, narrow: Bool) -> some View {
        let value = block.shown(), caption = bare ? nil : block.caption?.text()
        return VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 6) {
                if block.action?.kind == .check { mark(block, widget, 19) }
                Text(verbatim: block.label.text()).font(.footnote).foregroundStyle(Theme.text.opacity(0.78)).lineLimit(1)
            }
            if block.type == .tanks {
                if narrow, (block.tanks?.count ?? 0) > 2 { tankRows(block) } else { TanksView(block: block, small: bare && !narrow, height: size == .large ? 63 : 40) }
            } else {
                Text(verbatim: value ?? WidgetBlock.noData)
                    .font(.system(value == nil ? .title3 : size == .large ? .largeTitle : .title, design: .rounded).weight(.semibold)).monospacedDigit()
                    .foregroundStyle(value == nil ? Color.secondary : tint(block) ?? Theme.text)
                    .lineLimit(1).minimumScaleFactor(0.5)
                if block.type == .metric, let delta = block.delta { BlockDelta(delta: delta, showsLabel: true) }
            }
            switch block.type {
            case .trend: Spark(block: block).frame(minHeight: bare ? 18 : 28, idealHeight: bare ? 18 : 30, maxHeight: size == .large ? 56 : 46)
            case .progress: ProgressBar(block: block).padding(.vertical, 2)
            case .gauge: GaugeScale(block: block).padding(.vertical, 2)
            default: EmptyView()
            }
            if let caption, !caption.isEmpty { Text(verbatim: caption).font(.caption).foregroundStyle(.secondary).lineLimit(2) }
            button(block, widget)
        }
        .accessibilityElement(children: .contain)
    }

    // MARK: Parts

    private func tint(_ block: WidgetBlock) -> Color? {
        guard block.type == .gauge || block.type == .metric, let tone = block.effectiveTone, tone != .neutral else { return nil }
        return tone.color
    }

    private func clock(_ date: Date) -> some View {
        Text(verbatim: PhoneWidgetClock.text(date, now: now)).font(.caption).monospacedDigit().foregroundStyle(.secondary).lineLimit(1).layoutPriority(1)
    }

    /// The round box of a check, else the dot of a state in its tone.
    @ViewBuilder private func mark(_ block: WidgetBlock, _ widget: CatalogWidget, _ size: CGFloat) -> some View {
        if let check = PhoneWidgetRules.sendable(block.action, of: widget), check.kind == .check {
            control(check, AnyView(
                Image(systemName: check.done ? "checkmark.circle.fill" : "circle").font(.system(size: size, weight: check.done ? .regular : .light))
                    .foregroundStyle(check.done ? Theme.accent : Theme.text.opacity(0.55)).widgetAccentable()
                    // Room for a finger around it.
                    .padding(6).contentShape(Rectangle())
                    // The same word stands on every check of a list ("Bought"), and sounds like one that is ticked.
                    .accessibilityLabel(Text(verbatim: block.label.text())).accessibilityValue(check.done ? Text("Done") : Text("Not done"))
            ))
            .padding(-6)
        } else if block.type == .status {
            Circle().fill(block.tone?.color ?? Color.secondary).frame(width: 8, height: 8)
                .alignmentGuide(.firstTextBaseline) { $0[.bottom] + 1 }.accessibilityHidden(true)
        }
    }

    /// A block's button. One that asks first is answered in the app, where a tap on it leads like any other.
    @ViewBuilder private func button(_ block: WidgetBlock, _ widget: CatalogWidget) -> some View {
        if let action = block.action, action.kind == .button, widget.peer == nil {
            let label = AnyView(
                Text(verbatim: action.label.text()).font(.footnote.weight(.semibold)).foregroundStyle(Theme.accent).lineLimit(1)
                    .padding(.horizontal, 10).frame(minHeight: 24).background(Capsule().fill(Theme.accent.opacity(0.14))).contentShape(Capsule())
            )
            Group { if PhoneWidgetRules.sendable(action, of: widget) != nil { control(action, label) } else { label } }
                .accessibilityLabel(Text(verbatim: "\(action.label.text()), \(block.label.text())"))
        }
    }

    /// A row with a page of its own leads there, where a size takes more than one target.
    @ViewBuilder private func linked<Content: View>(_ line: PhoneWidgetLine, _ widget: CatalogWidget, @ViewBuilder _ content: () -> Content) -> some View {
        if size != .small, let pick, let url = PhoneWidgetLink.row(line.url, of: widget, space: pick.space) {
            Link(destination: url, label: content)
        } else {
            content()
        }
    }
}

/// The height there is, and that of a line of text at the reader's size.
private struct Room<Content: View>: View {
    @ScaledMetric(relativeTo: .subheadline) private var line: CGFloat = 18
    @ViewBuilder let content: (CGFloat, CGFloat) -> Content

    var body: some View { GeometryReader { content($0.size.height, line) } }
}

private struct Tight: LabelStyle {
    func makeBody(configuration: Configuration) -> some View {
        HStack(spacing: 3) { configuration.icon; configuration.title }
    }
}
