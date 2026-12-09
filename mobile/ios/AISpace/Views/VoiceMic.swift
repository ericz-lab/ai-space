import SwiftUI

/// The microphone of a text box (the command box, the chat's and the Orders composers): shown only
/// when `GET /api/voice` says the Space can transcribe, it records into the box's text after what
/// is there and never sends it. A stop button while recording, a spinner while the last words
/// are transcribed; recording ends with the app in the background or the box gone.
struct VoiceMic: View {
    @ObservedObject var voice: OmniboxVoice
    let api: SpaceAPI
    @Binding var text: String
    var size: CGFloat = 17
    /// After each update of the text (the command box takes the focus back).
    var onText: () -> Void = {}
    @Environment(\.scenePhase) private var scenePhase

    var body: some View {
        Group {
            if voice.available || voice.busy {
                Button {
                    voice.toggle(api: api, prefix: text) { heard in
                        text = heard
                        onText()
                    }
                } label: {
                    Group {
                        if voice.transcribing { ProgressView().controlSize(.small) }
                        else { Image(systemName: voice.recording || voice.starting ? "stop.circle.fill" : "mic.fill").font(.system(size: size)) }
                    }
                    .frame(minWidth: 28, minHeight: 28).contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .foregroundStyle(voice.recording ? Theme.danger : Theme.text)
                .disabled(voice.transcribing)
                .accessibilityLabel(Text(voice.recording || voice.starting ? "Stop Recording" : "Voice Input"))
            }
        }
        .task(id: api.base) { await voice.check(api: api) }
        .onChange(of: api.base) { _, _ in voice.cancel() }
        .onChange(of: scenePhase) { _, phase in if phase == .background { voice.cancel() } }
        .onDisappear { voice.cancel() }
        .alert("Voice Input", isPresented: Binding(get: { voice.error != nil }, set: { if !$0 { voice.error = nil } })) {
            Button("OK") { voice.error = nil }
        } message: { Text(verbatim: voice.error ?? "") }
    }
}
