import Foundation

/// The session's socket: `URLSessionWebSocketTask` in the app, a scripted one in the tests.
@MainActor
protocol TerminalSocket: AnyObject {
    func resume()
    /// Sends and calls `sent` once the message went out, or could not.
    func send(_ message: URLSessionWebSocketTask.Message, sent: @escaping @MainActor () -> Void)
    func receive() async throws -> URLSessionWebSocketTask.Message
    func close()
    /// The close the far end sent, with its reason; nil when the connection just broke.
    var farewell: (normal: Bool, reason: String)? { get }
}

@MainActor
final class URLSessionTerminalSocket: TerminalSocket {
    private let task: URLSessionWebSocketTask

    init(_ task: URLSessionWebSocketTask) { self.task = task }

    func resume() { task.resume() }
    func send(_ message: URLSessionWebSocketTask.Message, sent: @escaping @MainActor () -> Void) {
        task.send(message) { _ in Task { @MainActor in sent() } }
    }
    func receive() async throws -> URLSessionWebSocketTask.Message { try await task.receive() }
    func close() { task.cancel(with: .normalClosure, reason: nil) }
    var farewell: (normal: Bool, reason: String)? {
        guard task.closeCode != .invalid else { return nil }
        return (task.closeCode == .normalClosure, task.closeReason.flatMap { String(data: $0, encoding: .utf8) } ?? "")
    }
}

/// What a session needs of the outside; the tests script it.
@MainActor
struct TerminalTransport {
    var request: (_ method: String, _ path: String, _ body: [String: Any], _ headers: [String: String]) async throws -> (status: Int, data: Data)
    var socket: (URL) async -> TerminalSocket
    /// Goes on while the phone sleeps.
    var now: () -> TimeInterval = { Date().timeIntervalSinceReferenceDate }
    var sleep: (TimeInterval) async -> Void = { try? await Task.sleep(for: .seconds($0)) }

    static func api(_ api: SpaceAPI) -> TerminalTransport {
        TerminalTransport(
            request: { try await api.answer($0, $1, json: $2, headers: $3, timeout: TerminalSession.answerTime) },
            socket: { URLSessionTerminalSocket(await api.socket($0)) })
    }
}

/// One shell on one machine, over the Space's terminal routes (docs/terminal.md): a request for a
/// one-time ticket, then a socket. Binary frames are bytes each way; text frames are the Space's
/// control messages and this side's.
///
/// A phone loses its connection all the time, and iOS closes the sockets of an app in the background. A
/// Space that keeps the shell for its client meanwhile gives a key for it (`TerminalKept`): the session
/// notices a dead connection, says so (`lost`) and takes the same shell up again with what it missed. With
/// an older Space, which gives none, a lost connection is the session's end, as it always was.
@MainActor
final class TerminalSession: ObservableObject {
    enum State: Equatable { case connecting, open, lost, closed }

    /// How long a request, or a socket that was opened, may stay without an answer.
    static let answerTime: TimeInterval = 10
    static let ackBytes = 64 * 1024
    static let ackTime: TimeInterval = 0.2

    let machine: TerminalMachine
    @Published private(set) var state = State.connecting
    /// While `lost`: what the person has to do before the shell can be had again.
    @Published private(set) var needs: String?
    /// The last paste was more than a terminal can take, and nothing of it was sent.
    @Published var pasteTooLong = false
    /// Bytes from the shell, and the lines this side writes about the session.
    var onOutput: (ArraySlice<UInt8>) -> Void = { _ in }
    /// The machine asked for its passphrase, or refused the one given. With a shell to come back to
    /// (`kept`) the session waits for `wake()`; otherwise it is over.
    var onPassphrase: (String) -> Void = { _ in }
    /// By machine and in memory only (TerminalStore): asked for at every request.
    var passphrase: () -> String? = { nil }
    /// What to remember the session by, for when iOS ends the app; nil when there is nothing to come back to.
    var onKept: (TerminalKept?) -> Void = { _ in }
    var onClosed: () -> Void = {}

    private let space: URL
    private let transport: TerminalTransport
    private(set) var kept: TerminalKept? { didSet { if kept != oldValue { onKept(kept) } } }
    private var socket: TerminalSocket?
    private var size: (cols: Int, rows: Int)?
    private var started = false
    /// The shell's output is on this session's screen, up to `offset`; after a new launch nothing is.
    private var drawn = false
    private var offset = 0
    private var acked = 0
    private var waits = Backoff.live
    private var silence = Silence(ask: 5, dead: TerminalSession.answerTime, now: 0)
    /// Raised by everything that makes an earlier request, socket or timer moot.
    private var turn = 0
    private var work: Task<Void, Never>?
    private var watch: Task<Void, Never>?
    private var ackLater: Task<Void, Never>?
    /// When the request on its way was sent; nil while the next one is waited for.
    private var askedAt: TimeInterval?

    init(space: URL, machine: TerminalMachine, transport: TerminalTransport, kept: TerminalKept? = nil) {
        self.space = space
        self.machine = machine
        self.transport = transport
        self.kept = kept
    }

    /// Opens the shell at this window size, or takes up the one it was made with. Once: a session that
    /// ended stays ended.
    func start(cols: Int, rows: Int) {
        guard !started else { return }
        started = true
        size = (cols, rows)
        if kept != nil { comeBack() } else { begin { await $0.open($1) } }
    }

    /// Keys pressed while the connection is lost go nowhere: a command that runs minutes after it was typed is worse.
    func send(_ bytes: ArraySlice<UInt8>) {
        guard let frames = TerminalInput.frames(bytes) else {
            pasteTooLong = true
            return
        }
        guard state == .open, let socket else { return }
        let turn = self.turn, long = frames.count > 1
        for frame in frames {
            socket.send(.data(Data(frame))) { [weak self] in
                // The question whether anybody is there stands behind a long paste: that it still goes out is an answer.
                if long, let self, turn == self.turn { self.silence.hear(at: self.transport.now()) }
            }
        }
    }

    func resize(cols: Int, rows: Int) {
        guard size?.cols != cols || size?.rows != rows else { return }
        size = (cols, rows)
        if state == .open { say(TerminalRoute.resize(cols: cols, rows: rows)) }
    }

    /// The app is looked at again, or the network changed: do not wait for a timer to find out.
    func wake() {
        switch state {
        case .lost:
            // A try that just began is left alone; an older one may hang on a network that is gone.
            if let askedAt, transport.now() - askedAt < 1 { return }
            waits.reset()
            comeBack()
        case .open where kept != nil:
            silence.suspect(at: transport.now())
            say(TerminalRoute.ping)
        default: break
        }
    }

    /// Ends the session; the shell goes with it.
    func close() {
        guard state != .closed else { return }
        if let kept {
            if state == .open, let socket {
                // The word goes out before the socket closes, or the Space would keep the shell for us.
                self.socket = nil
                socket.send(.string(TerminalRoute.end)) { socket.close() }
                let sleep = transport.sleep
                Task {
                    await sleep(1)
                    socket.close()
                }
            } else {
                end(kept)
            }
        }
        finish()
    }

    // MARK: Opening and coming back

    private func begin(_ body: @escaping (TerminalSession, Int) async -> Void) {
        quiet()
        let turn = self.turn
        work = Task { [weak self] in
            if let self { await body(self, turn) }
        }
    }

    private func body(_ more: [String: Any]) -> [String: Any] {
        let size = self.size ?? (80, 24)
        return ["cols": size.cols, "rows": size.rows].merging(more) { $1 }
    }

    private var headers: [String: String] { passphrase().map { [TerminalRoute.passphraseHeader: $0] } ?? [:] }

    private func open(_ turn: Int) async {
        do {
            let answer = try await transport.request("POST", TerminalRoute.sessions(machine), body(["keep": true]), headers)
            // Closed meanwhile: a ticket nobody uses expires by itself.
            guard turn == self.turn else { return }
            switch TerminalTicket.read(status: answer.status, data: answer.data) {
            case .ticket(let ticket, let kept):
                self.kept = kept
                await connect(ticket, again: false, turn)
            case .passphrase(let message):
                fail(message)
                onPassphrase(message)
            case .signIn: fail(HubStore.message(SpaceAPIError.authenticationRequired))
            case .refused(let message): fail(message)
            }
        } catch {
            if turn == self.turn { fail(HubStore.message(error)) }
        }
    }

    private func comeBack() {
        begin { await $0.back($1) }
    }

    /// A ticket for the shell that waits, then a socket; again and again until the Space says the shell is gone.
    private func back(_ turn: Int) async {
        guard let kept else { return }
        askedAt = transport.now()
        needs = nil
        var asked = body(["key": kept.key])
        if drawn { asked["offset"] = offset }
        let answer: TerminalResume
        do {
            let r = try await transport.request("POST", TerminalRoute.resume(machine, kept.id), asked, headers)
            answer = TerminalResume.read(status: r.status, data: r.data)
        } catch SpaceAPIError.authenticationRequired {
            answer = .signIn
        } catch {
            answer = .later
        }
        guard turn == self.turn else { return }
        switch answer {
        case .ticket(let ticket): await connect(ticket, again: true, turn)
        case .later: later()
        case .signIn:
            later()
            needs = HubStore.message(SpaceAPIError.authenticationRequired)
        case .passphrase(let message):
            askedAt = nil
            state = .lost
            needs = message
            onPassphrase(message)
        case .gone:
            self.kept = nil
            write(TerminalNotice.dim(String(localized: "the connection was lost, and the session has ended meanwhile")))
            finish()
        }
    }

    /// `again`: the shell is known to run, so a socket that does not get there is tried again.
    private func connect(_ ticket: String, again: Bool, _ turn: Int) async {
        guard let url = TerminalRoute.socket(machine, ticket: ticket, space: space) else { return finish() }
        let socket = await transport.socket(url)
        guard turn == self.turn else { return socket.close() }
        self.socket = socket
        silence = Silence(ask: 5, dead: Self.answerTime, now: transport.now())
        socket.resume()
        look(again: again, turn)
        // The first frame is the Space's `ready`; until it comes the socket may still be refused.
        var opened = false
        while true {
            let message: URLSessionWebSocketTask.Message
            do {
                message = try await socket.receive()
            } catch {
                if turn == self.turn { broke(socket, opened: opened, again: again, error: error) }
                return
            }
            guard turn == self.turn else { return }
            silence.hear(at: transport.now())
            if !opened {
                opened = true
                askedAt = nil
                drawn = true
                waits.reset()
                state = .open
                // The window may have changed while the ticket was on its way.
                if let size { say(TerminalRoute.resize(cols: size.cols, rows: size.rows)) }
            }
            switch message {
            case .data(let data): output(data)
            case .string(let text): control(text)
            @unknown default: break
            }
        }
    }

    private func output(_ data: Data) {
        onOutput(ArraySlice(data))
        guard kept != nil else { return }
        offset += data.count
        if offset - acked >= Self.ackBytes { return ack() }
        guard ackLater == nil else { return }
        let turn = self.turn, sleep = transport.sleep
        ackLater = Task { [weak self] in
            await sleep(Self.ackTime)
            if let self, turn == self.turn { self.ack() }
        }
    }

    /// What has been drawn: a Space too far ahead of it waits, and what is not told would be sent again.
    private func ack() {
        ackLater?.cancel()
        ackLater = nil
        guard offset > acked else { return }
        acked = offset
        say(TerminalRoute.ack(offset))
    }

    private func control(_ text: String) {
        switch TerminalControl.read(text) {
        case .sync(let offset, let screen):
            self.offset = offset
            acked = offset
            if let screen { write(screen) }
        case .exit(let code, let detail):
            let how = code.map { String(localized: "shell exited with code \($0)") } ?? String(localized: "shell ended by a signal")
            over(TerminalNotice.dim(how) + (detail.map(TerminalNotice.red) ?? ""))
        case .error(let message): write(TerminalNotice.red(message))
        case .closed(let reason): over(TerminalNotice.dim(Self.why(reason)))
        case .ready, nil: break
        }
    }

    private static func why(_ reason: String) -> String {
        switch reason {
        case "idle": return String(localized: "closed: no input for the idle limit")
        case "killed": return String(localized: "closed from another panel")
        case "shutdown": return String(localized: "closed: ai-space stopped")
        case "dropped": return String(localized: "closed: the connection was lost and nobody came back in time")
        case "replaced": return String(localized: "this session is open somewhere else now")
        default: return String(localized: "closed")
        }
    }

    // MARK: The connection

    /// One look a second at whether anybody is there, once the socket is made: at a socket that does not
    /// open, and at the open one of a shell that can be had again. For any other a wrong guess would end the shell.
    private func look(again: Bool, _ turn: Int) {
        let sleep = transport.sleep
        watch = Task { [weak self] in
            while true {
                await sleep(1)
                guard let self, turn == self.turn, self.state != .open || self.kept != nil else { return }
                switch self.silence.look(at: self.transport.now()) {
                case .fine: break
                case .ask: if self.state == .open { self.say(TerminalRoute.ping) }
                case .dead:
                    if self.state == .open || again { return self.lose() }
                    self.giveUp(String(localized: "The Space does not answer."))
                    return
                }
            }
        }
    }

    /// The socket is gone without the Space having said that the session is over.
    private func broke(_ socket: TerminalSocket, opened: Bool, again: Bool, error: Error) {
        if kept != nil, opened || again { return lose() }
        guard let farewell = socket.farewell else {
            if opened { return over(TerminalNotice.dim(String(localized: "connection lost"))) }
            return giveUp(error.localizedDescription)
        }
        if !farewell.normal, !farewell.reason.isEmpty, !TerminalNotice.knownReasons.contains(farewell.reason) {
            return over(TerminalNotice.dim(farewell.reason))
        }
        over("")
    }

    /// The connection is dead: let the socket go and go back for the shell.
    private func lose() {
        quiet()
        later()
    }

    private func later() {
        let wait = waits.next(), sleep = transport.sleep
        begin { me, turn in
            await sleep(wait)
            if turn == me.turn { await me.back(turn) }
        }
        state = .lost
    }

    private func say(_ text: String) {
        socket?.send(.string(text)) {}
    }

    /// Should the shell run all the same, it is not to wait for anybody. One request; the Space's own limit is the rest.
    private func end(_ kept: TerminalKept) {
        let request = transport.request, path = TerminalRoute.session(machine, kept.id)
        Task { _ = try? await request("DELETE", path, [:], [:]) }
    }

    // MARK: Ends

    /// The shell never came.
    private func giveUp(_ message: String) {
        if let kept { end(kept) }
        fail(message)
    }

    private func fail(_ message: String) {
        over(TerminalNotice.red(message))
    }

    private func over(_ text: String) {
        if !text.isEmpty { write(text) }
        finish()
    }

    private func finish() {
        guard state != .closed else { return }
        quiet()
        kept = nil
        needs = nil
        state = .closed
        onClosed()
    }

    /// No request, socket or timer of an earlier turn says anything more.
    private func quiet() {
        turn += 1
        askedAt = nil
        work?.cancel()
        watch?.cancel()
        ackLater?.cancel()
        ackLater = nil
        socket?.close()
        socket = nil
    }

    private func write(_ text: String) {
        onOutput(ArraySlice(Array(text.utf8)))
    }
}
