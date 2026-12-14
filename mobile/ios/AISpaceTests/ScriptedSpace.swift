import Foundation
#if canImport(AISpace)
@testable import AISpace
#endif

/// A Space that answers from a script: reads by path, writes by path in turn (else `{"ok":true}`),
/// and remembers what it was sent, for the Settings stores' tests.
@MainActor
final class ScriptedSpace {
    let api = SpaceAPI(base: URL(string: "https://space.example")!, cookies: { [] })
    var reads: [String] = []
    var sent: [(method: String, path: String, body: [String: Any])] = []
    var gets: [String: String] = [:]
    var answers: [String: [(Int, String)]] = [:]

    func read(_ path: String) throws -> Data {
        reads.append(path)
        guard let body = gets[path] else { throw SpaceAPIError.http(404, "not found") }
        return Data(body.utf8)
    }

    func answer(_ method: String, _ path: String, _ body: [String: Any]) -> (status: Int, data: Data) {
        sent.append((method, path, body))
        if var queue = answers[path], !queue.isEmpty {
            let a = queue.removeFirst()
            answers[path] = queue
            return (a.0, Data(a.1.utf8))
        }
        return (200, Data(#"{"ok":true}"#.utf8))
    }

    var fetch: (String) async throws -> Data { { try self.read($0) } }
    var send: (String, String, [String: Any]) async throws -> (status: Int, data: Data) { { self.answer($0, $1, $2) } }

    /// The writes, as "METHOD path".
    var writes: [String] { sent.map { "\($0.method) \($0.path)" } }
}
