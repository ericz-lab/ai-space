import AppIntents
import SwiftUI
import WidgetKit

/// The Home Screen widget: one of a Space's own widgets (`kind: items`), picked in its settings. What it shows and when
/// it asks again: mobile/ios/README.md#home-screen-widgets.
@main
struct SpaceWidgets: WidgetBundle {
    var body: some Widget { SpaceWidget() }
}

struct SpaceWidget: Widget {
    init() { Theme.current = ThemePreset.named(ThemePreset.defaultID) }

    var body: some WidgetConfiguration {
        AppIntentConfiguration(kind: PhoneWidgetKind.id, intent: PickWidgetIntent.self, provider: Provider()) { entry in
            EntryView(entry: entry)
        }
        .configurationDisplayName("Space Widget")
        .description("Shows one of your Space's widgets.")
        .supportedFamilies([.systemSmall, .systemMedium, .systemLarge])
    }
}

struct Entry: TimelineEntry {
    var date: Date
    var pick: PhoneWidgetPick?
    var state: PhoneWidgetState
    var note: PhoneWidgetNote?
    var isUnasked = false
}

struct Provider: AppIntentTimelineProvider {
    func placeholder(in context: Context) -> Entry { Entry(date: Date(), state: .unpicked(noSpace: false)) }

    func snapshot(for intent: PickWidgetIntent, in context: Context) async -> Entry { await entry(intent) }

    func timeline(for intent: PickWidgetIntent, in context: Context) async -> Timeline<Entry> {
        let first = await entry(intent)
        let entries = PhoneWidgetRules.moments(first.state, note: first.note, now: first.date).map { at in
            Entry(date: at, pick: first.pick, state: first.state, note: first.note.flatMap { $0.ends > at ? $0 : nil })
        }
        return Timeline(entries: entries, policy: .after(first.date.addingTimeInterval(first.isUnasked ? PhoneWidgetRules.soon : PhoneWidgetRules.interval)))
    }

    private func entry(_ intent: PickWidgetIntent) async -> Entry {
        let pick = intent.widget.flatMap { PhoneWidgetPick(key: $0.id) }
        guard let reader = await PhoneWidgetReader.shared else { return Entry(date: Date(), pick: pick, state: .unpicked(noSpace: true)) }
        let (state, note, isUnasked) = await reader.state(pick)
        return Entry(date: Date(), pick: pick, state: state, note: note, isUnasked: isUnasked)
    }
}

struct EntryView: View {
    let entry: Entry
    @Environment(\.widgetFamily) private var family

    var body: some View {
        PhoneWidgetView(state: entry.state, note: entry.note, size: size, now: entry.date, pick: entry.pick) { action, label in
            guard let pick = entry.pick else { return label }
            return AnyView(Button(intent: SendActionIntent(pick, action)) { label }.buttonStyle(.plain))
        }
        .widgetURL(target)
        .containerBackground(Theme.solid, for: .widget)
    }

    private var size: PhoneWidgetSize {
        switch family {
        case .systemSmall: return .small
        case .systemMedium: return .medium
        default: return .large
        }
    }

    private var target: URL {
        guard let pick = entry.pick else { return PhoneWidgetLink.app(nil) }
        switch entry.state {
        case .card(let widget, _), .failed(let widget, _): return PhoneWidgetLink.open(widget, space: pick.space)
        case .spaceGone: return PhoneWidgetLink.app(nil)
        default: return PhoneWidgetLink.app(pick.space)
        }
    }
}

/// A touch on a check or a button, sent from the Home Screen without the app. iOS draws the widget again when it is
/// done, with what the Space answered.
struct SendActionIntent: AppIntent {
    static var title: LocalizedStringResource { "Space Widget" }
    static var isDiscoverable: Bool { false }

    @Parameter(title: "Widget") var widget: String
    @Parameter(title: "Action") var action: String
    /// Whether the check was ticked in the picture that was touched.
    @Parameter(title: "Done") var done: Bool

    init() {}

    init(_ pick: PhoneWidgetPick, _ action: WidgetAction) {
        widget = pick.key
        self.action = action.id
        done = action.done
    }

    func perform() async throws -> some IntentResult {
        if let pick = PhoneWidgetPick(key: widget) {
            await PhoneWidgetReader.shared?.send(action, done: done, from: pick)
            // iOS draws the touched one again; the others of its Space may show the change too.
            WidgetCenter.shared.reloadTimelines(ofKind: PhoneWidgetKind.id)
        }
        return .result()
    }
}
