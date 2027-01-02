import SwiftUI

/// "Add to Home Screen" on a widget's card of the shell (`aispace://widget?id=…`): the widget as it will look, and the
/// steps, since iOS lets no app place one itself.
struct PlaceWidgetSheet: View {
    let pick: PhoneWidgetPick
    let connection: Connection
    @ObservedObject var loader: CatalogueLoader
    @Environment(\.dismiss) private var dismiss
    @Environment(\.scenePhase) private var phase
    @State private var size = PhoneWidgetSize.medium
    @State private var isPlaced = false
    /// The Space was asked and has said what it has.
    @State private var asked = false

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(spacing: 20) {
                    if let widget = loader.catalogue?.widgets.first(where: { $0.id == pick.widget }) {
                        picture(widget)
                        if widget.kind == "items" {
                            steps(widget)
                        } else {
                            Text("This widget is a page of its app, which the Home Screen cannot show.").foregroundStyle(.secondary)
                        }
                    } else if asked {
                        ContentUnavailableView("This widget is gone", systemImage: "rectangle.3.group",
                                               description: Text("\(connection.name) has no such widget."))
                    } else {
                        ProgressView().padding(.top, 80)
                    }
                }
                .padding(20)
                .frame(maxWidth: 560)
                .frame(maxWidth: .infinity)
            }
            .background(Color(uiColor: .systemGroupedBackground))
            .navigationTitle(Text("Add to Home Screen"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } } }
        }
        .tint(Theme.accent)
        .task {
            // One that was just made is not in the catalogue of a moment ago.
            await loader.refresh()
            asked = true
            await PhoneWidgets.start(with: pick)
        }
        .task(id: phase) { isPlaced = await PhoneWidgets.placed()?.contains(pick) ?? false }
    }

    private func picture(_ widget: CatalogWidget) -> some View {
        VStack(spacing: 16) {
            PhoneWidgetView(state: widget.ok == false ? .failed(widget, widget.error ?? "") : .card(widget, readAt: loader.catalogue?.fetchedAt ?? Date()),
                            size: size, now: Date())
                .padding(16)
                .frame(maxWidth: size == .small ? 158 : 338, minHeight: size == .large ? 354 : 158, maxHeight: size == .large ? 354 : 158)
                .background(Theme.solid, in: RoundedRectangle(cornerRadius: 24, style: .continuous))
                .shadow(color: .black.opacity(0.08), radius: 12, y: 4)
                .accessibilityElement(children: .contain)
                .accessibilityLabel(Text("Preview"))
            Picker("Size", selection: $size) {
                Text("Small").tag(PhoneWidgetSize.small)
                Text("Medium").tag(PhoneWidgetSize.medium)
                Text("Large").tag(PhoneWidgetSize.large)
            }
            .pickerStyle(.segmented)
        }
    }

    private func steps(_ widget: CatalogWidget) -> some View {
        VStack(alignment: .leading, spacing: 14) {
            if isPlaced {
                Label("It is on your Home Screen already.", systemImage: "checkmark.circle.fill").font(.headline).foregroundStyle(Theme.accent)
                Text("You can add another one, in another size:").foregroundStyle(.secondary)
            }
            step(1, Text("Touch and hold an empty place on your Home Screen until the icons move."))
            step(2, add)
            step(3, Text("Find ai-space, swipe to the size you want, and tap Add Widget."))
            step(4, Text("If it shows something else, touch and hold it, tap Edit Widget, and pick “\(widget.displayTitle())”."))
            Text("It is read again about every half hour, as iOS allows, and when you open or leave this app.")
                .font(.footnote).foregroundStyle(.secondary).padding(.top, 4)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(16)
        .background(Color(uiColor: .secondarySystemGroupedBackground), in: RoundedRectangle(cornerRadius: 16, style: .continuous))
    }

    private var add: Text {
        if #available(iOS 18, *) { return Text("Tap Edit at the top, then Add Widget.") }
        return Text("Tap the + button at the top.")
    }

    private func step(_ number: Int, _ text: Text) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 12) {
            Text(verbatim: "\(number)").font(.subheadline.weight(.bold)).monospacedDigit().foregroundStyle(Theme.accent).frame(minWidth: 14)
            text.fixedSize(horizontal: false, vertical: true)
        }
        .accessibilityElement(children: .combine)
    }
}
