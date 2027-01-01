import AVFoundation
import Combine
import os
import UIKit

/// 50 s of 16 kHz PCM16 captured and not yet sent; the transcriber accepts 60 s pending.
private let maxVoiceBacklog = 50 * 32000

/// What the capture tap keeps, behind one lock: the bytes not yet sent, the whole recording for a
/// clip (until the live route is ready), and whether the live stream still takes audio.
private struct HeldAudio {
    var backlog = 0
    var clip: Data? = Data()
    var live = true
}

/// Streams bounded mono PCM to the panel's shared realtime transcriber. Never submits text.
/// Recording starts once the microphone is allowed; what is said before the transcriber is ready
/// (a cold model load takes about 15 s) is held, up to `maxVoiceBacklog`, and sent first.
/// When the live route is refused or drops before it was ready, the same recording goes up as a
/// WAV clip to `POST /api/voice/transcribe` once it ends, as on Android and the Mac: a Space whose
/// speech provider has no live mode still transcribes. The microphone is offered only where
/// `GET /api/voice` says the Space can transcribe (`available`, after `check`).
@MainActor
final class OmniboxVoice: ObservableObject {
    /// Whether the Space can transcribe; false until `check` has an answer.
    @Published private(set) var available = false
    /// What each Space answered, by its address, for the life of the app; a failed ask is asked again.
    private static var known: [String: Bool] = [:]
    @Published private(set) var recording = false
    @Published private(set) var transcribing = false
    @Published private(set) var starting = false
    @Published var error: String?
    var busy: Bool { recording || transcribing || starting }
    private var generation = 0
    private var engine: AVAudioEngine?
    private var socket: URLSessionWebSocketTask?
    private var receiver: Task<Void, Never>?
    private var sender: Task<Void, Never>?
    private var deadline: Task<Void, Never>?
    private var audio: AsyncStream<Data>.Continuation?
    private var captured: AsyncStream<Data>?
    private var ready = false
    private var began = Date()
    /// Bytes captured and not yet sent, the clip, and whether the live stream takes audio.
    private var held: OSAllocatedUnfairLock<HeldAudio>?
    private var transcript = VoiceTranscript(prefix: "")
    private var deliver: ((String) -> Void)?
    /// The live route will not answer: the recording goes up as a clip once it ends.
    private var clipOnly = false
    private var api: SpaceAPI?
    private var language = ""
    private var uploading: Task<Void, Never>?

    /// Asks the Space whether it can transcribe, once per Space for the life of the app.
    func check(api: SpaceAPI) async {
        let key = api.base.absoluteString
        if let can = Self.known[key] { available = can; return }
        available = false
        guard let body = try? await api.data(VoiceRoutes.status) else { return }
        let can = VoiceRoutes.canTranscribe(body)
        Self.known[key] = can
        available = can
    }

    func toggle(api: SpaceAPI, prefix: String, deliver: @escaping (String) -> Void) {
        if starting { cancel(); return }
        if recording { stop(); return }
        guard !busy else { return }
        error = nil; starting = true
        transcript = VoiceTranscript(prefix: prefix)
        self.deliver = deliver
        self.api = api
        // The language is read once per recording: Settings › General › Voice Language, else the app's.
        let language = VoiceLanguage.current
        self.language = language
        let generation = generation
        timeout(130, generation: generation)
        receiver = Task {
            guard await AVCaptureDevice.requestAccess(for: .audio) else {
                if generation == self.generation { fail(String(localized: "Allow microphone access in Settings to use voice input.")) }
                return
            }
            guard generation == self.generation else { return }
            do {
                try capture(generation: generation)
                starting = false; recording = true
                began = Date()
                timeout(90, generation: generation, stopRecording: true)
                var url = URLComponents(url: api.url("/api/voice/realtime"), resolvingAgainstBaseURL: true)!
                url.scheme = url.scheme == "https" ? "wss" : "ws"
                let socket = await api.socket(url.url!)
                guard generation == self.generation else { socket.cancel(); return }
                self.socket = socket
                socket.resume()
                do {
                    try await socket.send(.string(VoiceLanguage.startMessage(language: language)))
                } catch {
                    if generation == self.generation { linkFailed(socket, error) }
                    return
                }
                while !Task.isCancelled {
                    let message: URLSessionWebSocketTask.Message
                    do { message = try await socket.receive() } catch {
                        if generation == self.generation { linkFailed(socket, error) }
                        return
                    }
                    guard generation == self.generation else { return }
                    let data: Data
                    switch message {
                    case .data(let value): data = value
                    case .string(let value): data = Data(value.utf8)
                    @unknown default: throw SpaceAPIError.invalidResponse
                    }
                    let event = try JSONDecoder().decode(VoiceEvent.self, from: data)
                    switch event.type {
                    case "ready":
                        if !ready {
                            ready = true
                            // Live from here: the clip is not needed.
                            held?.withLock { $0.clip = nil }
                            if let most = event.dictation_seconds, most > 0, recording {
                                timeout(UInt64(max(1, most - Date().timeIntervalSince(began))), generation: generation, stopRecording: true)
                            }
                            send(generation: generation)
                        }
                    case "partial", "final":
                        guard let id = event.segment_id, let text = event.text else { throw SpaceAPIError.invalidResponse }
                        self.deliver?(transcript.update(id: id, text: text, final: event.type == "final"))
                    case "done": cancel(); return
                    case "error":
                        if ready { fail(event.message ?? String(localized: "Voice transcription failed.")) } else { fallBack() }
                        return
                    default: break
                    }
                }
            } catch { if generation == self.generation { fail(HubStore.message(error)) } }
        }
    }

    /// The live link failed: a refused sign-in says so, a link that never became ready falls back to the clip.
    private func linkFailed(_ socket: URLSessionWebSocketTask, _ error: Error) {
        let status = (socket.response as? HTTPURLResponse)?.statusCode
        switch VoiceRoutes.linkEnd(status: status, ready: ready) {
        case .signIn: fail(String(localized: "Sign in to the Space again, then retry."))
        case .clip: fallBack()
        case .fail: fail(HubStore.message(error))
        }
    }

    /// The live route will not answer: the recording, whole, goes up as a clip once it ends.
    private func fallBack() {
        guard !clipOnly else { return }
        clipOnly = true
        socket?.cancel(with: .goingAway, reason: nil); socket = nil
        sender?.cancel(); sender = nil
        held?.withLock { $0.live = false }
        captured = nil
        if transcribing { upload(generation: generation) }
    }

    private func upload(generation: Int) {
        guard let api else { return cancel() }
        deadline?.cancel()
        let pcm = held?.withLock { $0.clip } ?? nil
        guard let pcm, !pcm.isEmpty else { return cancel() }
        let fields = VoiceLanguage.uploadFields(language: language)
        uploading = Task {
            do {
                let wav = VoiceRoutes.wav(pcm)
                let answer = try await api.upload(VoiceRoutes.transcribe, field: "file", filename: "voice.wav", mimeType: "audio/wav", data: wav, fields: fields)
                guard generation == self.generation else { return }
                let heard = VoiceRoutes.transcribed(answer)
                let text = (heard ?? "").isEmpty ? nil : transcript.update(id: 0, text: heard!, final: true)
                let deliver = self.deliver
                cancel()
                if let text { deliver?(text) }
            } catch {
                if generation == self.generation { fail(HubStore.message(error)) }
            }
        }
    }

    private func capture(generation: Int) throws {
        let session = AVAudioSession.sharedInstance()
        try session.setCategory(.record, mode: .measurement)
        try session.setActive(true)
        let engine = AVAudioEngine()
        self.engine = engine
        let input = engine.inputNode
        let format = input.outputFormat(forBus: 0)
        guard format.sampleRate > 0, format.channelCount > 0,
              let output = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 16000, channels: 1, interleaved: true),
              let converter = AVAudioConverter(from: format, to: output) else { throw SpaceAPIError.invalidResponse }
        let (stream, continuation) = AsyncStream<Data>.makeStream()
        let held = OSAllocatedUnfairLock(initialState: HeldAudio())
        audio = continuation
        captured = stream
        self.held = held
        input.installTap(onBus: 0, bufferSize: 4096, format: format) { buffer, _ in
            let capacity = AVAudioFrameCount(ceil(Double(buffer.frameLength) * 16000 / format.sampleRate)) + 32
            guard let converted = AVAudioPCMBuffer(pcmFormat: output, frameCapacity: capacity) else { return }
            var supplied = false
            var conversionError: NSError?
            let status = converter.convert(to: converted, error: &conversionError) { _, state in
                if supplied { state.pointee = .noDataNow; return nil }
                supplied = true; state.pointee = .haveData; return buffer
            }
            if status == .error {
                Task { @MainActor [weak self] in
                    guard let self, self.generation == generation else { return }
                    self.fail(String(localized: "Could not record audio."))
                }
                return
            }
            guard converted.frameLength > 0, let samples = converted.int16ChannelData else { return }
            let data = Data(bytes: samples[0], count: Int(converted.frameLength) * 2)
            let (live, accepted) = held.withLock { h -> (Bool, Bool) in
                // Appended in place: a copy taken out and put back would copy the whole clip per buffer.
                if let n = h.clip?.count, n + data.count <= VoiceRoutes.maxClip { h.clip?.append(data) }
                guard h.live else { return (false, true) }
                guard h.backlog + data.count <= maxVoiceBacklog else { return (true, false) }
                h.backlog += data.count
                return (true, true)
            }
            if !live { return }
            if accepted { continuation.yield(data) } else {
                Task { @MainActor [weak self] in
                    guard let self, self.generation == generation else { return }
                    // Held as long as allowed while the model loads: stop recording and keep it.
                    if !self.ready { if self.recording { self.stop() } }
                    else { self.fail(String(localized: "Voice connection is too slow.")) }
                }
            }
        }
        try engine.start()
        // A long recording outlives the screen's own timeout.
        UIApplication.shared.isIdleTimerDisabled = true
    }

    /// Once the transcriber is ready: what was held goes first, then live audio, then stop.
    private func send(generation: Int) {
        guard let stream = captured, let held else { return }
        captured = nil
        sender = Task {
            do {
                var frames = VoicePCMFrames()
                for await data in stream {
                    guard generation == self.generation, let socket else { return }
                    for frame in frames.append(data) { try await socket.send(.data(frame)) }
                    held.withLock { $0.backlog -= data.count }
                }
                guard generation == self.generation, let socket else { return }
                if let tail = frames.finish() { try await socket.send(.data(tail)) }
                try await socket.send(.string("{\"type\":\"stop\"}"))
            } catch { if generation == self.generation { fail(HubStore.message(error)) } }
        }
    }

    private func releaseAudio() {
        if engine != nil { UIApplication.shared.isIdleTimerDisabled = false }
        engine?.stop()
        engine?.inputNode.removeTap(onBus: 0)
        engine = nil
        audio?.finish(); audio = nil
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }
    private func stop() {
        recording = false; transcribing = true
        releaseAudio()
        if clipOnly { upload(generation: generation) } else { timeout(70, generation: generation) }
    }
    private func timeout(_ seconds: UInt64, generation: Int, stopRecording: Bool = false) {
        deadline?.cancel()
        deadline = Task {
            do { try await Task.sleep(nanoseconds: seconds * 1_000_000_000) } catch { return }
            guard generation == self.generation else { return }
            // Finishing takes too long: give up when live, or send the clip when the live route never was ready.
            if stopRecording { stop() } else if ready { fail(String(localized: "Voice connection timed out.")) } else { fallBack() }
        }
    }
    private func fail(_ message: String) { cancel(); error = message }
    func cancel() {
        generation += 1
        deadline?.cancel(); deadline = nil
        receiver?.cancel(); receiver = nil
        sender?.cancel(); sender = nil
        uploading?.cancel(); uploading = nil
        releaseAudio()
        socket?.cancel(with: .goingAway, reason: nil); socket = nil
        deliver = nil
        api = nil
        clipOnly = false
        captured = nil; held = nil; ready = false
        recording = false; transcribing = false; starting = false
    }
}

private struct VoiceEvent: Decodable {
    var type: String
    var segment_id: Int?
    var text: String?
    var message: String?
    /// `ready`: how long this recording may be, as the Space is set (docs/speech.md); an older one does not say.
    var dictation_seconds: Double?
}
