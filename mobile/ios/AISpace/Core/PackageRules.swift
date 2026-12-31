import Foundation

/// Settings › Packages managed from the phone (src/web/Packages.tsx, docs/app-packages.md): an app's
/// process and run mode, installing, rolling back and removing a package, and a connection's alias,
/// trust and scopes. The panel routes take a panel session for all of it.

/// One install, upgrade, rollback or removal the Space records (`GET /api/panel/packages`).
struct PackageOperation: Decodable, Hashable, Identifiable {
    var id: String
    var app: String?
    var version: String?
    var state: String

    /// Still on its way.
    var running: Bool { state == "pending" || state == "installing" }

    static func stateText(_ state: String) -> String {
        switch state {
        case "pending": return String(localized: "Applying change…")
        case "installing": return String(localized: "Installing…")
        case "installed": return String(localized: "Installed")
        case "done": return String(localized: "Complete")
        case "failed": return String(localized: "Failed")
        case "retired": return String(localized: "Retained version")
        case "removed": return String(localized: "Uninstalled")
        default: return state
        }
    }
}

/// An upload the phone started and has not seen finish: checked until the Space says it ended, kept
/// across launches, since an upload that timed out may still be installing.
struct PendingPackage: Codable, Equatable {
    var id: String
    var upgrade: Bool

    /// The rows to look it up in: changes for an upgrade, operations for an install.
    var listPath: String { upgrade ? "/api/panel/packages/changes" : "/api/panel/packages" }
    var listKey: String { upgrade ? "changes" : "operations" }
}

enum PackageRules {
    /// The package runtime's state in the panel's words.
    static func runtimeText(_ state: String?) -> String {
        switch state {
        case "static": return String(localized: "Static page · no process")
        case "idle": return String(localized: "On demand · idle")
        case "starting": return String(localized: "Starting")
        case "running": return String(localized: "Running")
        case "failed": return String(localized: "Startup failed")
        case "stopped": return String(localized: "Stopped by you")
        case "paused": return String(localized: "Paused")
        case "archived": return String(localized: "Archived")
        default: return String(localized: "Unavailable")
        }
    }

    static let modes = ["on-demand", "background", "standalone"]

    static func modeText(_ mode: String) -> String {
        switch mode {
        case "on-demand": return String(localized: "On demand: starts when used, stops when idle")
        case "background": return String(localized: "Always on: kept running, restarted after a crash")
        case "standalone": return String(localized: "On its own: a system service, keeps running when ai-space restarts or stops")
        default: return mode
        }
    }

    /// Picking the mode the app declares sends `default`, so the app's own choice follows its updates.
    static func modeBody(_ picked: String, declared: String?) -> [String: Any] { ["mode": picked == declared ? "default" : picked] }

    enum Control: Equatable { case start, stop, restart }

    /// What a process app offers: Stop while it runs or starts, else Start; Restart; none for a paused
    /// or archived one, and none at all for an app without a process.
    static func controls(_ app: PackageApp) -> [Control] {
        guard app.runtime?.kind == "process" else { return [] }
        let blocked = app.state == "paused" || app.state == "archived"
        let first: Control = app.state == "running" || app.state == "starting" ? .stop : .start
        return ((first == .stop || !blocked) ? [first] : []) + (blocked ? [] : [.restart])
    }

    /// The versions an app can be rolled back to: its retained operations.
    static func rollbacks(_ app: String, in operations: [PackageOperation]) -> [PackageOperation] {
        operations.filter { $0.app == app && $0.state == "retired" }
    }

    /// The peer scopes in the server's order.
    static let scopes = ["panel", "agents", "events", "model", "tasks", "terminal", "desktop", "apps", "manage"]

    static func scopeText(_ scope: String) -> String {
        switch scope {
        case "panel": return String(localized: "Panel: list this machine's apps, agents and widgets")
        case "agents": return String(localized: "Agents: chat with this machine's agents and follow their runs")
        case "events": return String(localized: "Events: mirror events and call app capabilities")
        case "model": return String(localized: "Models: run the models offered to other Spaces, read the model ledger")
        case "tasks": return String(localized: "Tasks: list scheduled tasks and change a task's model")
        case "terminal": return String(localized: "Terminal: open a shell here (when the terminal is enabled)")
        case "desktop": return String(localized: "Desktop: see and use this machine's screen (when the desktop is enabled)")
        case "apps": return String(localized: "App APIs: read any app's /api/ through the peer proxy")
        case "manage": return String(localized: "Manage: uninstall apps, change app models and feedback settings, run fixes")
        default: return scope
        }
    }

    /// The scopes after ticking or unticking one, kept in the server's order; one this app does not know stays granted.
    static func scopes(_ now: [String], toggling scope: String, on: Bool) -> [String] {
        on ? scopes.filter { $0 == scope || now.contains($0) } + now.filter { !scopes.contains($0) } : now.filter { $0 != scope }
    }

    /// The apps a connection shares after ticking or unticking one.
    static func apps(_ now: [String], toggling app: String, on: Bool) -> [String] {
        now.filter { $0 != app } + (on ? [app] : [])
    }

    /// Whether the other Space shows here as a peer, in the panel's words.
    static func peerText(_ peer: SpaceLink.Peer?) -> String? {
        guard let peer, let state = peer.state else { return nil }
        let name = peer.name ?? ""
        switch state {
        case "peer": return String(localized: "Shown here as peer \(name)")
        case "no-panel": return String(localized: "Not a peer here: the other Space grants no panel scope")
        case "shadowed": return String(localized: "Not a peer here: a legacy peer or another connection already uses this machine or name")
        case "reserved": return String(localized: "Not a peer here: a local app has the name \(name); set a peer name")
        case "invalid-name": return String(localized: "Not a peer here: \(name) is not a valid peer name; set one")
        default: return nil
        }
    }

    /// How the connection runs now: on its fallback, or over the mesh.
    static func pathText(_ link: SpaceLink) -> String? {
        if link.via == "fallback", let host = link.fallback.flatMap({ URL(string: $0)?.host }) { return String(localized: "on the fallback, \(host)") }
        guard let mesh = link.mesh else { return nil }
        switch mesh.path {
        case .direct?: return String(localized: "over the mesh, direct")
        case .relay?: return String(localized: "over the mesh, relayed")
        default: return String(localized: "over the mesh")
        }
    }

    /// A new connection: to a hub (its address and the variable that holds the credential), or one a
    /// peer makes to this Space (which answers with a token shown once).
    static func connectionBody(remote: String, outgoing: Bool, endpoint: String, credential: String) -> [String: Any] {
        var body: [String: Any] = ["remoteSpaceId": remote.trimmingCharacters(in: .whitespaces), "direction": outgoing ? "outgoing" : "incoming", "apps": [String]()]
        if outgoing {
            body["url"] = endpoint.trimmingCharacters(in: .whitespaces)
            body["tokenEnv"] = credential.trimmingCharacters(in: .whitespaces)
        }
        return body
    }

    static func connectionReady(remote: String, outgoing: Bool, endpoint: String, credential: String) -> Bool {
        let t = { (s: String) in !s.trimmingCharacters(in: .whitespaces).isEmpty }
        guard t(remote) else { return false }
        guard outgoing else { return true }
        return t(credential) && URL(string: endpoint.trimmingCharacters(in: .whitespaces)).map { $0.scheme == "http" || $0.scheme == "https" } == true
    }

    /// The upload's headers: the idempotency key it can be checked by, and the two choices.
    static func uploadHeaders(id: String, unsigned: Bool, upgrade: Bool) -> [String: String] {
        var h = ["Content-Type": "application/octet-stream", "idempotency-key": id]
        if unsigned { h["x-space-allow-unsigned"] = "true" }
        if upgrade { h["x-space-upgrade"] = "true" }
        return h
    }
}
