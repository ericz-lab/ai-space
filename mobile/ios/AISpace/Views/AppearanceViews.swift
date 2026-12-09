import SwiftUI
import UIKit
import UniformTypeIdentifiers

/// Settings › Appearance's working state: the adjustments being made before Save, the mode they
/// are for, the preset waiting on Keep / Clear, and the file being shared or read.
@MainActor
final class AppearanceState: ObservableObject {
    /// The overrides as edited; nil while nothing is being changed.
    @Published var draft: ThemePrefs?
    @Published var editingDark = false
    @Published var pendingPreset: String?
    @Published var exportURL: URL?
    @Published var importing = false
    @Published var message: String?
    @Published var failed = false
}

/// Settings › Appearance (src/web/ThemeSettings.tsx): the mode, the theme (with Keep / Clear of the
/// adjustments when it changes), the accent, background, corner radius and glow of each mode, and the
/// theme as a file in the panel's own format, shared out and read back in.
struct AppearanceCards: View {
    @ObservedObject var model: AppModel
    @StateObject private var state = AppearanceState()
    @Environment(\.colorScheme) private var scheme

    var body: some View {
        let saved = model.themeOverrides
        let draft = state.draft ?? saved
        let dark = state.editingDark
        let preset = ThemePreset.named(model.themeID)
        let shown = preset.applying(draft)
        let palette = dark ? shown.dark : shown.light
        SectionCards {
            SettingsCard {
                LabeledContent("Appearance") {
                    Picker("Appearance", selection: $model.appearance) {
                        Text("Follow system").tag(Appearance.system)
                        Text("Light").tag(Appearance.light)
                        Text("Dark").tag(Appearance.dark)
                    }
                    .labelsHidden()
                }
                .settingsRow(vertical: 6)
                CardDivider()
                LabeledContent("Theme") {
                    Picker("Theme", selection: Binding(get: { model.themeID }, set: { pick($0) })) {
                        ForEach(ThemePreset.all) { Text(LocalizedStringKey($0.name)).tag($0.id) }
                    }
                    .labelsHidden()
                }
                .settingsRow(vertical: 6)
            }
            SettingsCard {
                CardHead("Customize")
                Picker("Mode", selection: $state.editingDark) {
                    Text("Light").tag(false)
                    Text("Dark").tag(true)
                }
                .pickerStyle(.segmented)
                .settingsRow(vertical: 6)
                Text(dark ? "Changes here apply to the dark look; the other mode keeps its own." : "Changes here apply to the light look; the other mode keeps its own.")
                    .font(.caption).foregroundStyle(.secondary).settingsRow(vertical: 4)
                preview(palette, radius: shown.radius(dark: dark), glow: shown.glow(dark: dark))
                    .environment(\.colorScheme, dark ? .dark : .light)
                    .settingsRow(vertical: 6)
                CardDivider()
                ColorPicker("Accent color", selection: colorBinding("accent", palette.accent), supportsOpacity: false).settingsRow(vertical: 6)
                CardDivider()
                ColorPicker("Background color", selection: colorBinding("background", palette.ground), supportsOpacity: false).settingsRow(vertical: 6)
                CardDivider()
                VStack(alignment: .leading, spacing: 4) {
                    HStack {
                        Text("Corner radius")
                        Spacer()
                        Text(verbatim: "\(Int(shown.radius(dark: dark)))").foregroundStyle(.secondary).monospacedDigit()
                    }
                    Slider(value: Binding(get: { Double(shown.radius(dark: dark)) }, set: { edit("radius", .number($0.rounded())) }), in: 0...28, step: 1)
                        .accessibilityLabel(Text("Corner radius"))
                }
                .settingsRow(vertical: 6)
                CardDivider()
                Toggle("Background glow", isOn: Binding(get: { shown.glow(dark: dark) }, set: { edit("glow", .bool($0)) })).settingsRow(vertical: 6)
                CardDivider()
                HStack(spacing: 8) {
                    Button("Reset to default") { reset() }
                        .disabled(draft[dark: dark].isEmpty)
                    Spacer()
                    if state.draft != nil {
                        Button("Cancel") { state.draft = nil }
                        Button("Save") { save() }.buttonStyle(.borderedProminent)
                    }
                }
                .buttonStyle(.bordered).controlSize(.small)
                .settingsRow(vertical: 8)
                if state.draft != nil {
                    Text("Previewing unsaved changes").font(.caption).foregroundStyle(.secondary).settingsRow(vertical: 4)
                }
            }
            SettingsCard {
                HStack(spacing: 10) {
                    Button { export() } label: { Label("Export", systemImage: "square.and.arrow.up") }
                    Spacer()
                    Button { state.importing = true } label: { Label("Import", systemImage: "square.and.arrow.down") }
                }
                .buttonStyle(.bordered).controlSize(.small)
                .settingsRow(vertical: 8)
                if let m = state.message {
                    Text(verbatim: m).font(.footnote).foregroundStyle(state.failed ? Theme.danger : Color.secondary).settingsRow(vertical: 6)
                }
            }
            SettingsNote("The theme file is the panel's own: one exported from a browser's Settings › Appearance imports here, and one exported here imports there. Blur and surface opacity in a file are kept, though the phone does not draw them.")
        }
        .onAppear { state.editingDark = scheme == .dark }
        .confirmationDialog(Text(verbatim: presetPrompt), isPresented: Binding(get: { state.pendingPreset != nil }, set: { if !$0 { state.pendingPreset = nil } }), titleVisibility: .visible) {
            Button("Keep adjustments") { finishPick(keep: true) }
            Button("Clear adjustments", role: .destructive) { finishPick(keep: false) }
        }
        .sheet(isPresented: Binding(get: { state.exportURL != nil }, set: { if !$0 { state.exportURL = nil } })) {
            if let url = state.exportURL { ShareSheet(items: [url]) }
        }
        .fileImporter(isPresented: $state.importing, allowedContentTypes: [.json, .plainText, .data]) { result in
            importFile(result)
        }
    }

    private var presetPrompt: String {
        let name = state.pendingPreset.map { String(localized: String.LocalizationValue(ThemePreset.named($0).name)) } ?? ""
        return String(localized: "You have adjustments on top of the current theme. Keep them on \(name), or clear them?")
    }

    /// A small surface in the look being edited: the ground, a card, the accent.
    private func preview(_ p: ThemePreset.Palette, radius: CGFloat, glow: Bool) -> some View {
        ZStack {
            Color(hex: p.ground)
            if glow {
                HStack(spacing: -20) {
                    Circle().fill(Color(hex: p.glowA)).frame(width: 70)
                    Circle().fill(Color(hex: p.glowB)).frame(width: 60)
                    Circle().fill(Color(hex: p.glowC)).frame(width: 70)
                }
                .blur(radius: 20).opacity(0.8)
            }
            HStack(spacing: 10) {
                RoundedRectangle(cornerRadius: radius, style: .continuous).fill(Color(hex: p.solid)).frame(width: 90, height: 44)
                    .overlay(Text(verbatim: "Aa").foregroundStyle(Color(hex: p.text)))
                Capsule().fill(Color(hex: p.accent)).frame(width: 70, height: 28)
            }
        }
        .frame(height: 76)
        .clipShape(RoundedRectangle(cornerRadius: max(radius - 4, 6), style: .continuous))
        .accessibilityHidden(true)
    }

    private func colorBinding(_ token: String, _ current: UInt32) -> Binding<Color> {
        Binding(get: { Color(hex: current) }, set: { color in
            var r: CGFloat = 0, g: CGFloat = 0, b: CGFloat = 0, a: CGFloat = 0
            UIColor(color).getRed(&r, green: &g, blue: &b, alpha: &a)
            let c = ThemeRGBA(r: Int((min(max(r, 0), 1) * 255).rounded()), g: Int((min(max(g, 0), 1) * 255).rounded()), b: Int((min(max(b, 0), 1) * 255).rounded()), a: 1)
            edit(token, .color(ThemeColor.format(c)))
        })
    }

    private func edit(_ token: String, _ value: ThemeValue?) {
        var d = state.draft ?? model.themeOverrides
        d[dark: state.editingDark].set(token, value)
        state.draft = d
        state.message = nil
    }

    private func reset() {
        var d = state.draft ?? model.themeOverrides
        d[dark: state.editingDark] = ThemeOverrides()
        state.draft = d
    }

    private func save() {
        guard let d = state.draft else { return }
        state.draft = nil
        model.themeOverrides = d
    }

    private func pick(_ id: String) {
        guard id != model.themeID else { return }
        if model.themeOverrides.hasOverrides || state.draft?.hasOverrides == true {
            state.pendingPreset = id
        } else {
            model.themeID = id
        }
    }

    private func finishPick(keep: Bool) {
        guard let id = state.pendingPreset else { return }
        state.pendingPreset = nil
        if keep {
            if let d = state.draft { model.themeOverrides = d }
        } else {
            model.themeOverrides = ThemePrefs(mode: "system", presetId: "")
        }
        state.draft = nil
        model.themeID = id
    }

    private func export() {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("ai-space-theme.json")
        do {
            try Data(ThemeFile.export(model.themePrefs).utf8).write(to: url, options: .atomic)
            state.exportURL = url
        } catch {
            state.failed = true
            state.message = error.localizedDescription
        }
    }

    private func importFile(_ result: Result<URL, Error>) {
        state.failed = true
        switch result {
        case .failure(let e):
            state.message = String(localized: "Import failed; nothing changed: \(e.localizedDescription)")
        case .success(let url):
            let scoped = url.startAccessingSecurityScopedResource()
            defer { if scoped { url.stopAccessingSecurityScopedResource() } }
            guard let data = try? Data(contentsOf: url) else {
                state.message = String(localized: "Import failed; nothing changed: \(ThemeIssue(code: .notJson).text)")
                return
            }
            switch ThemeFile.import(data, presets: ThemePreset.all.map(\.id)) {
            case .failure(let e):
                state.message = String(localized: "Import failed; nothing changed: \(e.text)")
            case .success(let prefs):
                state.draft = nil
                model.takeTheme(prefs)
                state.failed = false
                state.message = String(localized: "Theme imported.")
            }
        }
    }
}
