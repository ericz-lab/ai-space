import Foundation

/// Settings › Account for a Space with built-in sign-in: change the password, see and sign out the
/// other sessions. The passwords live only in the form's fields and the one request that carries them.
final class AccountStore: HubStore {
    @Published private(set) var auth: AuthState?
    @Published private(set) var sessions: [AuthSession] = []
    @Published private(set) var message: String?
    @Published private(set) var busy = false
    @Published private(set) var revoking: Int?
    /// The change-password form is open, and its fields.
    @Published var changing = false
    @Published var current = ""
    @Published var next = ""

    private let fetch: (String) async throws -> Data
    private let send: (String, String, [String: Any]) async throws -> (status: Int, data: Data)

    init(api: SpaceAPI, fetch: ((String) async throws -> Data)? = nil,
         send: ((String, String, [String: Any]) async throws -> (status: Int, data: Data))? = nil) {
        self.fetch = fetch ?? { try await api.data($0) }
        self.send = send ?? { try await api.answer($0, $1, json: $2) }
        super.init(api: api)
    }

    override func load() async throws {
        let state = try Hub.decode(AuthState.self, from: try await fetch("/api/auth/session"))
        auth = state
        guard state.offersAccount else {
            sessions = []
            return
        }
        await loadSessions()
    }

    private func loadSessions() async {
        if let data = try? await fetch("/api/auth/sessions"), let rows = try? Hub.rows(AuthSession.self, "sessions", from: data) {
            sessions = rows
        }
    }

    var canSave: Bool { !busy && PasswordRules.ready(current: current, next: next) }

    /// Every other session is signed out; this one stays.
    func changePassword() async {
        guard canSave else { return }
        busy = true
        message = nil
        let body = ["current": current, "next": next]
        defer { busy = false }
        do {
            let (status, data) = try await send("POST", "/api/auth/password", body)
            try SpaceWrite.checked(status, data)
            current = ""
            next = ""
            changing = false
            message = String(localized: "Password changed.")
            await loadSessions()
        } catch {
            message = Self.message(error)
        }
    }

    func revoke(_ session: AuthSession) async {
        guard revoking == nil, session.current != true else { return }
        revoking = session.id
        message = nil
        do {
            let (status, data) = try await send("DELETE", "/api/auth/sessions/\(session.id)", [:])
            try SpaceWrite.checked(status, data)
        } catch {
            message = Self.message(error)
        }
        revoking = nil
        await loadSessions()
    }

    func closeForm() {
        changing = false
        current = ""
        next = ""
    }
}
