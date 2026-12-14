import Foundation

/// Reading a run's event stream to its end (docs/panel.md#chat): every event once, by its seq, and
/// a stream that drops opened again after the last seq seen, as `ChatReconnect` paces it. The
/// chat's own turns (ChatStore) and the runs the Orders page follows (RunFollower) both read it so.
enum RunEvents {
    enum End: Equatable {
        /// An event said the run is done.
        case finished
        /// The stream could not be had again, or the run could not be reopened at all.
        case lost
        /// The reader was cancelled (the page went away, the app went to the background).
        case cancelled
    }

    /// Reads `first`, then reopened streams, handing each event's data to `apply`, which says
    /// whether the run is done. `reopen` gets the last seq seen and answers nil when the run cannot
    /// be reopened; a sign-in it runs into is thrown, any other failure counts as one more try.
    @MainActor
    static func read(_ first: AsyncThrowingStream<SSEMessage, Error>,
                     reopen: (Int) async throws -> AsyncThrowingStream<SSEMessage, Error>?,
                     sleep: (Duration) async throws -> Void = { try await Task.sleep(for: $0) },
                     reconnecting: () -> Void = {},
                     apply: (String) -> Bool) async throws -> End {
        var stream = first
        var lastSeq = 0
        var failures = 0
        while true {
            do {
                for try await message in stream {
                    if let seq = message.id {
                        guard seq > lastSeq else { continue }
                        lastSeq = seq
                    }
                    failures = 0
                    if apply(message.data) { return .finished }
                }
            } catch {
                if Task.isCancelled { return .cancelled }
            }
            if Task.isCancelled { return .cancelled }
            // The stream ended without the run saying it was done: follow the run again.
            failures += 1
            guard failures <= ChatReconnect.maxFailures else { return .lost }
            reconnecting()
            do { try await sleep(ChatReconnect.delay(after: failures)) } catch { return .cancelled }
            do {
                guard let next = try await reopen(lastSeq) else { return .lost }
                stream = next
            } catch SpaceAPIError.authenticationRequired {
                throw SpaceAPIError.authenticationRequired
            } catch {
                // A reopen that fails is one of the tries, not the end: the run goes on on the Space.
                if Task.isCancelled { return .cancelled }
                stream = AsyncThrowingStream { $0.finish() }
            }
        }
    }

    /// As `read`, with the first stream opened through `open(0)` on the same terms as a reopen: a
    /// first open that fails is one of the tries, not the end of following.
    @MainActor
    static func read(opening open: (Int) async throws -> AsyncThrowingStream<SSEMessage, Error>?,
                     sleep: (Duration) async throws -> Void = { try await Task.sleep(for: $0) },
                     reconnecting: () -> Void = {},
                     apply: (String) -> Bool) async throws -> End {
        let first: AsyncThrowingStream<SSEMessage, Error>
        do {
            guard let opened = try await open(0) else { return .lost }
            first = opened
        } catch SpaceAPIError.authenticationRequired {
            throw SpaceAPIError.authenticationRequired
        } catch {
            if Task.isCancelled { return .cancelled }
            // An ended stream: `read` counts it as a failure and opens it again after its pause.
            first = AsyncThrowingStream { $0.finish() }
        }
        return try await read(first, reopen: open, sleep: sleep, reconnecting: reconnecting, apply: apply)
    }
}

/// One run followed from outside its chat (src/web/run-follow.ts `useLiveRun`): the Orders page
/// follows a topic's running lead turn, a delegate's run and a board card's this way. It asks the
/// run whether it still runs (`GET <base>/runs/<id>`), then reads its events as steps, approvals
/// and questions. Following is the caller's task: cancelled with it (the page covered, the app in
/// the background), it stops reading and leaves the run running on the Space.
@MainActor
final class RunFollower: ObservableObject {
    @Published private(set) var steps: [ChatStep] = []
    @Published private(set) var asks: [String: ChatAsk] = [:]
    /// The run is running and being read.
    @Published private(set) var live = false
    /// The run's own message, to cut a transcript at.
    @Published private(set) var message: String?
    /// When the run started, unix ms.
    @Published private(set) var startedAt: Double?
    @Published private(set) var error: String?
    /// The run being followed, if any.
    @Published private(set) var runID: String?
    private(set) var base: String?
    /// The follow that may write: a newer `follow` or `clear` ends an older one's say.
    private var token = 0

    private let get: (String) async throws -> Data
    private let events: (String) async throws -> AsyncThrowingStream<SSEMessage, Error>
    private let send: (String, [String: Any]) async throws -> Void
    private let sleep: (Duration) async throws -> Void

    init(api: SpaceAPI,
         get: ((String) async throws -> Data)? = nil,
         events: ((String) async throws -> AsyncThrowingStream<SSEMessage, Error>)? = nil,
         send: ((String, [String: Any]) async throws -> Void)? = nil,
         sleep: ((Duration) async throws -> Void)? = nil) {
        self.get = get ?? { try await api.data($0) }
        self.events = events ?? { try await api.events("GET", $0).stream }
        self.send = send ?? { _ = try await api.send("POST", $0, json: $1) }
        self.sleep = sleep ?? { try await Task.sleep(for: $0) }
    }

    private struct RunBody: Decodable {
        struct Run: Decodable {
            var status: String?
            var message: String?
            var startedAt: Double?
        }
        var run: Run?
    }

    /// Follows `runID` under `base` while it runs. Returns when it ended (then `onEnd`), when it
    /// was not running, or when the caller's task is cancelled.
    func follow(base: String, runID: String, onEnd: () -> Void = {}) async {
        token += 1
        let mine = token
        self.base = base
        self.runID = runID
        steps = []
        asks = [:]
        live = false
        message = nil
        startedAt = nil
        error = nil
        let runPath = "\(base)/runs/\(SpacePath.escape(runID))"
        do {
            let body = try JSONDecoder().decode(RunBody.self, from: try await get(runPath))
            guard mine == token, !Task.isCancelled, body.run?.status == "running" else { return }
            message = body.run?.message
            startedAt = body.run?.startedAt
            live = true
            var reply = ChatReply()
            var asks: [String: ChatAsk] = [:]
            let end = try await RunEvents.read(opening: { after in
                try await self.events("\(runPath)/events?after=\(after)")
            }, sleep: sleep) { line in
                reply.apply(line)
                ChatRows.track(line, in: &asks)
                guard mine == self.token else { return true }
                self.steps = reply.steps
                self.asks = asks
                return reply.finished
            }
            guard mine == token else { return }
            reply.endSteps()
            steps = reply.steps
            live = false
            switch end {
            case .finished: onEnd()
            case .lost: error = String(localized: "The connection was lost; the reply may still be running on the Space.")
            case .cancelled: break
            }
        } catch {
            guard mine == token else { return }
            live = false
            if !Task.isCancelled && (error as? URLError)?.code != .cancelled { self.error = HubStore.message(error) }
        }
    }

    /// Forgets the run, as when the page shows another one.
    func clear() {
        token += 1
        runID = nil
        base = nil
        steps = []
        asks = [:]
        live = false
        message = nil
        startedAt = nil
        error = nil
    }

    /// The person's answer to one of the run's approvals or questions; nil when it reached the Space.
    func answer(_ requestID: String, allow: Bool, answers: [String: [String]]?) async -> String? {
        guard let base, let runID else { return String(localized: "The answer did not reach the agent: no turn is running") }
        do {
            try await send("\(base)/runs/\(SpacePath.escape(runID))/approvals/\(SpacePath.escape(requestID))", ChatRows.approvalBody(allow: allow, answers: answers))
            return nil
        } catch {
            return String(localized: "The answer did not reach the agent: \(HubStore.message(error))")
        }
    }
}
