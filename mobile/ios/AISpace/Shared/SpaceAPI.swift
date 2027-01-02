import Foundation

enum SpaceAPIError: Error, Equatable {
    /// The access layer wants a sign-in, or the panel session has expired.
    case authenticationRequired
    case http(Int, String)
    case invalidResponse
}

/// Native calls to one Space's panel routes. They carry the cookies of the connection's own
/// WebKit store, so an access layer that the operator signed in to on the panel page lets them
/// through; nothing is copied out of Safari and no operator token is used. A redirect is never
/// followed: it means a sign-in is needed.
@MainActor
final class SpaceAPI {
    let base: URL
    /// The Space is reached over a phone's own network, which can swallow answers (Core/WeakNetwork.swift).
    let isRemote: Bool
    /// The Space's remote entry does not know this device any more.
    var onUnpaired: () -> Void = {}
    private let cookies: @MainActor () async -> [HTTPCookie]
    private var session: URLSession

    /// How long the tries of a read wait without a byte over such a network. The last one has time for an
    /// answer that takes the Space long to make.
    static let remoteEnds: [TimeInterval] = [5, 6, 30]
    /// For a widget of the Home Screen, which iOS gives half a minute for everything.
    private static let briefEnds: [TimeInterval] = [4, 5, 9]
    private let isBrief: Bool

    init(base: URL, isRemote: Bool = false, isBrief: Bool = false, cookies: @escaping @MainActor () async -> [HTTPCookie]) {
        self.base = ConnectionRules.origin(of: base) ?? base
        self.isRemote = isRemote
        self.isBrief = isBrief
        self.cookies = cookies
        session = Self.makeSession(brief: isBrief)
    }

    private static func makeSession(brief: Bool) -> URLSession {
        let config = URLSessionConfiguration.ephemeral
        config.httpShouldSetCookies = false
        config.httpCookieAcceptPolicy = .never
        config.timeoutIntervalForRequest = brief ? 12 : 30
        if brief { config.timeoutIntervalForResource = 20 }
        config.requestCachePolicy = .reloadIgnoringLocalCacheData
        return URLSession(configuration: config, delegate: NoRedirects(), delegateQueue: nil)
    }

    /// Leaves the connections there are to what is on its way over them: the next request makes one of its own.
    func renewConnections() {
        let old = session
        session = Self.makeSession(brief: isBrief)
        // Not at once: a request that took it a moment ago may not have begun, and beginning one in a session
        // that is over ends the app.
        DispatchQueue.main.asyncAfter(deadline: .now() + 5) { old.finishTasksAndInvalidate() }
    }

    /// Whether the Space answers over a connection made just now, in the time one try has.
    func answersAnew() async -> Bool {
        renewConnections()
        var r = await request("GET", SpaceCheck.path)
        r.timeoutInterval = Self.remoteEnds[0]
        guard let (data, response) = try? await session.data(for: r), let status = (response as? HTTPURLResponse)?.statusCode else { return false }
        if SpaceCheck.isUnpaired(status, data) { onUnpaired() }
        return status == 200
    }

    /// One request and its answer. Over a phone's network a read that brings nothing is tried again on a new
    /// connection; anything else is sent once, since it may have arrived.
    private func load(_ r: URLRequest, body: Data? = nil) async throws -> (Data, URLResponse) {
        let isRead = isRemote && body == nil && r.httpMethod == "GET"
        let ends = isRead ? (isBrief ? Self.briefEnds : Self.remoteEnds) : [r.timeoutInterval]
        for (i, end) in ends.enumerated() {
            var r = r
            if isRead { r.timeoutInterval = end }
            let used = session
            do {
                let (data, response) = body == nil ? try await used.data(for: r) : try await used.upload(for: r, from: body!)
                if SpaceCheck.isUnpaired((response as? HTTPURLResponse)?.statusCode ?? 0, data) { onUnpaired() }
                return (data, response)
            } catch where isRemote && Self.isLost(error) {
                if used === session { renewConnections() }
                if !isRead || i == ends.count - 1 { throw error }
                try await Task.sleep(for: .milliseconds(300))
            }
        }
        throw URLError(.timedOut)
    }

    private static func isLost(_ error: Error) -> Bool {
        [.timedOut, .networkConnectionLost, .cannotConnectToHost, .secureConnectionFailed].contains((error as? URLError)?.code)
    }

    func url(_ path: String) -> URL {
        URL(string: path, relativeTo: base)?.absoluteURL ?? base
    }

    func request(_ method: String, _ path: String, json: [String: Any]? = nil, accept: String = "application/json") async -> URLRequest {
        let target = url(path)
        var r = URLRequest(url: target)
        r.httpMethod = method
        r.setValue(accept, forHTTPHeaderField: "Accept")
        r.httpShouldHandleCookies = false
        if let header = Cookies.header(for: target, from: await cookies()) { r.setValue(header, forHTTPHeaderField: "Cookie") }
        if let json {
            // A write names the origin it comes from, as the panel's page does: the routes that
            // change the Space (src/space/auth/caller.ts `sameOrigin`) take a write from the Space's own origin only.
            r.setValue(ConnectionRules.originHeader(target), forHTTPHeaderField: "Origin")
            r.setValue("application/json", forHTTPHeaderField: "Content-Type")
            r.httpBody = try? JSONSerialization.data(withJSONObject: json)
        }
        return r
    }

    func get<T: Decodable>(_ path: String, as type: T.Type) async throws -> T {
        let (data, response) = try await load(await request("GET", path))
        try Self.check(response, data: data, expected: base)
        do {
            return try JSONDecoder().decode(T.self, from: data)
        } catch {
            throw SpaceAPIError.invalidResponse
        }
    }

    @discardableResult
    func send(_ method: String, _ path: String, json: [String: Any], timeout: TimeInterval? = nil) async throws -> Data {
        var r = await request(method, path, json: json)
        if let timeout { r.timeoutInterval = timeout }
        let (data, response) = try await load(r)
        try Self.check(response, data: data, expected: base)
        return data
    }

    /// A file posted as the multipart field `field`, with plain `fields` before it, from the Space's
    /// own origin as the panel's page would send it (voice input: `POST /api/voice/transcribe`;
    /// the phone's screenshots: `POST /api/capture/image`).
    func upload(_ path: String, field: String, filename: String, mimeType: String, data file: Data, fields: [(String, String)] = [], timeout: TimeInterval = 300) async throws -> Data {
        var r = await request("POST", path)
        r.timeoutInterval = timeout
        let boundary = "aispace-\(UUID().uuidString)"
        r.setValue("multipart/form-data; boundary=\(boundary)", forHTTPHeaderField: "Content-Type")
        r.setValue(ConnectionRules.originHeader(base), forHTTPHeaderField: "Origin")
        var body = Data()
        for (name, value) in fields {
            body.append(Data("--\(boundary)\r\nContent-Disposition: form-data; name=\"\(name)\"\r\n\r\n\(value)\r\n".utf8))
        }
        body.append(Data("--\(boundary)\r\nContent-Disposition: form-data; name=\"\(field)\"; filename=\"\(filename)\"\r\nContent-Type: \(mimeType)\r\n\r\n".utf8))
        body.append(file)
        body.append(Data("\r\n--\(boundary)--\r\n".utf8))
        let (data, response) = try await load(r, body: body)
        try Self.check(response, data: data, expected: base)
        return data
    }

    /// A write's bare answer, for a route whose 401 is its own and not the access layer's (the
    /// terminal's passphrase). A redirect off the Space is still a sign-in.
    func answer(_ method: String, _ path: String, json: [String: Any], headers: [String: String] = [:], timeout: TimeInterval? = nil) async throws -> (status: Int, data: Data) {
        var r = await request(method, path, json: json)
        // An install answers when everything is done, which can take minutes of silence.
        if let timeout { r.timeoutInterval = timeout }
        for (name, value) in headers { r.setValue(value, forHTTPHeaderField: name) }
        let (data, response) = try await load(r)
        guard let http = response as? HTTPURLResponse else { throw SpaceAPIError.invalidResponse }
        if let final = http.url, !ConnectionRules.sameOrigin(final, base) { throw SpaceAPIError.authenticationRequired }
        return (http.statusCode, data)
    }

    /// A body of raw bytes (a package file, `POST /api/panel/packages`) from the Space's own origin, and
    /// the bare answer: an install answers when it is done, after minutes perhaps.
    func sendBytes(_ method: String, _ path: String, body: Data, headers: [String: String], timeout: TimeInterval = 600) async throws -> (status: Int, data: Data) {
        var r = await request(method, path)
        r.timeoutInterval = timeout
        r.setValue(ConnectionRules.originHeader(url(path)), forHTTPHeaderField: "Origin")
        for (name, value) in headers { r.setValue(value, forHTTPHeaderField: name) }
        let (data, response) = try await load(r, body: body)
        guard let http = response as? HTTPURLResponse else { throw SpaceAPIError.invalidResponse }
        if let final = http.url, !ConnectionRules.sameOrigin(final, base) { throw SpaceAPIError.authenticationRequired }
        return (http.statusCode, data)
    }

    /// A socket to the Space, with the session's cookies and the Space's origin as the panel's
    /// page would send them. The caller resumes it.
    func socket(_ url: URL) async -> URLSessionWebSocketTask {
        var r = URLRequest(url: url)
        r.httpShouldHandleCookies = false
        // The request timeout counts silence, and a shell at its prompt is silent.
        r.timeoutInterval = 7 * 24 * 3600
        if let header = Cookies.header(for: self.url(url.path), from: await cookies()) { r.setValue(header, forHTTPHeaderField: "Cookie") }
        r.setValue(ConnectionRules.originHeader(base), forHTTPHeaderField: "Origin")
        return session.webSocketTask(with: r)
    }

    /// Bytes of an icon or avatar.
    func data(_ path: String) async throws -> Data {
        let (data, response) = try await load(await request("GET", path, accept: "*/*"))
        try Self.check(response, data: data, expected: base)
        return data
    }

    /// A server-sent event stream: each `data:` line with the `id:` before it, and the run id
    /// from the `x-run-id` header when the response carries one.
    func events(_ method: String, _ path: String, json: [String: Any]? = nil) async throws -> (runID: String?, stream: AsyncThrowingStream<SSEMessage, Error>) {
        var r = await request(method, path, json: json, accept: "text/event-stream")
        r.timeoutInterval = 300
        let (bytes, response) = try await session.bytes(for: r)
        if let http = response as? HTTPURLResponse, !(200..<300).contains(http.statusCode) {
            var body = Data()
            for try await b in bytes.prefix(4096) { body.append(b) }
            try Self.check(response, data: body, expected: base)
        }
        try Self.check(response, data: Data(), expected: base)
        let runID = (response as? HTTPURLResponse)?.value(forHTTPHeaderField: "x-run-id")
        let stream = AsyncThrowingStream<SSEMessage, Error> { continuation in
            let task = Task {
                var parser = SSEParser()
                do {
                    // `lines` drops blank lines; the server sends one data line per event, so each is complete.
                    for try await line in bytes.lines {
                        if let message = parser.feed(line) { continuation.yield(message) }
                    }
                    continuation.finish()
                } catch {
                    continuation.finish(throwing: error)
                }
            }
            continuation.onTermination = { _ in task.cancel() }
        }
        return (runID, stream)
    }

    /// Maps a response to an error: a redirect, a 401 and an access layer's 403 mean sign in; any other
    /// non-2xx, a 403 in the Space's own words among them, carries the server's `error` text.
    nonisolated static func check(_ response: URLResponse, data: Data, expected: URL) throws {
        guard let http = response as? HTTPURLResponse else { throw SpaceAPIError.invalidResponse }
        if let final = http.url, !ConnectionRules.sameOrigin(final, expected) { throw SpaceAPIError.authenticationRequired }
        if let said = SpaceCheck.refusal(http.statusCode, data) { throw SpaceAPIError.http(403, said) }
        switch http.statusCode {
        case 200..<300: return
        case 300..<400, 401, 403: throw SpaceAPIError.authenticationRequired
        default:
            let message = (try? JSONSerialization.jsonObject(with: data) as? [String: Any])?["error"] as? String
            throw SpaceAPIError.http(http.statusCode, message ?? HTTPURLResponse.localizedString(forStatusCode: http.statusCode))
        }
    }
}

/// Refuses every redirect so the caller sees the 3xx itself.
final class NoRedirects: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}

/// Which stored cookies a request to a URL carries, by the usual domain, path, secure and expiry rules.
enum Cookies {
    static func matching(_ cookies: [HTTPCookie], for url: URL, now: Date = Date()) -> [HTTPCookie] {
        guard let host = url.host?.lowercased() else { return [] }
        let path = url.path.isEmpty ? "/" : url.path
        let secure = url.scheme?.lowercased() == "https"
        return cookies.filter { c in
            let domain = c.domain.lowercased()
            let bare = domain.hasPrefix(".") ? String(domain.dropFirst()) : domain
            // A cookie set without a Domain attribute is stored without the leading dot and fits its host only.
            let domainOK = host == bare || (domain.hasPrefix(".") && host.hasSuffix("." + bare))
            let cookiePath = c.path.isEmpty ? "/" : c.path
            let pathOK = path == cookiePath || path.hasPrefix(cookiePath.hasSuffix("/") ? cookiePath : cookiePath + "/")
            let fresh = c.expiresDate.map { $0 > now } ?? true
            return domainOK && pathOK && fresh && (!c.isSecure || secure)
        }
    }

    static func header(for url: URL, from cookies: [HTTPCookie]) -> String? {
        let matched = matching(cookies, for: url)
        guard !matched.isEmpty else { return nil }
        return HTTPCookie.requestHeaderFields(with: matched)["Cookie"]
    }
}

/// One foreground visit per client, independent of background catalogue refreshes and WebViews.
@MainActor
final class DeviceUsageReporter {
    private var task: Task<Void, Never>?
    private var current: (api: SpaceAPI, device: String, session: String, app: String?)?
    private var resolve: (@MainActor () -> (api: SpaceAPI, app: String?)?)?
    private var sequence = 0
    private let send: (SpaceAPI, String, [String: Any]) async -> Void

    init(send: ((SpaceAPI, String, [String: Any]) async -> Void)? = nil) {
        self.send = send ?? { api, path, body in _ = try? await api.send("POST", path, json: body) }
    }
    #if os(macOS)
    private let client = "macos"
    #else
    private let client = "ios"
    #endif

    static func identity(for origin: String, defaults: UserDefaults = .standard) -> String {
        let key = "space-usage-device:\(origin)"
        if let saved = defaults.string(forKey: key), UUID(uuidString: saved) != nil { return saved }
        let id = UUID().uuidString
        defaults.set(id, forKey: key)
        return id
    }

    func setActive(_ active: Bool, resolve: @escaping @MainActor () -> (api: SpaceAPI, app: String?)?) {
        self.resolve = active ? resolve : nil
        task?.cancel()
        task = nil
        close()
        guard active else { return }
        task = Task { [weak self] in
            while !Task.isCancelled {
                guard let self else { return }
                await self.beat(resolve())
                do { try await Task.sleep(for: .seconds(30)) } catch { return }
            }
        }
    }

    private func close() {
        guard let previous = current else { return }
        current = nil
        let body = payload(previous.device, previous.session, app: previous.app, active: false)
        Task { await send(previous.api, "/api/panel/usage/device", body) }
    }

    private func payload(_ device: String, _ session: String, app: String?, active: Bool) -> [String: Any] {
        sequence += 1
        return ["deviceId": device, "client": client, "session": session, "active": active,
                "app": app as Any? ?? NSNull(), "sequence": sequence]
    }

    /// Navigation changes sample immediately; sequence numbers reject reordered requests.
    func refresh() {
        guard let resolve else { return }
        Task { [weak self] in await self?.beat(resolve()) }
    }

    func recordOpen(api: SpaceAPI, app: String) {
        let body: [String: Any] = ["deviceId": Self.identity(for: api.base.absoluteString), "client": client,
                                   "key": app, "eventId": UUID().uuidString]
        Task { await send(api, "/api/panel/usage/device/open", body) }
    }

    static func appKey(_ key: String?) -> String? {
        guard let key, key.hasPrefix("app:"), key.count > 4 else { return nil }
        return String(key.dropFirst(4))
    }

    private func beat(_ context: (api: SpaceAPI, app: String?)?) async {
        guard resolve != nil, !Task.isCancelled else { return }
        let api = context?.api
        if current?.api.base != api?.base { close() }
        guard let api else { return }
        if current == nil {
            current = (api, Self.identity(for: api.base.absoluteString), UUID().uuidString, nil)
        }
        let opened = current?.app != context?.app
        current?.app = context?.app
        if opened, let app = context?.app { recordOpen(api: api, app: app) }
        guard let current else { return }
        await send(api, "/api/panel/usage/device", payload(current.device, current.session, app: current.app, active: true))
    }
}
