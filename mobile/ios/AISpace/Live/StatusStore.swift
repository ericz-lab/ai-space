import Foundation

/// Settings › Status beyond what SettingsLoader reads (src/web/SettingsStatus.tsx): uptime, the mesh,
/// runtimes per machine, speech providers and the connections peers ride; and a supervised service's
/// start / stop / restart. Each group loads on its own: one a Space does not have stays nil.
final class StatusStore: HubStore {
    @Published private(set) var uptime: SpaceUptime?
    @Published private(set) var mesh: MeshStatus?
    @Published private(set) var runtimes: RuntimeStatus?
    @Published private(set) var speech: SpeechStatus?
    @Published private(set) var links: [SpaceLink] = []
    /// The service being started, stopped or restarted, and what went wrong with the last one.
    @Published private(set) var controlling: String?
    @Published private(set) var controlError: String?

    private let fetch: (String) async throws -> Data
    private let send: (String, String, [String: Any]) async throws -> (status: Int, data: Data)

    init(api: SpaceAPI, fetch: ((String) async throws -> Data)? = nil,
         send: ((String, String, [String: Any]) async throws -> (status: Int, data: Data))? = nil) {
        self.fetch = fetch ?? { try await api.data($0) }
        self.send = send ?? { try await api.answer($0, $1, json: $2) }
        super.init(api: api)
    }

    override func load() async throws {
        async let u = try? fetch("/api/space/uptime")
        async let m = try? fetch("/api/mesh")
        async let r = try? fetch("/api/model/status")
        async let s = try? fetch("/api/speech")
        async let c = try? fetch("/api/panel/connections")
        let (ud, md, rd, sd, cd) = await (u, m, r, s, c)
        uptime = ud.flatMap(SpaceUptime.decode)
        mesh = md.flatMap(MeshStatus.decode)
        runtimes = rd.flatMap { try? JSONDecoder().decode(RuntimeStatus.self, from: $0) }
        speech = sd.flatMap { try? JSONDecoder().decode(SpeechStatus.self, from: $0) }
        links = cd.flatMap { try? Hub.rows(SpaceLink.self, "connections", from: $0) } ?? []
    }

    /// Starts, stops or restarts a unit the Space supervises; `done` reads the services again.
    func control(_ service: SpaceService, _ action: ServiceAction, done: () async -> Void) async {
        guard controlling == nil else { return }
        controlling = service.app
        controlError = nil
        do {
            let (status, data) = try await send("POST", "/api/apps/\(SpacePath.escape(service.app))/service", ["action": action.rawValue])
            try SpaceWrite.checked(status, data)
        } catch {
            controlError = "\(service.app): \(Self.message(error))"
        }
        controlling = nil
        await done()
    }

    func problems(_ settings: SpaceSettings?, peersDown: Int) -> Int {
        guard let settings else { return 0 }
        return StatusProblems.count(services: settings.services, peersDown: peersDown, backups: settings.backups, runtimes: runtimes, speech: speech)
    }
}
