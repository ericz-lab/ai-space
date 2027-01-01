import Foundation
#if canImport(UIKit)
import UIKit
#endif

/// One phone's pairing with a Space, from the scanned link to the credential (docs/remote.md#pairing). It makes
/// its own claim, so an answer the network lost is asked for again without a new code.
@MainActor
final class PairingSession: ObservableObject {
    /// One request; the last is the seconds it may stay without a byte.
    typealias Ask = @MainActor (_ path: String, _ body: [String: String], _ end: TimeInterval) async throws -> Reply
    struct Reply {
        var status: Int
        var body: Data
        /// The device's credential, in the answer that lets the phone in.
        var credential: HTTPCookie?
    }

    /// Between two questions whether Allow was clicked.
    static let pause: TimeInterval = 1.5
    /// So many questions in a row without an answer, and it says that nobody answers.
    static let patience = 10

    @Published private(set) var state: PairingState = .connecting
    /// The last try brought no answer, and it is tried again.
    @Published private(set) var isRetrying = false

    let space: URL
    /// Takes the credential; false when it could not be kept.
    var onCredential: (HTTPCookie) async -> Bool = { _ in false }

    private let code: String
    private let claim: String
    private let ask: Ask
    private let sleep: (TimeInterval) async throws -> Void
    private var work: Task<Void, Never>?
    private var number: String?
    /// Let in, and the credential is being kept: asked anew, the Space would say that the code is used up.
    private var keeping = false

    init(link: PairingLink, claim: String, ask: Ask? = nil, sleep: @escaping (TimeInterval) async throws -> Void = { try await Task.sleep(for: .seconds($0)) }) {
        space = link.space
        code = link.code
        self.claim = claim
        self.ask = ask ?? PairingRequests(space: link.space).send
        self.sleep = sleep
    }

    /// Begins, or goes on after nobody answered: with the claim it has, and the number once there is one.
    func start() {
        work?.cancel()
        isRetrying = false
        state = number.map { .allow(number: $0) } ?? .connecting
        work = Task { [weak self] in await self?.run() }
    }

    func stop() { work?.cancel() }

    /// The app is back in front, or the network is: what hung on the old connection does not come any more.
    func wake() { if !keeping, !state.isOver || state == .unreachable { start() } }

    private func run() async {
        if number == nil {
            guard let said = await handIn() else { return }
            number = said
        }
        guard let number, !Task.isCancelled else { return }
        state = .allow(number: number)
        await waitForAllow()
    }

    private func end(_ last: PairingState) {
        guard !Task.isCancelled else { return }
        isRetrying = false
        state = last
    }

    private func handIn() async -> String? {
        for (i, limit) in WeakNetwork.ends.enumerated() {
            if i > 0 {
                isRetrying = true
                try? await sleep(WeakNetwork.waits[i - 1])
            }
            if Task.isCancelled { return nil }
            do {
                let r = try await ask("/pair/claim", ["code": code, "claim": claim], limit)
                switch PairingAnswer.claim(status: r.status, body: r.body) {
                case .number(let number):
                    isRetrying = false
                    return number
                case .away: continue
                case .over: end(.expired); return nil
                default: end(.notASpace); return nil
                }
            } catch where WeakNetwork.isUntrusted(error) {
                end(.untrusted)
                return nil
            } catch {}
        }
        end(.unreachable)
        return nil
    }

    private func waitForAllow() async {
        var lost = 0
        while !Task.isCancelled {
            try? await sleep(lost == 0 ? Self.pause : 0.5)
            if Task.isCancelled { return }
            var answer = PairingAnswer.away
            var credential: HTTPCookie?
            do {
                let r = try await ask("/pair/wait", ["claim": claim], WeakNetwork.ends[min(lost, WeakNetwork.ends.count - 1)])
                answer = .wait(status: r.status, body: r.body)
                credential = r.credential
            } catch where WeakNetwork.isUntrusted(error) {
                return end(.untrusted)
            } catch {}
            if Task.isCancelled { return }
            switch answer {
            case .waiting:
                lost = 0
                isRetrying = false
            case .approved:
                guard let credential else { return end(.notKept) }
                keeping = true
                let kept = await onCredential(credential)
                keeping = false
                return end(kept ? .done : .notKept)
            case .refused: return end(.refused)
            case .over: return end(.expired)
            case .away, .number, .other:
                lost += 1
                isRetrying = true
                if lost >= Self.patience { return end(.unreachable) }
            }
        }
    }
}

/// The two requests of a pairing, each over a connection of its own: a session keeps its connections and would
/// send the next try down one that is dead.
struct PairingRequests {
    let space: URL

    @MainActor
    func send(_ path: String, _ body: [String: String], end: TimeInterval) async throws -> PairingSession.Reply {
        let config = URLSessionConfiguration.ephemeral
        config.httpCookieStorage = nil
        config.urlCache = nil
        config.timeoutIntervalForRequest = end
        config.timeoutIntervalForResource = end * 2
        let session = URLSession(configuration: config, delegate: NoRedirects(), delegateQueue: nil)
        defer { session.invalidateAndCancel() }
        guard let url = URL(string: path, relativeTo: space)?.absoluteURL else { throw URLError(.badURL) }
        var r = URLRequest(url: url)
        r.httpMethod = "POST"
        r.httpShouldHandleCookies = false
        r.setValue("application/json", forHTTPHeaderField: "Content-Type")
        r.setValue(ClientAgent.name, forHTTPHeaderField: "User-Agent")
        r.setValue(ConnectionRules.originHeader(space), forHTTPHeaderField: "Origin")
        r.httpBody = try JSONSerialization.data(withJSONObject: body)
        let (data, response) = try await session.data(for: r)
        guard let http = response as? HTTPURLResponse else { throw URLError(.badServerResponse) }
        return PairingSession.Reply(status: http.statusCode, body: data, credential: DeviceCredential.find(in: http, of: space))
    }
}

/// What the app calls itself; the computer names the phone by it until the person gives it another name.
enum ClientAgent {
    static var name: String {
        #if canImport(UIKit)
        let device = UIDevice.current.userInterfaceIdiom == .pad ? "iPad" : "iPhone"
        #else
        let device = "Macintosh"
        #endif
        let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "0"
        return "AISpaceMobile/\(version) (\(device))"
    }
}
