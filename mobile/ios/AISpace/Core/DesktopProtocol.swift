import Foundation

/// The desktop socket's frames and messages (src/space/desktop/protocol.ts, docs/desktop.md#the-socket).
///
/// A binary frame is 1 byte kind (1 H.264 access unit, 2 JPEG) · 1 byte flags (bit 0 keyframe) ·
/// 4 bytes frame number · 8 bytes capture time in host milliseconds (float64) · the payload; big-endian.
/// Text frames are JSON control messages, `HostMessage` down and `ViewerMessage` up.
struct DesktopFrame: Equatable {
    static let video: UInt8 = 1
    static let picture: UInt8 = 2
    static let headerBytes = 14

    var kind: UInt8
    var key: Bool
    var num: UInt32
    var time: Double
    var payload: Data

    static func decode(_ data: Data) -> DesktopFrame? {
        guard data.count >= headerBytes else { return nil }
        let b = [UInt8](data.prefix(headerBytes))
        let num = UInt32(b[2]) << 24 | UInt32(b[3]) << 16 | UInt32(b[4]) << 8 | UInt32(b[5])
        var bits: UInt64 = 0
        for i in 6..<14 { bits = bits << 8 | UInt64(b[i]) }
        return DesktopFrame(kind: b[0], key: b[1] & 1 == 1, num: num, time: Double(bitPattern: bits),
                            payload: Data(data.dropFirst(headerBytes)))
    }

    /// As the host writes one (`encodeFrame`); the tests make their frames with it.
    func encoded() -> Data {
        var out = Data([kind, key ? 1 : 0])
        out.append(contentsOf: [UInt8(num >> 24 & 0xFF), UInt8(num >> 16 & 0xFF), UInt8(num >> 8 & 0xFF), UInt8(num & 0xFF)])
        let bits = time.bitPattern
        for shift in stride(from: 56, through: 0, by: -8) { out.append(UInt8(bits >> UInt64(shift) & 0xFF)) }
        out.append(payload)
        return out
    }
}

enum DesktopMode: String, Equatable, CaseIterable {
    case video, pictures
}

/// What a session captures: a display or one window, by the host's ids (docs/desktop.md#sources).
enum DesktopSourceRef: Equatable, Hashable {
    case display(Int)
    case window(Int)

    var display: Int? { if case .display(let id) = self { return id } else { return nil } }
    var window: Int? { if case .window(let id) = self { return id } else { return nil } }
}

struct DesktopSourceDisplay: Equatable, Identifiable {
    var id: Int
    var name: String
    var width: Int
    var height: Int
    var pixelWidth: Int
    var pixelHeight: Int
    var main: Bool
}

struct DesktopSourceWindow: Equatable, Identifiable {
    var id: Int
    var app: String
    var title: String
    var width: Int
    var height: Int
    var onScreen: Bool
}

struct DesktopSourcesList: Equatable {
    var displays: [DesktopSourceDisplay]
    var windows: [DesktopSourceWindow]?
    /// "screen" when listing windows needs Screen Recording on that Mac.
    var windowsNeed: String?
    var windowsError: String?
}

/// The host's `ready`: what the session got (fields an older host leaves out are optional).
struct DesktopReady: Equatable {
    var mode: DesktopMode
    var modes: [DesktopMode]
    var width: Int
    var height: Int
    var encoder: String?
    var input: Bool
    var quality: DesktopQuality?
    var path: String?
    var unlocked: Bool?
    var sourceWidth: Int?
    var sourceHeight: Int?
    var source: DesktopSourceRef?
    /// The host takes `keys`: key events that belong together, in one message.
    var keys = false
    /// The host offers the direct path: the STUN servers to use, and whether input may go on it.
    var direct: DesktopDirectOffer?
}

/// What a host says about the direct path (docs/desktop.md#the-udp-path).
struct DesktopDirectOffer: Equatable {
    var stun: [String]
    var input: Bool
}

/// Host → viewer.
enum DesktopHostMessage: Equatable {
    case ready(DesktopReady)
    /// `reason`: why the host changed the mode by itself.
    case mode(DesktopMode, reason: String?)
    case sources(DesktopSourcesList)
    /// What is captured now and the picture's new size; `reason` when the host switched by itself.
    case source(DesktopSourceRef, width: Int, height: Int, sourceWidth: Int?, sourceHeight: Int?, reason: String?)
    case stats(fps: Double, kbps: Double, delayMs: Double?, held: Double, targetKbps: Double?)
    case closed(String)
    case error(String)
    case pong
    /// The host's answer to the viewer's offer for the direct path.
    case rtc(sdp: String)
    /// What carries the frames from now on; `reason` when the direct path did not come up or was left.
    case via(direct: Bool, reason: String?)

    static func read(_ text: String) -> DesktopHostMessage? {
        guard let o = (try? JSONSerialization.jsonObject(with: Data(text.utf8))) as? [String: Any] else { return nil }
        func int(_ k: String) -> Int? { num(k).map { Int(host: $0, .towardZero) } }
        func num(_ k: String) -> Double? { (o[k] as? NSNumber).flatMap { $0.doubleValue.finite } }
        func str(_ k: String) -> String? { (o[k] as? String).flatMap { $0.isEmpty ? nil : $0 } }
        func ref() -> DesktopSourceRef? {
            if let w = int("window") { return .window(w) }
            if let d = int("display") { return .display(d) }
            return nil
        }
        switch o["type"] as? String {
        case "ready":
            let mode = DesktopMode(rawValue: o["mode"] as? String ?? "") ?? .pictures
            let modes = (o["modes"] as? [String] ?? []).compactMap(DesktopMode.init(rawValue:))
            let sw = int("sourceWidth"), sh = int("sourceHeight")
            return .ready(DesktopReady(mode: mode, modes: modes.isEmpty ? [mode] : modes, width: int("width") ?? 0, height: int("height") ?? 0,
                                       encoder: str("encoder"), input: o["input"] as? Bool ?? false,
                                       quality: (o["quality"] as? String).flatMap(DesktopQuality.init(rawValue:)), path: str("path"),
                                       unlocked: o["unlocked"] as? Bool,
                                       sourceWidth: (sw ?? 0) > 0 && (sh ?? 0) > 0 ? sw : nil, sourceHeight: (sw ?? 0) > 0 && (sh ?? 0) > 0 ? sh : nil,
                                       source: ref(), keys: o["keys"] as? Bool ?? false,
                                       direct: (o["udp"] as? [String: Any]).map { u in
                                           DesktopDirectOffer(stun: (u["iceServers"] as? [[String: Any]] ?? []).compactMap { $0["urls"] as? String },
                                                              input: u["input"] as? Bool ?? false)
                                       }))
        case "rtc": return str("sdp").map { .rtc(sdp: $0) }
        case "via": return .via(direct: o["via"] as? String == "udp", reason: str("reason"))
        case "mode":
            guard let mode = DesktopMode(rawValue: o["mode"] as? String ?? "") else { return nil }
            return .mode(mode, reason: str("reason"))
        case "sources":
            let displays = (o["displays"] as? [[String: Any]] ?? []).compactMap { d -> DesktopSourceDisplay? in
                guard let id = (d["id"] as? NSNumber).map({ Int(host: $0.doubleValue, .towardZero) }) else { return nil }
                func i(_ k: String) -> Int { (d[k] as? NSNumber).map { Int(host: $0.doubleValue, .towardZero) } ?? 0 }
                return DesktopSourceDisplay(id: id, name: d["name"] as? String ?? "", width: i("width"), height: i("height"),
                                            pixelWidth: i("pixelWidth"), pixelHeight: i("pixelHeight"), main: d["main"] as? Bool ?? false)
            }
            let windows = (o["windows"] as? [[String: Any]])?.compactMap { w -> DesktopSourceWindow? in
                guard let id = (w["id"] as? NSNumber).map({ Int(host: $0.doubleValue, .towardZero) }) else { return nil }
                func i(_ k: String) -> Int { (w[k] as? NSNumber).map { Int(host: $0.doubleValue, .towardZero) } ?? 0 }
                return DesktopSourceWindow(id: id, app: w["app"] as? String ?? "", title: w["title"] as? String ?? "",
                                           width: i("width"), height: i("height"), onScreen: w["onScreen"] as? Bool ?? false)
            }
            return .sources(DesktopSourcesList(displays: displays, windows: windows, windowsNeed: str("windowsNeed"), windowsError: str("windowsError")))
        case "source":
            guard let ref = ref() else { return nil }
            return .source(ref, width: int("width") ?? 0, height: int("height") ?? 0,
                           sourceWidth: int("sourceWidth"), sourceHeight: int("sourceHeight"), reason: str("reason"))
        case "stats":
            return .stats(fps: num("fps") ?? 0, kbps: num("kbps") ?? 0, delayMs: num("delayMs"), held: num("held") ?? 0, targetKbps: num("targetKbps"))
        case "closed": return .closed(o["reason"] as? String ?? "")
        case "error": return .error(o["error"] as? String ?? "")
        case "pong": return .pong
        default: return nil
        }
    }
}

/// One key event of a `keys` message.
struct DesktopKeyStroke: Equatable {
    var code: String
    var key: String
    var down: Bool
}

/// Viewer → host.
enum DesktopViewerMessage: Equatable {
    case ack(num: UInt32, bytes: Int)
    case keyframe
    case mode(DesktopMode)
    /// Position as fractions of the picture (0 to 1); `buttons` the DOM bitmask: 1 left, 2 right, 4 middle.
    case pointer(x: Double, y: Double, buttons: Int)
    /// In pixels, the browser's sense: dy > 0 scrolls down.
    case wheel(dx: Double, dy: Double)
    /// DOM `code` and `key` (a single character, or empty).
    case key(code: String, key: String, down: Bool)
    /// Key events that belong together, applied at once: a press and its release cannot drift apart on
    /// the way, which the desktop would take for a key held down. Only to a host that takes `keys`.
    case keys([DesktopKeyStroke])
    /// The viewer's offer for the direct path.
    case rtc(sdp: String)
    /// Typed on the host as keystrokes (a paste); at most `DesktopText.max` characters.
    case text(String)
    case lock
    case visible(Bool)
    case bye
    case sources
    case source(DesktopSourceRef)
    case ping

    /// Whether this is input, which a view-only session never sends.
    var isInput: Bool {
        switch self {
        case .pointer, .wheel, .key, .keys, .text, .lock: return true
        default: return false
        }
    }

    /// Whether this may go on the direct path's input channel; the rest stays on the socket.
    var goesDirect: Bool {
        if case .lock = self { return false }
        return isInput
    }

    var object: [String: Any] {
        switch self {
        case .ack(let num, let bytes): return ["type": "ack", "num": num, "bytes": bytes]
        case .keyframe: return ["type": "keyframe"]
        case .mode(let m): return ["type": "mode", "mode": m.rawValue]
        case .pointer(let x, let y, let b): return ["type": "pointer", "x": Self.round(x), "y": Self.round(y), "buttons": b]
        case .wheel(let dx, let dy): return ["type": "wheel", "dx": dx.rounded(), "dy": dy.rounded()]
        case .key(let code, let key, let down): return ["type": "key", "code": code, "key": key, "down": down]
        case .keys(let ks): return ["type": "keys", "keys": ks.map { ["code": $0.code, "key": $0.key, "down": $0.down] as [String: Any] }]
        case .rtc(let sdp): return ["type": "rtc", "sdp": sdp]
        case .text(let t): return ["type": "text", "text": t]
        case .lock: return ["type": "lock"]
        case .visible(let v): return ["type": "visible", "visible": v]
        case .bye: return ["type": "bye"]
        case .sources: return ["type": "sources"]
        case .source(.display(let id)): return ["type": "source", "display": id]
        case .source(.window(let id)): return ["type": "source", "window": id]
        case .ping: return ["type": "ping"]
        }
    }

    var json: String {
        let data = (try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys])) ?? Data("{}".utf8)
        return String(decoding: data, as: UTF8.self)
    }

    /// Six places are a tenth of a pixel on a 16K screen.
    private static func round(_ v: Double) -> Double { (min(1, max(0, v)) * 1_000_000).rounded() / 1_000_000 }
}

/// A paste is typed by the host, at most this many characters (code points, as the host counts).
enum DesktopText {
    static let max = 2000

    static func clip(_ text: String) -> (text: String, cut: Bool) {
        let scalars = text.unicodeScalars
        guard scalars.count > max else { return (text, false) }
        var out = String.UnicodeScalarView()
        out.append(contentsOf: scalars.prefix(max))
        return (String(out), true)
    }
}
