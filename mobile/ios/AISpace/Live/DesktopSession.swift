import Foundation

/// What arrives on the session's socket.
enum DesktopSocketMessage: Equatable {
    case text(String)
    case data(Data)
}

/// The session's socket: `URLSessionWebSocketTask` in the app, a scripted one in the tests.
@MainActor
protocol DesktopSocket: AnyObject {
    func resume()
    func send(_ text: String)
    /// Sends and calls `sent` once the message went out, or could not.
    func send(_ text: String, sent: @escaping @MainActor () -> Void)
    /// The socket is up (or still being opened) and not closed: a message sent now goes out once it is open.
    var canSend: Bool { get }
    func receive() async throws -> DesktopSocketMessage
    func close()
    /// The close reason the far end gave, when it gave one.
    var closeReason: String? { get }
}

/// The direct path of a session (docs/desktop.md#the-udp-path): two WebRTC data channels to the machine
/// itself, one for the frames, which may lose some, and a reliable one for input. `DesktopDirectLink`
/// in the app, a scripted one in the tests. Whatever fails leaves the session on its socket.
@MainActor
protocol DesktopDirectPath: AnyObject {
    /// The offer with its candidates, once.
    var onOffer: (String) -> Void { get set }
    /// A chunk of a frame.
    var onChunk: (Data) -> Void { get set }
    func start(_ offer: DesktopDirectOffer)
    func accept(answer: String)
    /// On the frames' channel (acknowledgements); false when it is not open.
    func acknowledge(_ text: String) -> Bool
    /// On the input channel; false when it is not open.
    func input(_ text: String) -> Bool
    func close()
}

/// How a frame came out of the decoder.
enum DesktopDecodeResult: Equatable {
    case drawn(width: Int, height: Int)
    /// Nothing to show and nothing wrong: the decoder holds no picture yet for this frame, or the
    /// frame belongs to a session the decoder was cleared of. Acknowledged, never a reason to reset.
    case skipped
    case failed
}

/// Decodes and draws the frames (Live/DesktopDecoder.swift: VideoToolbox and ImageIO). Each call
/// ends with `done` on the main actor, in the order the frames came; that is when the frame is acknowledged.
@MainActor
protocol DesktopFrameSink: AnyObject {
    /// An access unit; `newFormat` sets the decoder up afresh from the unit's parameter sets first.
    func video(_ unit: H264AccessUnit, newFormat: Bool, done: @escaping @MainActor (DesktopDecodeResult) -> Void)
    func picture(_ jpeg: Data, done: @escaping @MainActor (DesktopDecodeResult) -> Void)
    /// The decoder is dropped (an error, falling behind); the next keyframe sets it up again.
    func resetDecoder()
    /// The last picture goes too (a new session that keeps nothing).
    func clear()
}

/// One desktop session on its socket, the phone's `desktop-player.ts`: frames go to the sink and are
/// acknowledged once drawn (or dropped), which paces the host; a decoder that errs or falls behind
/// drops to the next keyframe and asks for one. Input goes out only while the host takes it and the
/// viewer has not chosen to watch only.
///
/// The host says something every second (`stats`) and answers `ping`, so silence means something: after
/// `staleAfter` seconds the picture is no longer called live, and after 8 the connection is given up as dropped.
@MainActor
final class DesktopSession: ObservableObject {
    @Published private(set) var info = DesktopInfo()
    var onInfo: (DesktopInfo) -> Void = { _ in }

    /// More decodes than this in flight means the decoder is behind.
    static let maxPending = 4

    let id: String
    private let socket: DesktopSocket
    private let sink: DesktopFrameSink
    private let clock: () -> TimeInterval
    private var reader: Task<Void, Never>?
    private var watch: Task<Void, Never>?
    private var silence: Silence
    static let staleAfter: TimeInterval = 4
    private var needKey = true
    /// Since when a keyframe is waited for, or last asked for; one not here a second later was lost on the way.
    private var keyWaitSince: TimeInterval?
    static let keyAgain: TimeInterval = 1
    private var reconfigure = false
    private var formats = H264FormatTracker()
    private var pending = 0
    private var lastAck: UInt32 = 0
    private var drawn = 0
    private var drawnSince: TimeInterval?
    private var notices = 0
    private(set) var viewOnly: Bool
    /// Generation of the decoder: a result from before a reset is stale.
    private var epoch = 0
    /// Keys sent down and not yet up: released before the session ends.
    private var heldKeys: [String] = []
    /// How long a closing session waits for its `bye` to go out before the socket is cancelled.
    static let byeWait: Double = 0.3
    /// The direct path, made when the host offers one.
    private let makeDirect: (() -> DesktopDirectPath)?
    private var direct: DesktopDirectPath?
    private var chunks = DesktopChunks()
    /// The newest frame seen on either path: an older one was still on its way on the path left.
    private var newest: UInt32 = 0
    /// The host takes key events that belong together in one message.
    private var groups = false
    /// Input goes on the direct path. The move waits until nothing is held and no key or press went on the
    /// socket lately, so a release cannot overtake its press.
    private var inputDirect = false
    private var buttonsDown = 0
    private var socketInputAt = -TimeInterval.infinity
    static let inputSettle: TimeInterval = 1.5

    init(id: String, socket: DesktopSocket, sink: DesktopFrameSink, viewOnly: Bool, direct makeDirect: (() -> DesktopDirectPath)? = nil, clock: @escaping () -> TimeInterval = { ProcessInfo.processInfo.systemUptime }) {
        self.id = id
        self.socket = socket
        self.sink = sink
        self.viewOnly = viewOnly
        self.makeDirect = makeDirect
        self.clock = clock
        silence = Silence(ask: 2, dead: 8, now: clock())
    }

    func start() {
        silence.hear(at: clock())
        socket.resume()
        reader = Task { [weak self] in await self?.run() }
        watch = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(1))
                guard let self, self.info.state != .closed else { return }
                self.look()
            }
        }
    }

    /// Whether anybody is still there, once a second.
    func look() {
        guard info.state != .closed else { return }
        let now = clock()
        switch silence.look(at: now) {
        case .fine: break
        case .ask: socket.send(DesktopViewerMessage.ping.json)
        case .dead: return drop()
        }
        update { $0.stale = $0.state == .open && now - silence.heard >= Self.staleAfter }
    }

    /// The network changed: the connection has a few seconds to show that it lives.
    func suspect() {
        guard info.state != .closed else { return }
        silence.suspect(at: clock())
        socket.send(DesktopViewerMessage.ping.json)
    }

    private func hear() {
        silence.hear(at: clock())
        if info.stale { update { $0.stale = false } }
    }

    private func drop() {
        dropDirect()
        reader?.cancel()
        update { i in
            i.state = .closed
            i.stale = false
            if i.note == nil { i.note = "dropped" }
        }
        socket.close()
    }

    private func run() async {
        var opened = false
        while !Task.isCancelled {
            let message: DesktopSocketMessage
            do {
                message = try await socket.receive()
            } catch {
                guard info.state != .closed else { return }
                dropDirect()
                let reason = socket.closeReason.flatMap { $0.isEmpty ? nil : $0 }
                update { i in
                    i.state = .closed
                    i.stale = false
                    if i.note == nil { i.note = reason ?? (opened ? "dropped" : error.localizedDescription) }
                }
                return
            }
            guard info.state != .closed else { return }
            hear()
            // An answer to `ping` can come before the host has a screen to show.
            if case .text(let t) = message, case .pong? = DesktopHostMessage.read(t) { continue }
            if !opened {
                opened = true
                update { $0.state = .open }
            }
            switch message {
            case .text(let t): control(t)
            case .data(let d): frame(d)
            }
        }
    }

    // MARK: Out

    func send(_ m: DesktopViewerMessage) {
        guard info.state == .open else { return }
        if m.isInput, !usable { return }
        let wasHolding = !heldKeys.isEmpty || buttonsDown != 0
        switch m {
        case .key(let code, _, let down): hold(code, down)
        case .keys(let ks): ks.forEach { hold($0.code, $0.down) }
        case .pointer(_, _, let b): buttonsDown = b
        default: break
        }
        if m.goesDirect {
            if direct == nil || !info.direct { inputDirect = false }
            else if !inputDirect, !wasHolding, clock() - socketInputAt > Self.inputSettle { inputDirect = true }
            if inputDirect {
                if direct?.input(m.json) == true { return }
                inputDirect = false
            }
            if case .pointer(_, _, 0) = m {} else { socketInputAt = clock() }
        }
        socket.send(m.json)
    }

    private func hold(_ code: String, _ down: Bool) {
        heldKeys.removeAll { $0 == code }
        if down { heldKeys.append(code) }
    }

    /// Messages that belong together; their key events go as one where the host takes that, so a release
    /// cannot come a second after its press on a path that lost a packet.
    func send(_ ms: [DesktopViewerMessage]) {
        guard groups else { return ms.forEach(send) }
        var run: [DesktopKeyStroke] = []
        func flush() {
            if !run.isEmpty { send(.keys(run)) }
            run = []
        }
        for m in ms {
            if case .key(let code, let key, let down) = m {
                run.append(DesktopKeyStroke(code: code, key: key, down: down))
                // The host takes at most 256 at once; a cut only where nothing is held.
                if run.count >= 128, Set(run.map(\.code)).allSatisfy({ c in run.last { $0.code == c }?.down == false }) { flush() }
            } else {
                flush()
                send(m)
            }
        }
        flush()
    }

    private func dropDirect() {
        direct?.close()
        direct = nil
        inputDirect = false
    }

    /// Whether input reaches the host now.
    var usable: Bool { info.input && !viewOnly && info.state == .open && !info.stale }

    func setViewOnly(_ on: Bool) { viewOnly = on }

    func setMode(_ mode: DesktopMode) { send(.mode(mode)) }

    /// Have the host type text; cut at its limit. False when input is off.
    func type(_ text: String) -> (sent: Bool, cut: Bool) {
        let c = DesktopText.clip(text)
        guard usable, !c.text.isEmpty else { return (false, false) }
        send(.text(c.text))
        return (true, c.cut)
    }

    /// Leave on purpose: the keys still held are let go, then `bye`, so the host locks a screen it
    /// unlocked at once. `bye` goes also before the host's first message when the socket is up, and
    /// the socket is cancelled once it went out (at most `byeWait` later), not before.
    func close() {
        let socket = self.socket
        dropDirect()
        let say = info.state == .open || (info.state == .connecting && socket.canSend)
        if info.state == .open { for code in heldKeys { socket.send(DesktopViewerMessage.key(code: code, key: "", down: false).json) } }
        heldKeys = []
        info.left = true
        reader?.cancel()
        if info.state != .closed { update { $0.state = .closed } }
        guard say else { return socket.close() }
        var done = false
        let finish: @MainActor () -> Void = {
            guard !done else { return }
            done = true
            socket.close()
        }
        socket.send(DesktopViewerMessage.bye.json, sent: finish)
        Task { @MainActor in
            try? await Task.sleep(nanoseconds: UInt64(Self.byeWait * 1_000_000_000))
            finish()
        }
    }

    // MARK: In

    private func update(_ change: (inout DesktopInfo) -> Void) {
        var i = info
        change(&i)
        guard i != info else { return }
        info = i
        onInfo(i)
    }

    private func control(_ text: String) {
        switch DesktopHostMessage.read(text) {
        case .ready(let r)?:
            update { i in
                i.mode = r.mode
                i.modes = r.modes
                i.width = r.width
                i.height = r.height
                i.encoder = r.encoder
                i.input = r.input
                if let q = r.quality { i.quality = q }
                if let p = r.path { i.path = p }
                if let u = r.unlocked { i.unlocked = u }
                if let sw = r.sourceWidth, let sh = r.sourceHeight { i.sourceWidth = sw; i.sourceHeight = sh }
                if let s = r.source { i.source = s }
            }
            groups = r.keys
            if let offer = r.direct, direct == nil, let makeDirect {
                let d = makeDirect()
                direct = d
                d.onOffer = { [weak self] sdp in self?.send(.rtc(sdp: sdp)) }
                d.onChunk = { [weak self] c in self?.chunk(c) }
                d.start(offer)
            }
        case .rtc(let sdp)?: direct?.accept(answer: sdp)
        case .via(let on, _)?:
            update { $0.direct = on }
            if !on { dropDirect() }
        case .mode(let mode, let reason)?:
            needKey = true
            update { i in
                i.mode = mode
                if let reason { notices += 1; i.notice = ("mode", reason, notices) }
            }
        case .source(let ref, let w, let h, let sw, let sh, let reason)?:
            // A new size: what is in flight of the old source is dropped, the keyframe that follows sets the decoder up.
            needKey = true
            reconfigure = true
            update { i in
                i.source = ref
                i.width = w
                i.height = h
                if let sw, let sh, sw > 0, sh > 0 { i.sourceWidth = sw; i.sourceHeight = sh }
                if let reason { notices += 1; i.notice = ("source", reason, notices) }
            }
        case .sources(let list)?:
            update { $0.sources = list }
        case .stats(let fps, let kbps, let delay, let held, let target)?:
            let now = clock()
            let rate = drawnSince.map { Double(drawn) / max(0.001, now - $0) }
            drawn = 0
            drawnSince = now
            update { i in
                i.fps = fps
                i.kbps = kbps
                i.delayMs = delay
                i.held = held
                if let target { i.targetKbps = target }
                if let rate { i.drawnFps = rate.rounded() }
            }
        case .closed(let reason)?: update { $0.note = reason; $0.answered = true }
        case .error(let e)?: update { $0.note = e; $0.answered = true }
        case .pong?, nil: break
        }
    }

    private func ack(_ num: UInt32, _ bytes: Int) {
        guard num > lastAck else { return }
        lastAck = num
        let m = DesktopViewerMessage.ack(num: num, bytes: bytes)
        // On the path the frames come on, so the delay the host measures is that path's.
        if info.direct, info.state == .open, direct?.acknowledge(m.json) == true { return }
        send(m)
    }

    private func chunk(_ c: Data) {
        guard info.state == .open else { return }
        hear()
        let r = chunks.push(c)
        // A video frame that never arrived whole broke the chain: wait for a keyframe and ask for one.
        if r.lost > 0, info.mode == .video, !needKey { reset() }
        if let f = r.frame { frame(f) }
    }

    private func frame(_ data: Data) {
        guard let f = DesktopFrame.decode(data), f.num > newest else { return }
        newest = f.num
        let bytes = f.payload.count
        if f.kind == DesktopFrame.picture {
            pending += 1
            sink.picture(f.payload) { [weak self] result in
                guard let self else { return }
                self.pending -= 1
                if case .drawn(let w, let h) = result { self.didDraw(w, h) }
                self.ack(f.num, bytes)
            }
            return
        }
        guard f.kind == DesktopFrame.video else { return ack(f.num, bytes) }
        if needKey, !f.key {
            let since = keyWaitSince ?? clock()
            keyWaitSince = since
            if clock() - since > Self.keyAgain { askKey() }
            return ack(f.num, bytes)
        }
        let unit = H264AccessUnit(annexB: f.payload)
        var newFormat = false
        if f.key {
            newFormat = formats.needsNewFormat(unit, force: reconfigure)
            reconfigure = false
            if let codec = unit.codec, codec != info.codec { update { $0.codec = codec } }
        }
        if pending > Self.maxPending {
            // Behind: drop what is queued, wait for a keyframe, ask for one.
            reset()
            return ack(f.num, bytes)
        }
        needKey = false
        keyWaitSince = nil
        pending += 1
        let at = epoch
        sink.video(unit, newFormat: newFormat) { [weak self] result in
            guard let self else { return }
            self.pending = max(0, self.pending - 1)
            switch result {
            case .drawn(let w, let h): self.didDraw(w, h)
            case .skipped: break
            case .failed: if at == self.epoch { self.reset() }
            }
            self.ack(f.num, bytes)
        }
    }

    private func reset() {
        epoch += 1
        needKey = true
        formats.reset()
        sink.resetDecoder()
        askKey()
    }

    private func askKey() {
        keyWaitSince = clock()
        send(.keyframe)
    }

    private func didDraw(_ w: Int, _ h: Int) {
        drawn += 1
        guard !info.drawn || info.frameWidth != w || info.frameHeight != h else { return }
        update { i in
            i.drawn = true
            i.frameWidth = w
            i.frameHeight = h
        }
    }
}
