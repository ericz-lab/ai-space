import SwiftUI

/// An icon or avatar from the Space: an emoji, a loaded image, or a symbol while it loads.
/// An app's icon is a rounded square; an agent's avatar is a circle, as a person's is.
struct EntryIcon: View {
    let icon: String?
    let fallback: String
    let icons: IconStore
    var size: CGFloat = 60
    var isRound = false
    @State private var image: UIImage?

    var body: some View {
        let shape = isRound ? AnyShape(Circle()) : AnyShape(RoundedRectangle(cornerRadius: size * 0.26, style: .continuous))
        Group {
            if let emoji = Icon.emoji(icon) {
                Text(verbatim: emoji).font(.system(size: size * 0.52))
                    .frame(width: size, height: size)
                    .background(.regularMaterial, in: shape)
            } else if let image {
                Image(uiImage: image).resizable().scaledToFill().frame(width: size, height: size)
                    .clipShape(shape)
            } else {
                Image(systemName: fallback).font(.system(size: size * 0.4)).foregroundStyle(.secondary)
                    .frame(width: size, height: size)
                    .background(.regularMaterial, in: shape)
            }
        }
        .overlay(shape.stroke(Theme.hairline))
        .accessibilityHidden(true)
        .task(id: icon) { image = icons.image(icon) }
        .onReceive(icons.updates.filter { $0 == nil || $0 == icon }) { changed in
            image = changed == nil ? nil : icons.image(icon)
        }
    }
}

extension CatalogueEntry {
    var fallbackSymbol: String {
        switch builtinID {
        case "settings"?: return "gearshape.fill"
        case "inbox"?: return "tray.fill"
        case "terminal"?: return "terminal.fill"
        case "desktop"?: return "display"
        case "store"?: return "bag.fill"
        case "shortcuts"?: return "bolt.fill"
        case "orders"?: return "text.bubble.fill"
        case .some: return "square.grid.2x2.fill"
        case nil: return kind == .agent ? "person.fill" : "app"
        }
    }
}

struct EntryTile: View {
    let entry: CatalogueEntry
    let icons: IconStore
    let peer: PeerStatus?
    /// The App Store tile's count of apps with an update.
    var updates: StoreUpdates? = nil
    /// An agent's state as a ring around its avatar, on the screens' tiles only.
    var ring: AgentRing? = nil
    let action: () -> Void
    @Environment(\.colorScheme) private var scheme

    private var artwork: Bool { Theme.current.backdrop != nil && Theme.glow }

    var body: some View {
        Button(action: action) {
            VStack(spacing: 6) {
                EntryIcon(icon: entry.icon, fallback: entry.fallbackSymbol, icons: icons, isRound: entry.kind == .agent)
                    .overlay { if let ring { AgentRingView(ring: ring) } }
                    .overlay(alignment: .topTrailing) { badge.offset(x: 4, y: -4) }
                    .overlay(alignment: .topTrailing) { if let updates { CountBadge(updates: updates).offset(x: 6, y: -6) } }
                    .opacity(dimmed ? 0.5 : 1)
                Text(verbatim: entry.displayTitle())
                    .font(.caption.weight(artwork ? .semibold : .medium))
                    // Over drawn artwork a name is set like a phone's home screen: white with a soft
                    // dark shadow on the dark versions, the text color without a shadow on the pale light ones.
                    .foregroundStyle(artwork && scheme == .dark ? Color.white : Theme.text)
                    .shadow(color: artwork && scheme == .dark ? Color(hex: 0x0F123C).opacity(0.55) : .clear, radius: 1, y: 1)
                    .multilineTextAlignment(.center).lineLimit(2)
                    .frame(maxWidth: .infinity)
                if let note {
                    Text(note).font(.caption2).foregroundStyle(.secondary).lineLimit(1)
                }
            }
            .frame(maxWidth: .infinity)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(Text(verbatim: AgentRings.label(entry.displayTitle(), ring)))
        .accessibilityValue(Text(stateLabel))
        .accessibilityAddTraits(.isButton)
    }

    private var dimmed: Bool { entry.reach == .peerOffline || entry.reach == .paused }

    /// The line under the title: the peer the entry lives on, or why it will not answer.
    private var note: String? {
        switch entry.reach {
        case .down: return String(localized: "not answering")
        case .paused: return String(localized: "paused")
        case .peerOffline: return entry.peer.map { String(localized: "\($0) offline") } ?? String(localized: "offline")
        default: return entry.peer
        }
    }

    private var stateLabel: String {
        switch entry.reach {
        case .up: return String(localized: "running")
        case .unknown, .link: return entry.peer ?? ""
        default: return note ?? ""
        }
    }

    /// Only what is wrong is marked: a tile without a badge is one that answers.
    @ViewBuilder private var badge: some View {
        switch entry.reach {
        case .down: dot(Theme.danger)
        case .peerOffline: symbol("wifi.slash")
        case .paused: symbol("pause.fill")
        case .up, .unknown, .link: EmptyView()
        }
    }

    private func dot(_ color: Color) -> some View {
        Circle().fill(color).frame(width: 12, height: 12).overlay(Circle().strokeBorder(Theme.solid, lineWidth: 2))
    }

    private func symbol(_ name: String) -> some View {
        Image(systemName: name).font(.system(size: 9, weight: .bold)).foregroundStyle(.white)
            .frame(width: 18, height: 18).background(Color.gray, in: Circle())
            .overlay(Circle().strokeBorder(Theme.solid, lineWidth: 2))
    }
}

/// The ring around a working or waiting agent's avatar, 7 pt outside it, taking no layout: an arc
/// fading in from a transparent tail that orbits once every 1.8 s while the agent works (still
/// under Reduce Motion), a still dashed ring while it waits for the person.
struct AgentRingView: View {
    let ring: AgentRing
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        Group {
            switch ring {
            case .waiting:
                Circle().strokeBorder(Theme.agentWait, style: StrokeStyle(lineWidth: 2, dash: [5, 4]))
            case .working:
                TimelineView(.animation(paused: reduceMotion)) { context in
                    let turn = context.date.timeIntervalSinceReferenceDate.truncatingRemainder(dividingBy: 1.8) / 1.8
                    Circle().trim(from: 0, to: 130.0 / 360)
                        .stroke(AngularGradient(colors: [Theme.agentWork.opacity(0), Theme.agentWork], center: .center,
                                                startAngle: .degrees(0), endAngle: .degrees(130)),
                                style: StrokeStyle(lineWidth: 3, lineCap: .round))
                        .padding(1.5)
                        .rotationEffect(.degrees(reduceMotion ? 0 : turn * 360))
                }
            }
        }
        .padding(-7)
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }
}

/// A tile on a screen: an agent's carries the ring of its state, read by the ring store.
struct ScreenTile: View {
    let entry: CatalogueEntry
    let icons: IconStore
    let peer: PeerStatus?
    var updates: StoreUpdates? = nil
    @ObservedObject var rings: AgentRingStore
    let action: () -> Void

    var body: some View {
        EntryTile(entry: entry, icons: icons, peer: peer, updates: updates, ring: rings.ring(entry), action: action)
    }
}

/// A number on a tile's icon, as the panel's tile badge (src/web/Tiles.tsx): 99+ above 99, nothing at 0.
struct CountBadge: View {
    @ObservedObject var updates: StoreUpdates

    var body: some View {
        if updates.count > 0 {
            Text(verbatim: updates.count > 99 ? "99+" : "\(updates.count)")
                .font(.caption2.weight(.bold)).monospacedDigit().foregroundStyle(.white)
                .padding(.horizontal, 6).frame(minWidth: 20, minHeight: 20)
                .background(Theme.danger, in: Capsule())
                .overlay(Capsule().strokeBorder(Theme.solid, lineWidth: 2))
                .accessibilityLabel(Text("\(updates.count) app updates"))
        }
    }
}

/// A widget of the Space as a card: its state card when the app sends blocks, its latest rows
/// otherwise, as the Space last read them from the app. A widget drawn by the app itself (an
/// embedded page) opens in the app's page instead. As on the panel (src/web/Tiles.tsx), a card of
/// this Space can be touched: its views switched, its rows paged, its values copied, a chart read
/// under a finger, its checks, buttons and input written back to the app, and its state refreshed
/// from the time in its head. A peer's card shows the same and writes nothing.
struct WidgetCard: View {
    let widget: CatalogWidget
    let icons: IconStore
    /// Opens a row's link, or the widget's own page for nil.
    let open: (String?) -> Void
    /// The card the Space answered after a write, in place of this one.
    var update: (CatalogWidget) -> Void = { _ in }
    var api: SpaceAPI? = nil
    /// The size whose rows the card shows, when this device resized it (WidgetGrid); nil for the Space's.
    var size: String? = nil
    /// In a row of the widget grid the card takes the row's height, the tallest card's.
    var fills = false
    @StateObject private var card: WidgetCardStore

    init(widget: CatalogWidget, icons: IconStore, api: SpaceAPI? = nil, size: String? = nil, fills: Bool = false,
         open: @escaping (String?) -> Void, update: @escaping (CatalogWidget) -> Void = { _ in }) {
        self.widget = widget
        self.icons = icons
        self.api = api
        self.size = size
        self.fills = fills
        self.open = open
        self.update = update
        _card = StateObject(wrappedValue: WidgetCardStore(api: api, copyText: { UIPasteboard.general.string = $0 }))
    }

    private var acts: Bool { WidgetCardStore.acts(widget) && api != nil }

    var body: some View {
        let blocks = card.blocks(of: widget)
        let key = card.view(of: widget)?.id ?? ""
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 10) {
                Button { open(nil) } label: {
                    HStack(spacing: 10) {
                        EntryIcon(icon: widget.icon, fallback: "rectangle.3.group", icons: icons, size: 28)
                        Text(verbatim: Lang.pick(widget.title, widget.i18n, \.title)).font(.subheadline.weight(.semibold)).foregroundStyle(Theme.text)
                            .lineLimit(1)
                        if let peer = widget.peer { Text(verbatim: peer).font(.caption).foregroundStyle(.secondary) }
                        Spacer(minLength: 0)
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                asOf
                Button { open(nil) } label: {
                    Image(systemName: "chevron.right").font(.caption.weight(.semibold)).foregroundStyle(.tertiary)
                        .frame(width: 20, height: 28).contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityHidden(true)
            }
            .padding(.horizontal, 14).padding(.vertical, 12)
            if let views = widget.cardViews, let view = card.view(of: widget) {
                viewTabs(views, on: view.id).padding(.horizontal, 14).padding(.bottom, 10)
            }
            // The head and the rows are apart by space alone, without a rule between them.
            rows(blocks, key: key).padding(.horizontal, 14).padding(.top, 2).padding(.bottom, 12)
            foot.padding(.horizontal, 14)
        }
        .frame(maxHeight: fills ? .infinity : nil, alignment: .top)
        .glass(bordered: false)
        .opacity(widget.stale == true ? 0.6 : 1)
        .onAppear { card.onUpdate = update; card.observe(blocks, key: key) }
        .onChange(of: blocks) { _, next in card.observe(next, key: key) }
    }

    /// The time of the payload in the head: a button that refreshes it on a card of this Space.
    @ViewBuilder private var asOf: some View {
        if widget.ok != false, let text = widget.asOf, let date = Times.parse(text) {
            let outdated = WidgetLayout.isOutdated(asOf: widget.asOf, staleAfterMs: widget.staleAfterMs)
            let label = outdated ? String(format: String(localized: "Out of date · %@"), Times.ago(date)) : Times.ago(date)
            if acts {
                Button { Task { await card.refresh(widget) } } label: {
                    HStack(spacing: 4) {
                        if card.refreshing { ProgressView().controlSize(.mini) } else { Image(systemName: "arrow.clockwise").font(.caption2.weight(.semibold)) }
                        Text(verbatim: label).font(.caption).lineLimit(1)
                    }
                    .foregroundStyle(outdated ? Theme.warning : Color.secondary)
                    .padding(.vertical, 4).contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .disabled(card.refreshing)
                .accessibilityLabel(Text(verbatim: label + " · " + (card.refreshing ? String(localized: "Refreshing…") : String(localized: "Refresh now"))))
            } else {
                Text(verbatim: label).font(.caption).foregroundStyle(outdated ? Theme.warning : Color.secondary).lineLimit(1)
            }
        }
    }

    private func viewTabs(_ views: [WidgetViewDef], on id: String) -> some View {
        HStack(spacing: 4) {
            ForEach(views) { v in
                let on = v.id == id
                Button { withAnimation(.easeOut(duration: 0.15)) { card.choose(v.id, on: widget) } } label: {
                    Text(verbatim: v.label.text()).font(.caption.weight(on ? .semibold : .regular)).lineLimit(1)
                        .foregroundStyle(on ? Theme.text : Color.secondary)
                        .padding(.horizontal, 10).frame(height: 26)
                        .background { if on { Capsule().fill(Theme.solid.opacity(0.9)) } }
                        .contentShape(Capsule())
                }
                .buttonStyle(.plain)
                .accessibilityAddTraits(on ? [.isSelected] : [])
            }
        }
        .padding(2)
        .background(Capsule().fill(Theme.text.opacity(0.06)))
        .accessibilityElement(children: .contain)
        .accessibilityLabel(Text("Views"))
    }

    @ViewBuilder private func rows(_ blocks: [WidgetBlock], key: String) -> some View {
        if widget.ok == false {
            Label { Text(verbatim: widget.error ?? String(localized: "not answering")) } icon: { Image(systemName: "exclamationmark.circle") }
                .font(.footnote).foregroundStyle(.secondary)
        } else if widget.kind == "embed" {
            // The app draws this card itself in a page; the phone opens that page.
            Button { open(nil) } label: {
                Label("Drawn by the app. Open it to see.", systemImage: "arrow.up.forward.app")
                    .font(.footnote).foregroundStyle(.secondary).frame(maxWidth: .infinity, alignment: .leading).contentShape(Rectangle())
            }
            .buttonStyle(.plain)
        } else if !blocks.isEmpty {
            VStack(alignment: .leading, spacing: 10) {
                WidgetBlocksView(blocks: blocks, size: size ?? widget.size, card: card, widget: widget, viewKey: key, acts: acts, open: { open($0) })
                if widget.stale == true {
                    Text("Last known; its machine is offline.").font(.caption).foregroundStyle(.secondary)
                }
            }
        } else if let items = widget.items, !items.isEmpty {
            VStack(alignment: .leading, spacing: 10) {
                ForEach(Array(items.prefix(4).enumerated()), id: \.offset) { _, item in
                    Button { open(item.url) } label: {
                        HStack(alignment: .firstTextBaseline, spacing: 8) {
                            Text(verbatim: item.text).font(.subheadline).foregroundStyle(Theme.text).lineLimit(2).multilineTextAlignment(.leading)
                            Spacer(minLength: 8)
                            if let date = item.time.flatMap(Times.parse) {
                                Text(verbatim: Times.ago(date))
                                    .font(.caption).foregroundStyle(.secondary).lineLimit(1).layoutPriority(1)
                            }
                        }
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                }
                if widget.stale == true {
                    Text("Last known; its machine is offline.").font(.caption).foregroundStyle(.secondary)
                }
            }
        } else {
            Text("Nothing to show.").font(.footnote).foregroundStyle(.secondary)
        }
    }

    /// The card's own controls (an input and buttons), the confirmation an action asks for, and
    /// what the last write said.
    @ViewBuilder private var foot: some View {
        let actions = acts ? widget.cardActions : []
        let input = actions.first { $0.kind == .input }
        let buttons = actions.filter { $0.kind == .button }
        if let asking = card.asking {
            HStack(spacing: 8) {
                Text(verbatim: asking.text).font(.footnote).foregroundStyle(Theme.text).lineLimit(2)
                Spacer(minLength: 4)
                Button("Cancel") { Task { await card.answer(false, on: widget) } }.buttonStyle(.bordered).controlSize(.small)
                Button(role: .destructive) { Task { await card.answer(true, on: widget) } } label: { Text(verbatim: asking.label) }
                    .buttonStyle(.borderedProminent).tint(Theme.danger).controlSize(.small)
            }
            .padding(.bottom, 12)
        } else if input != nil || !buttons.isEmpty {
            HStack(spacing: 8) {
                if let input {
                    TextField(text: $card.draft, prompt: Text(verbatim: (input.placeholder ?? input.label).text())) { Text(verbatim: input.label.text()) }
                        .font(.subheadline).textFieldStyle(.plain)
                        .padding(.horizontal, 12).frame(height: 34)
                        .background(Capsule().fill(Theme.text.opacity(0.06)))
                        .submitLabel(.send)
                        .onSubmit { Task { await card.submit(input, on: widget) } }
                        .disabled(card.busy != nil)
                    Button { Task { await card.submit(input, on: widget) } } label: {
                        Image(systemName: card.busy == input.id ? "ellipsis" : "arrow.up").font(.subheadline.weight(.bold))
                            .foregroundStyle(.white).frame(width: 34, height: 34).background(Circle().fill(Theme.accent))
                    }
                    .buttonStyle(.plain)
                    .disabled(card.busy != nil || card.draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    .accessibilityLabel(Text("Send"))
                } else {
                    Spacer(minLength: 0)
                }
                ForEach(buttons, id: \.id) { b in
                    Button { Task { await card.request(b, on: widget) } } label: {
                        Text(verbatim: b.label.text()).font(.subheadline.weight(.medium)).lineLimit(1)
                    }
                    .buttonStyle(.bordered).controlSize(.small)
                    .disabled(card.busy != nil)
                }
            }
            .padding(.bottom, 12)
        }
        if let note = card.note {
            Text(verbatim: note.text).font(.caption).foregroundStyle(note.error ? Theme.danger : Color.secondary)
                .lineLimit(3).padding(.bottom, 12)
                .accessibilityAddTraits(note.error ? [.isStaticText] : [])
        }
    }
}
