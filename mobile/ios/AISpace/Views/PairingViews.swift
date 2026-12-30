import AVFoundation
import SwiftUI
import UIKit

/// Connecting this device to a Space by the code its computer shows (docs/remote.md#pairing): the link from the
/// camera or the clipboard, then the pairing it starts.
@MainActor
final class PairingFlow: ObservableObject {
    @Published var isOpen = false
    @Published private(set) var session: PairingSession?
    /// Why what was scanned or pasted cannot be used.
    @Published private(set) var refusal: String?
    /// The name the person gave the Space, if any.
    var name = ""
    private var lastRefused: String?

    /// Takes a scanned or pasted text, or says why not. True when a pairing began.
    @discardableResult
    func take(_ text: String, in model: AppModel) -> Bool {
        guard session == nil else { return false }
        do {
            let link = try PairingLink.parse(text)
            let session = PairingSession(link: link, claim: try PairingClaim.make())
            session.onCredential = { [weak self, weak model] in
                guard let self, let model else { return false }
                return await model.paired(link.space, credential: $0, name: self.name)
            }
            refusal = nil
            self.session = session
            session.start()
            return true
        } catch {
            // The camera sees the same code many times a second.
            guard text != lastRefused || refusal == nil else { return false }
            lastRefused = text
            refusal = Self.message(error)
            return false
        }
    }

    /// Back to the camera, for another code.
    func scanAgain() {
        session?.stop()
        session = nil
        refusal = nil
        lastRefused = nil
    }

    static func message(_ error: Error) -> String {
        switch error as? PairingLink.Refusal {
        case .other: return String(localized: "This is not a code that connects a device. It is on the computer, in Settings › Connect a device.")
        case .insecure: return String(localized: "This link is not secure, so it was not opened. It must start with https://.")
        case .incomplete: return String(localized: "Part of this link is missing. Copy it again, or scan the code.")
        case nil: return error.localizedDescription
        }
    }
}

/// The camera until there is a code, then where the pairing stands.
struct PairView: View {
    @ObservedObject var model: AppModel
    @ObservedObject var flow: PairingFlow
    let close: () -> Void

    var body: some View {
        ZStack {
            Theme.ground.ignoresSafeArea()
            if let session = flow.session {
                PairingSteps(model: model, flow: flow, session: session, network: model.network)
            } else {
                ScanCode(model: model, flow: flow)
            }
        }
        .navigationTitle(Text("Connect to a computer"))
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .cancellationAction) { Button("Cancel", action: close) }
        }
        .navigationBarBackButtonHidden()
        .onDisappear { flow.scanAgain() }
    }
}

// MARK: The camera

/// Whether the app may use the camera, and whether there is one.
@MainActor
private final class CameraAccess: ObservableObject {
    enum State { case asking, ready, denied, none }
    @Published private(set) var state = State.asking

    func ask() async {
        guard AVCaptureDevice.default(for: .video) != nil else { return state = .none }
        switch AVCaptureDevice.authorizationStatus(for: .video) {
        case .authorized: state = .ready
        case .notDetermined: state = await AVCaptureDevice.requestAccess(for: .video) ? .ready : .denied
        default: state = .denied
        }
    }
}

private struct ScanCode: View {
    @ObservedObject var model: AppModel
    @ObservedObject var flow: PairingFlow
    @StateObject private var camera = CameraAccess()
    @Environment(\.scenePhase) private var phase

    var body: some View {
        ScrollView {
            VStack(spacing: 20) {
                Text("On your computer, open Settings › Connect a device and show the code.")
                    .font(.body).multilineTextAlignment(.center).fixedSize(horizontal: false, vertical: true)
                finder
                    .aspectRatio(1, contentMode: .fit).frame(maxWidth: 360)
                    .clipShape(RoundedRectangle(cornerRadius: Theme.radius, style: .continuous))
                if let refusal = flow.refusal {
                    Label(refusal, systemImage: "exclamationmark.circle")
                        .font(.footnote).foregroundStyle(Theme.danger)
                        .fixedSize(horizontal: false, vertical: true)
                        .accessibilityAddTraits(.updatesFrequently)
                }
                VStack(spacing: 8) {
                    // The system's own button: what is on the clipboard is read on this tap, without a question.
                    PasteButton(payloadType: String.self) { texts in
                        let text = texts.first ?? ""
                        Task { @MainActor in flow.take(text, in: model) }
                    }
                    .buttonBorderShape(.capsule)
                    Text("Or copy the link next to the code and paste it here.")
                        .font(.footnote).foregroundStyle(.secondary).multilineTextAlignment(.center)
                }
            }
            .padding(24).frame(maxWidth: 480).frame(maxWidth: .infinity)
        }
        // Access may have been given in iOS Settings meanwhile.
        .task(id: phase) { if phase == .active { await camera.ask() } }
    }

    @ViewBuilder private var finder: some View {
        switch camera.state {
        case .asking: Color.black.opacity(0.85)
        case .ready: CodeCamera { flow.take($0, in: model) }.accessibilityLabel(Text("Camera view for the code"))
        case .denied:
            instead("camera.fill", Text("The app may not use the camera. Allow it in iOS Settings, or paste the link.")) {
                Button("Open iOS Settings") {
                    if let url = URL(string: UIApplication.openSettingsURLString) { UIApplication.shared.open(url) }
                }
                .buttonStyle(.bordered)
            }
        case .none: instead("camera.fill", Text("This device has no camera. Paste the link instead.")) { EmptyView() }
        }
    }

    private func instead<Action: View>(_ symbol: String, _ words: Text, @ViewBuilder _ action: () -> Action) -> some View {
        VStack(spacing: 14) {
            Image(systemName: symbol).font(.largeTitle).foregroundStyle(.secondary).accessibilityHidden(true)
            words.font(.subheadline).foregroundStyle(.secondary).multilineTextAlignment(.center)
            action()
        }
        .padding(24).frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Color.primary.opacity(0.06))
    }
}

/// The back camera, which looks for QR codes and nothing else. No picture is taken or kept.
private struct CodeCamera: UIViewRepresentable {
    let found: (String) -> Void

    func makeUIView(context: Context) -> CodeCameraView { CodeCameraView() }
    func updateUIView(_ view: CodeCameraView, context: Context) { view.found = found }
    static func dismantleUIView(_ view: CodeCameraView, coordinator: ()) { view.stop() }
}

final class CodeCameraView: UIView, AVCaptureMetadataOutputObjectsDelegate {
    var found: (String) -> Void = { _ in }
    private let capture = AVCaptureSession()
    private let queue = DispatchQueue(label: "dev.ai-space.code-camera")
    private var turn: AVCaptureDevice.RotationCoordinator?
    private var turning: NSKeyValueObservation?

    override class var layerClass: AnyClass { AVCaptureVideoPreviewLayer.self }
    private var preview: AVCaptureVideoPreviewLayer { layer as! AVCaptureVideoPreviewLayer }

    override init(frame: CGRect) {
        super.init(frame: frame)
        backgroundColor = .black
        preview.videoGravity = .resizeAspectFill
        preview.session = capture
        guard let camera = AVCaptureDevice.default(.builtInWideAngleCamera, for: .video, position: .back) ?? AVCaptureDevice.default(for: .video),
              let input = try? AVCaptureDeviceInput(device: camera), capture.canAddInput(input) else { return }
        capture.addInput(input)
        let output = AVCaptureMetadataOutput()
        guard capture.canAddOutput(output) else { return }
        capture.addOutput(output)
        output.setMetadataObjectsDelegate(self, queue: .main)
        output.metadataObjectTypes = output.availableMetadataObjectTypes.filter { $0 == .qr }
        // The picture stands upright however an iPad is held.
        let turn = AVCaptureDevice.RotationCoordinator(device: camera, previewLayer: preview)
        self.turn = turn
        turning = turn.observe(\.videoRotationAngleForHorizonLevelPreview, options: [.initial, .new]) { [weak self] turn, _ in
            let angle = turn.videoRotationAngleForHorizonLevelPreview
            DispatchQueue.main.async {
                guard let connection = self?.preview.connection, connection.isVideoRotationAngleSupported(angle) else { return }
                connection.videoRotationAngle = angle
            }
        }
        queue.async { [capture] in capture.startRunning() }
    }

    required init?(coder: NSCoder) { fatalError("made in code only") }

    func stop() { queue.async { [capture] in capture.stopRunning() } }

    func metadataOutput(_ output: AVCaptureMetadataOutput, didOutput objects: [AVMetadataObject], from connection: AVCaptureConnection) {
        guard let text = objects.lazy.compactMap({ ($0 as? AVMetadataMachineReadableCodeObject)?.stringValue }).first else { return }
        found(text)
    }
}

// MARK: The steps

private struct PairingSteps: View {
    @ObservedObject var model: AppModel
    @ObservedObject var flow: PairingFlow
    @ObservedObject var session: PairingSession
    @ObservedObject var network: NetworkWatch
    @Environment(\.scenePhase) private var phase

    var body: some View {
        ScrollView {
            VStack(spacing: 18) {
                content
            }
            .multilineTextAlignment(.center)
            .padding(.horizontal, 28).padding(.vertical, 48)
            .frame(maxWidth: 480).frame(maxWidth: .infinity)
        }
        .onChange(of: phase) { before, now in if now == .active, before != .active { session.wake() } }
        .onChange(of: network.isOffline) { _, offline in if !offline { session.wake() } }
        .onChange(of: session.state) { _, state in
            if state == .done { model.openPaired(session.space) }
        }
    }

    @ViewBuilder private var content: some View {
        switch session.state {
        case .connecting:
            ConnectingMark()
            title(session.isRetrying ? Text("Connecting again…") : Text("Connecting…"))
            if network.isOffline {
                words(Text("This device is offline. It goes on once there is a network."))
            } else if session.isRetrying {
                words(Text("This device's network dropped for a moment. No need to scan again."))
            }
        case .allow(let number):
            title(Text("Allow this device on your computer"))
            Text(verbatim: number)
                .font(.system(size: 56, weight: .semibold, design: .rounded)).monospacedDigit().kerning(6)
                .accessibilityLabel(Text(verbatim: number.map(String.init).joined(separator: " ")))
            words(Text("Click Allow there if it shows the same number."))
            if session.isRetrying {
                Label { Text(network.isOffline ? "This device is offline. It goes on once there is a network." : "Connecting again…") } icon: { ProgressView().controlSize(.small) }
                    .font(.footnote).foregroundStyle(.secondary)
            }
        case .done:
            symbol("checkmark.circle.fill", Theme.success)
            title(Text("Connected"))
        case .refused:
            symbol("hand.raised.fill", Theme.warning)
            title(Text("Your computer refused this device"))
            words(Text("If that was a mistake, show a new code there and scan it."))
            scanAgain
        case .expired:
            symbol("clock.badge.exclamationmark.fill", Theme.warning)
            title(Text("This code is no longer valid"))
            words(Text("A code works once, for five minutes. Show a new one on your computer and scan it."))
            scanAgain
        case .notKept:
            symbol("exclamationmark.triangle.fill", Theme.danger)
            title(Text("This device was allowed, but could not keep its access"))
            words(Text("Show a new code on your computer and scan it."))
            scanAgain
        case .unreachable:
            symbol("wifi.exclamationmark", Theme.warning)
            title(Text("Can't reach your computer"))
            words(Text("Check that it is on and online, and that this device has a network. The code can still be used."))
            Button { session.start() } label: { Text("Try Again").font(.headline).frame(maxWidth: .infinity).padding(.vertical, 6) }
                .buttonStyle(.borderedProminent)
            Button("Scan another code") { flow.scanAgain() }
        case .untrusted:
            symbol("lock.trianglebadge.exclamationmark.fill", Theme.danger)
            title(Text("This connection is not safe"))
            words(Text("What answered could not prove that it is your computer, so nothing was sent. The network you are on may be interfering; try another one."))
            scanAgain
        case .notASpace:
            symbol("questionmark.circle.fill", Theme.warning)
            title(Text("This is not a Space that connects devices"))
            words(Text(verbatim: session.space.host ?? ""))
            scanAgain
        }
    }

    private var scanAgain: some View {
        Button { flow.scanAgain() } label: { Text("Scan a new code").font(.headline).frame(maxWidth: .infinity).padding(.vertical, 6) }
            .buttonStyle(.borderedProminent)
    }

    private func title(_ text: Text) -> some View { text.font(.title2.weight(.semibold)).fixedSize(horizontal: false, vertical: true) }
    private func words(_ text: Text) -> some View { text.foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true) }
    private func symbol(_ name: String, _ tint: Color) -> some View {
        Image(systemName: name).font(.system(size: 48)).foregroundStyle(tint).accessibilityHidden(true)
    }
}

// MARK: Not let in

/// In place of a Space whose computer does not know this device, or not any more: a new code is the way back.
struct UnpairedView: View {
    @ObservedObject var model: AppModel
    let connection: Connection
    @StateObject private var flow = PairingFlow()

    var body: some View {
        ContentUnavailableView {
            Label(connection.isPaired ? "Scan again to use \(connection.name)" : "This device is not connected yet", systemImage: "qrcode.viewfinder")
        } description: {
            if connection.isPaired { Text("This device was removed on the computer, or signed out here.") }
            Text("On the computer, open Settings › Connect a device, show a new code and scan it.")
        } actions: {
            Button("Scan the code") { flow.isOpen = true }.buttonStyle(.borderedProminent)
            Button("Spaces") { model.showingSpaces = true }
        }
        .sheet(isPresented: $flow.isOpen) {
            NavigationStack { PairView(model: model, flow: flow) { flow.isOpen = false } }
        }
    }
}
