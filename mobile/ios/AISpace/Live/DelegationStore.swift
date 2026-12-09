import Foundation

/// One delegation opened from a chat (docs/orders.md#delegation): the delegation as
/// `GET /api/delegations/:id` answers it, the delegate's conversation (its transcript, and its
/// run followed live while it works), and Stop (`POST /api/delegations/:id/stop`). Drawn with the
/// Orders page's delegation conversation (Views/DelegationConversation.swift).
@MainActor
final class DelegationStore: ObservableObject {
    @Published private(set) var delegation: DelegationView?
    @Published private(set) var messages: [ChatStored]?
    /// The delegate's conversation could not be read here.
    @Published private(set) var unread = false
    @Published private(set) var error: String?
    @Published private(set) var stopping = false
    let id: Int
    let run: RunFollower

    private let fetch: (String) async throws -> Data
    private let send: (String, [String: Any]) async throws -> Void
    private let sleep: (Double) async -> Void

    init(api: SpaceAPI, id: Int, run: RunFollower? = nil,
         fetch: ((String) async throws -> Data)? = nil,
         send: ((String, [String: Any]) async throws -> Void)? = nil,
         sleep: ((Double) async -> Void)? = nil) {
        self.id = id
        self.run = run ?? RunFollower(api: api)
        self.fetch = fetch ?? { try await api.data($0) }
        self.send = send ?? { _ = try await api.send("POST", $0, json: $1) }
        self.sleep = sleep ?? { try? await Task.sleep(nanoseconds: UInt64($0 * 1_000_000_000)) }
    }

    private struct Body: Decodable {
        var delegation: DelegationView
        var notes: [DelegationNote]?
    }

    /// The delegation now; its notes from the delegation itself, else beside it.
    func load() async {
        do {
            let body = try JSONDecoder().decode(Body.self, from: try await fetch("/api/delegations/\(id)"))
            var d = body.delegation
            if d.notes.isEmpty { d.notes = body.notes ?? [] }
            let changed = delegation?.to.session != d.to.session || delegation?.state != d.state
            delegation = d
            error = nil
            if changed || messages == nil { await loadTranscript() }
        } catch {
            guard !Task.isCancelled else { return }
            self.error = String(format: String(localized: "The delegation could not be read: %@"), HubStore.message(error))
        }
    }

    private func loadTranscript() async {
        guard let d = delegation else { return }
        guard let session = d.to.session else { messages = []; return }
        do {
            messages = try Hub.rows(ChatStored.self, "messages", from: try await fetch("\(OrdersRules.agentPath(d.to.agent, machine: d.to.machine))/sessions/\(SpacePath.escape(session))"))
            unread = false
        } catch {
            if messages == nil { messages = [] }
            unread = true
        }
    }

    /// Keeps the delegation current while the page is open: its run followed while it works, the
    /// delegation read again when that run ends, and every few seconds otherwise.
    func watch() async {
        while !Task.isCancelled {
            await load()
            if let d = delegation, !d.ended, let runID = d.to.runId {
                await run.follow(base: OrdersRules.agentPath(d.to.agent, machine: d.to.machine), runID: runID)
                if Task.isCancelled { break }
                await load()
            }
            if delegation?.ended == true { run.clear(); break }
            await sleep(3)
        }
    }

    func stop() async {
        guard !stopping else { return }
        stopping = true
        do {
            try await send("/api/delegations/\(id)/stop", [:])
            error = nil
        } catch {
            self.error = String(localized: "The stop did not reach the Space: \(HubStore.message(error))")
        }
        await load()
        stopping = delegation?.ended == false && error == nil
    }
}
