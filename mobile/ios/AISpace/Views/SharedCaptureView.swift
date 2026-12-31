import SwiftUI

/// Also embedded by the Share Extension; depends on no launcher or WebKit UI.
struct SharedCaptureView: View {
    @ObservedObject var model: SharedCaptureModel
    var close: () -> Void

    var body: some View {
        editor
        // Swiping the sheet away closes the editor without Done.
        .onDisappear { model.flushText() }
    }

    /// A note typed just before closing is still written: the extension may end right after.
    private func finish() {
        model.flushText()
        close()
    }

    private var editor: some View {
        NavigationStack {
            Form {
                if model.receiving { ProgressView("Loading picture…") }
                if let receipt = model.receipt {
                    Section {
                        Label("Saved", systemImage: "checkmark.circle.fill").foregroundStyle(.green)
                        Text(verbatim: receipt)
                    }
                }
                if let draft = model.draft {
                    Section {
                        if let image = CapturePicture.preview(draft.image) {
                            Image(uiImage: image).resizable().scaledToFit().frame(maxHeight: 240)
                                .accessibilityLabel(Text("Shared picture"))
                        }
                        Picker("Space", selection: Binding(get: { draft.connection ?? UUID() }, set: { id in
                            Task { await model.changeSpace(id) }
                        })) {
                            ForEach(model.spaces) { space in Text(verbatim: space.name).tag(space.id) }
                        }.disabled(model.busy || draft.attempted)
                        Picker("Save to", selection: Binding(get: { draft.target ?? "" }, set: { model.changeTarget($0) })) {
                            if model.targets.isEmpty { Text("No destination").tag("") }
                            ForEach(model.targets) { target in
                                Text(verbatim: target.displayTitle() + (target.peer.map { " · \($0)" } ?? "")).tag(target.id)
                            }
                        }.disabled(model.busy || model.loading || draft.attempted)
                        TextField("Add a note (optional)", text: Binding(get: { draft.text }, set: { model.changeText($0) }), axis: .vertical)
                            .lineLimit(2...5).disabled(model.busy || draft.attempted)
                        if draft.attempted {
                            Text("Retries keep the same picture and destination to avoid duplicate saves.")
                                .font(.footnote).foregroundStyle(.secondary)
                        }
                        Button { Task { await model.save() } } label: {
                            if model.busy { ProgressView() } else { Text(draft.attempted ? String(localized: "Retry Save") : String(localized: "Save")) }
                        }.disabled(!model.canSave)
                    } footer: {
                        Text("Unsaved pictures stay on this device in ai-space → Settings → Pending Shares.")
                    }
                }
                if model.loading { ProgressView("Loading destinations…") }
                if let error = model.error {
                    Section {
                        Text(verbatim: error).foregroundStyle(.red)
                        if model.draft != nil {
                            Button("Reload Destinations") { Task { await model.loadTargets() } }
                                .disabled(model.busy || model.loading)
                        }
                    }
                }
                if !model.drafts.isEmpty {
                    Section("Pending Shares") {
                        ForEach(model.drafts) { item in
                            HStack {
                                Button { Task { await model.edit(item) } } label: {
                                    HStack {
                                        if let image = CapturePicture.preview(item.image, maxPixelSize: 128) {
                                            Image(uiImage: image).resizable().scaledToFit().frame(width: 44, height: 44)
                                        }
                                        Text(item.text.isEmpty ? String(localized: "Shared picture") : item.text).lineLimit(2)
                                    }
                                }.disabled(model.busy)
                                Spacer()
                                Button(role: .destructive) { model.deleting = item } label: { Image(systemName: "trash") }
                                    .buttonStyle(.borderless).disabled(model.busy).accessibilityLabel(Text("Delete"))
                            }
                        }
                    }
                } else if model.draft == nil && model.receipt == nil && model.error == nil && !model.receiving {
                    Text("No pending shares.")
                }
            }
            .navigationTitle("ai-space")
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Done", action: finish).disabled(model.busy || model.receiving) } }
            .interactiveDismissDisabled(model.busy || model.receiving)
            .confirmationDialog("Delete this pending picture?", isPresented: Binding(get: { model.deleting != nil }, set: { if !$0 { model.deleting = nil } })) {
                Button("Delete", role: .destructive) { if let deleting = model.deleting { model.discard(deleting) }; model.deleting = nil }
            }
        }
    }
}
