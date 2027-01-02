import Foundation

/// What the app and the shell's page tell each other without a bridge: the page's ground, and the phone's
/// word on the microphone (`data-client-mic`, src/web/mic.ts), written on the document as the desktop
/// client does (desktop/electron/src/shared/shell-page.ts).
enum ShellPage {
    /// The page's way to the microphone's switch: this app's own page in Settings.
    static let microphoneLink = "microphone"

    /// The phone stops an app whose switch is turned, so nothing ever waits for a restart here.
    static func microphoneScript(denied: Bool) -> String {
        "document.documentElement?.setAttribute(\"data-client-mic\", \"\(denied ? "denied" : "ok")\")"
    }

    /// This app can show a widget on the Home Screen (`aispace://widget?id=…`): the shell offers it on a card then.
    static let widgetsScript = "document.documentElement?.setAttribute(\"data-client-widgets\", \"1\")"
}

/// The colour the shell's page had last, kept for each Space, so that the next launch waits for it in its
/// colour and its light or dark.
struct ShellGround: Equatable {
    /// 0xRRGGBB.
    let rgb: UInt32

    /// Whether text on it is light (relative luminance under that of a middle grey).
    var isDark: Bool {
        func linear(_ shift: UInt32) -> Double {
            let v = Double((rgb >> shift) & 0xFF) / 255
            return v <= 0.04045 ? v / 12.92 : pow((v + 0.055) / 1.055, 2.4)
        }
        return 0.2126 * linear(16) + 0.7152 * linear(8) + 0.0722 * linear(0) < 0.2
    }

    private static func key(_ space: UUID) -> String { "shellGround:\(space.uuidString)" }

    static func kept(_ space: UUID, in defaults: UserDefaults = .standard) -> ShellGround? {
        (defaults.object(forKey: key(space)) as? Int).flatMap { UInt32(exactly: $0) }.map(ShellGround.init(rgb:))
    }

    func keep(_ space: UUID, in defaults: UserDefaults = .standard) { defaults.set(Int(rgb), forKey: Self.key(space)) }

    static func forget(_ space: UUID, in defaults: UserDefaults = .standard) { defaults.removeObject(forKey: key(space)) }
}

/// The origins of the installed apps the shell's page on show has opened in a frame. An app of a connected
/// Space is at that Space's own domain, which is on no list of this one's (SpaceHosts), yet the shell asks the
/// person about its microphone. Such an origin is taken only from the redirect of an entry the shell's page
/// itself asked this Space for (src/space/packages/panel.ts), to a ticket on the app's own host
/// (gateway.ts `directUrl`), over HTTPS. It is lent the microphone and its downloads, nothing else.
struct LentOrigins {
    /// An entry is answered with its ticket in some seconds, or not at all.
    static let patience: TimeInterval = 60

    private var asked: [(name: String, at: TimeInterval)] = []
    private var origins: Set<String> = []

    /// Hears of each navigation of a frame, `byShell` when the shell's own page began it. A redirect counts as
    /// begun by whoever began the navigation, also one of a page on another site.
    mutating func hear(_ url: URL, byShell: Bool, space: URL, at now: TimeInterval) {
        guard byShell else { return }
        asked.removeAll { now - $0.at > Self.patience }
        if let app = Self.entry(url, space: space) {
            asked.append((Self.hostName(app), now))
            if asked.count > 32 { asked.removeFirst() }
        } else if let name = Self.ticket(url), let i = asked.firstIndex(where: { $0.name == name }), let origin = SpaceHosts.origin(url) {
            // One ticket for one question.
            asked.remove(at: i)
            origins.insert(origin)
        }
    }

    func contains(_ url: URL) -> Bool { SpaceHosts.origin(url).map(origins.contains) ?? false }

    /// The app whose entry on the Space this is: its own, or a connected Space's.
    private static func entry(_ url: URL, space: URL) -> String? {
        guard ConnectionRules.sameOrigin(url, space), ConnectionRules.isPackageEntry(url.path) else { return nil }
        return url.path.split(separator: "/").last.map(String.init)
    }

    /// The name part of the host a ticket opens (gateway.ts `originLabel`); nil for what is not a ticket's address.
    private static func ticket(_ url: URL) -> String? {
        guard url.scheme?.lowercased() == "https", url.user == nil, url.password == nil, url.fragment == nil, url.path == ShellAddress.ticket,
              let query = URLComponents(url: url, resolvingAgainstBaseURL: true)?.queryItems, query.count == 1, query[0].name == "ticket", query[0].value?.isEmpty == false,
              let host = url.host?.lowercased(), let dot = host.firstIndex(of: "."),
              let label = host[..<dot].range(of: #"\A[a-z0-9-]+-[0-9a-f]{16}\z"#, options: .regularExpression)
        else { return nil }
        return String(host[label].dropLast(17))
    }

    private static func hostName(_ app: String) -> String {
        let name = app.lowercased().replacingOccurrences(of: "[._-]+", with: "-", options: .regularExpression)
        return String(name.prefix(40)).trimmingCharacters(in: CharacterSet(charactersIn: "-"))
    }
}

/// "Leave without saving?" before a tab is closed (desktop/electron/src/main/leave.ts is the same idea). WebKit
/// asks a page's `beforeunload` of nobody when its view goes, so the app asks it.
enum Leaving {
    /// A page that has not answered by then hangs, and is closed as one with nothing to lose.
    static let patience: TimeInterval = 1.5

    /// Whether the page would object to being left, without leaving it.
    static let script = """
    (() => { const e = document.createEvent("BeforeUnloadEvent"); e.initEvent("beforeunload", false, true); \
    window.dispatchEvent(e); return e.defaultPrevented || !!e.returnValue; })()
    """

    /// What the page says, or false once the time is over. `ask` hands over where the answer goes.
    @MainActor
    static func objects(within limit: TimeInterval = patience, _ ask: (@escaping @MainActor (Bool) -> Void) -> Void) async -> Bool {
        await withCheckedContinuation { done in
            let once = Once(done)
            ask { once.say($0) }
            Task {
                try? await Task.sleep(for: .seconds(limit))
                once.say(false)
            }
        }
    }

    @MainActor
    private final class Once {
        private var done: CheckedContinuation<Bool, Never>?
        init(_ done: CheckedContinuation<Bool, Never>) { self.done = done }
        func say(_ objects: Bool) {
            done?.resume(returning: objects)
            done = nil
        }
    }
}

/// Who wants the screen to stay on. One that lets go leaves it on for the others.
struct AwakeRule {
    enum Holder: Hashable { case shellMicrophone(UUID), voice, desktop }
    private var holders: Set<Holder> = []
    var isAwake: Bool { !holders.isEmpty }

    mutating func set(_ on: Bool, _ who: Holder) {
        if on { holders.insert(who) } else { holders.remove(who) }
    }
}
