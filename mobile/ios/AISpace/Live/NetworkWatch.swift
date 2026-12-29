import Foundation
import Network

/// The phone's network, watched once for the whole app (AppModel): whether there is one, and when it
/// came back or changed, which is when everything that failed or may hang is tried again.
@MainActor
final class NetworkWatch: ObservableObject {
    @Published private(set) var isOffline = false
    var onChange: (NetworkChange) -> Void = { _ in }

    private var rule = NetworkRule()
    private var monitor: NWPathMonitor?

    func start() {
        guard monitor == nil else { return }
        #if DEBUG
        if let file = ProcessInfo.processInfo.environment["AISPACE_NETWORK_FILE"] { return follow(file) }
        #endif
        let monitor = NWPathMonitor()
        monitor.pathUpdateHandler = { [weak self] path in
            let now = NetworkPath(isOnline: path.status != .unsatisfied,
                                  way: (path.availableInterfaces.map(\.name) + path.gateways.map { "\($0)" }).joined(separator: " "))
            Task { @MainActor in self?.read(now) }
        }
        monitor.start(queue: DispatchQueue(label: "dev.ai-space.network"))
        self.monitor = monitor
    }

    func read(_ path: NetworkPath) {
        if isOffline == path.isOnline { isOffline = !path.isOnline }
        guard let change = rule.read(path) else { return }
        #if DEBUG
        NSLog("ai-space: network %@ (%@)", String(describing: change), path.way)
        #endif
        onChange(change)
    }

    #if DEBUG
    /// The Simulator has the Mac's network, which a test cannot take away: a file says what it is instead,
    /// `offline` or the name of a network.
    private func follow(_ file: String) {
        Task { [weak self] in
            while let self {
                let way = ((try? String(contentsOfFile: file, encoding: .utf8)) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                self.read(NetworkPath(isOnline: way != "offline", way: way))
                try? await Task.sleep(for: .milliseconds(300))
            }
        }
    }
    #endif
}
