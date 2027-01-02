import Foundation
import Testing
#if canImport(AISpace)
@testable import AISpace
#endif

struct DesktopModelsTests {
    static let status = """
    {"ok":true,"enabled":true,"probing":false,"encoder":"x264enc","modes":["video","pictures"],"missing":[],"viewOnly":false,
     "passphrase":true,"platform":"linux","supported":true,"locked":true,"unlock":true,"lockable":true,
     "qualities":["auto","sharp","balanced","smooth","ultra"],"here":false,"sources":["displays"],
     "machines":[{"name":"seoul","enabled":true,"health":"ok"},{"name":"mac","peer":"mac","enabled":true,"health":"ok","link":"mesh-direct"},
                 {"name":"attic","peer":"attic","enabled":false,"health":"ok"},{"name":"away","peer":"away","enabled":true,"health":"down","link":"hub"}],
     "sessions":[],
     "recent":[{"id":"a","startedAt":1000,"endedAt":61000,"reason":"closed","path":"local","mode":"video","agent":"x","frames":10,"bytes":100},
               {"id":"b","startedAt":5000,"path":"local","mode":"pictures","agent":"x","frames":1,"bytes":1}]}
    """

    @Test func readsTheStatus() throws {
        let s = try JSONDecoder().decode(DeskStatus.self, from: Data(Self.status.utf8))
        #expect(s.enabled && s.passphrase && s.locked == true && s.unlock)
        // A preset this phone does not know is left out.
        #expect(s.qualities == [.auto, .sharp, .balanced, .smooth])
        #expect(s.machines.map(\.name) == ["seoul", "mac", "attic", "away"])
        #expect(s.machines[1].link == "mesh-direct")
        #expect(s.recent.map(\.id) == ["a", "b"] && s.recent[0].duration == 60 && s.recent[1].endedAt == nil)
    }

    @Test func anOlderOrEmptyStatusReadsAsOff() throws {
        let s = try JSONDecoder().decode(DeskStatus.self, from: Data(#"{"ok":true,"locked":null}"#.utf8))
        #expect(!s.enabled && s.locked == nil && s.qualities == nil && s.machines.isEmpty && s.supported == nil)
    }

    @Test func whatACardSays() {
        let ok = DeskMachine(name: "a")
        #expect(DesktopRules.state(ok, nil) == .ready)
        #expect(DesktopRules.state(DeskMachine(name: "a", health: "down"), nil) == .down)
        #expect(DesktopRules.state(DeskMachine(name: "a", enabled: false), nil) == .off)
        var st = DeskStatus()
        st.probing = true
        #expect(DesktopRules.state(DeskMachine(name: "a", enabled: false), st) == .checking)
        st = DeskStatus()
        st.supported = false
        #expect(DesktopRules.state(ok, st) == .unsupported)
        // An older host says so in its missing list.
        st = DeskStatus()
        st.missing = ["no desktop host for win32"]
        #expect(DesktopRules.state(ok, st) == .unsupported)
        st = DeskStatus()
        st.locked = true
        #expect(DesktopRules.state(ok, st) == .lockedManual)
        st.lockShown = true
        #expect(DesktopRules.state(ok, st) == .ready)
        st.unlock = true
        #expect(DesktopRules.state(ok, st) == .lockedAuto)
        #expect(DeskMachineState.lockedManual.connectable && !DeskMachineState.off.connectable)
        #expect(DeskMachineState.lockedAuto.tone == .warn && DeskMachineState.down.tone == .bad)
    }

    @Test func whatTheHostOffers() {
        var st = DeskStatus(platform: "linux")
        #expect(DesktopRules.offersLock(st))
        st.lockable = false
        #expect(!DesktopRules.offersLock(st))
        #expect(!DesktopRules.offersLock(DeskStatus(platform: "darwin")))
        #expect(DesktopRules.offersMetaAsCtrl("linux") && !DesktopRules.offersMetaAsCtrl("darwin"))
        #expect(DesktopRules.macProgram(nil) == "bun")
        st.program = "AI Space Screen"
        #expect(DesktopRules.macProgram(st) == "AI Space Screen")
        st.sources = ["windows", "displays", "other"]
        #expect(DesktopRules.sourceKinds(st) == ["displays", "windows"])
        // Without a list the host has, all but full; the session's own joins it.
        #expect(DesktopRules.qualities(nil, current: nil) == [.auto, .sharp, .balanced, .smooth])
        st.qualities = [.auto, .smooth]
        #expect(DesktopRules.qualities(st, current: .full) == [.auto, .full, .smooth])
    }

    @Test func theSessionsBody() {
        var st = DeskStatus()
        #expect(DesktopRules.sessionBody(.sharp, status: st, display: 3, keep: nil) as NSDictionary == ["quality": "sharp"])
        st.sources = ["displays", "windows"]
        #expect(DesktopRules.sessionBody(.auto, status: st, display: 3, keep: nil) as NSDictionary == ["quality": "auto", "display": 3])
        #expect(DesktopRules.sessionBody(.auto, status: st, display: 3, keep: .window(9)) as NSDictionary == ["quality": "auto", "window": 9])
        #expect(DesktopRules.sessionBody(.auto, status: st, display: 3, keep: .display(1)) as NSDictionary == ["quality": "auto", "display": 1])
        st.sources = ["displays"]
        // A window is kept only where windows are offered.
        #expect(DesktopRules.sessionBody(.auto, status: st, display: nil, keep: .window(9)) as NSDictionary == ["quality": "auto"])
    }

    @Test func whyASessionEnded() {
        #expect(DesktopReasons.why(nil).why == .unknown)
        #expect(DesktopReasons.why("screen locked").why == .locked)
        #expect(DesktopReasons.why("locked by the viewer").why == .lockedByViewer)
        #expect(DesktopReasons.why("the user declined").why == .declined)
        let h = DesktopReasons.why("helper: capture failed")
        #expect(h.why == .helper && h.detail == "helper: capture failed")
        #expect(DesktopReasons.why("desktop is not enabled (SPACE_DESKTOP_ENABLED)").why == .off)
        #expect(DesktopReasons.why("socket error").detail == "socket error")
    }

    @Test func whatIsTriedAgain() {
        #expect(DesktopReasons.reconnects("dropped", hostSaid: false))
        #expect(DesktopReasons.reconnects(nil, hostSaid: false))
        #expect(DesktopReasons.reconnects("The network connection was lost.", hostSaid: false))
        #expect(!DesktopReasons.reconnects("dropped", hostSaid: true))
        for answer in ["screen locked", "idle", "killed", "closed", "passphrase wrong", "helper: x", "frames too large for the path"] {
            #expect(!DesktopReasons.reconnects(answer, hostSaid: false))
        }
    }

    @Test func sourceNotices() {
        #expect(DesktopReasons.sourceNotice("resized") == nil)
        #expect(DesktopReasons.sourceNotice(nil) == nil)
        #expect(DesktopReasons.sourceNotice("window closed") != nil)
        #expect(DesktopReasons.sourceNotice("no window 12") != DesktopReasons.sourceNotice("no display 2"))
    }

    @Test func recentRowsOfEveryMachine() {
        let rows = DeskRecentRow.merge([
            ("seoul", [DeskRecord(id: "a", startedAt: 10), DeskRecord(id: "b", startedAt: 30)]),
            ("mac", [DeskRecord(id: "a", startedAt: 20)]),
            ("seoul", [DeskRecord(id: "a", startedAt: 10)]),
        ], limit: 3)
        #expect(rows.map(\.id) == ["seoul\u{0}b", "mac\u{0}a", "seoul\u{0}a"])
    }

    @Test func routesFollowTheMachine() {
        let own = DeskMachine(name: "seoul")
        let peer = DeskMachine(name: "my box", peer: "my box")
        #expect(DesktopRoute.sessions(own) == "/api/desktop/sessions")
        #expect(DesktopRoute.base(peer) == "/api/peers/my%20box/desktop")
        #expect(DesktopRoute.session(peer, id: "s1") == "/api/peers/my%20box/desktop/sessions/s1")
        #expect(DesktopRoute.socket(own, ticket: "a+b=", space: URL(string: "https://space.example.com/")!)?.absoluteString
            == "wss://space.example.com/api/desktop/ws?ticket=a+b%3D")
        #expect(DesktopRoute.socket(peer, ticket: "t", space: URL(string: "http://127.0.0.1:8700")!)?.absoluteString
            == "ws://127.0.0.1:8700/api/peers/my%20box/desktop/ws?ticket=t")
    }

    @Test func theAnswerToOpeningASession() {
        func read(_ status: Int, _ body: String) -> DesktopTicket { DesktopTicket.read(status: status, data: Data(body.utf8)) }
        #expect(read(200, #"{"ok":true,"id":"s","ticket":"abc","expiresIn":30,"modes":["video"],"quality":"auto"}"#) == .ticket(id: "s", ticket: "abc"))
        #expect(read(401, #"{"ok":false,"error":"passphrase required"}"#) == .passphrase("passphrase required"))
        #expect(read(401, "<html>") == .signIn)
        #expect(read(302, "") == .signIn)
        #expect(read(404, #"{"ok":false,"error":"desktop is not enabled (SPACE_DESKTOP_ENABLED)"}"#) == .refused("desktop is not enabled (SPACE_DESKTOP_ENABLED)"))
        #expect(read(429, #"{"ok":false,"error":"2 desktop sessions already open; close one first"}"#) == .away("2 desktop sessions already open; close one first"))
        #expect(read(502, "<html>") == .away("HTTP 502"))
    }

    @Test func thePictureOnTheStage() {
        let fit = DesktopRules.pictureSize(stage: (400, 300), picture: (1920, 1080), scale: .fit)
        #expect(fit.w == 400 && fit.h == 225)
        // Fit never enlarges; fill does.
        let small = DesktopRules.pictureSize(stage: (400, 300), picture: (200, 100), scale: .fit)
        #expect(small.w == 200 && small.h == 100)
        let fill = DesktopRules.pictureSize(stage: (400, 300), picture: (200, 100), scale: .fill)
        #expect(fill.w == 400 && fill.h == 200)
        let native = DesktopRules.pictureSize(stage: (400, 300), picture: (1920, 1080), scale: .native)
        #expect(native.w == 1920)
    }

    @Test func prefsAreRememberedPerMachine() throws {
        let defaults = try #require(UserDefaults(suiteName: "desktop-prefs-test-\(UUID().uuidString)"))
        let store = DesktopPrefsStore(defaults: defaults, space: "space-1")
        #expect(store.load("mac") == DesktopPrefs())
        var p = DesktopPrefs()
        p.quality = .smooth
        p.pointer = .trackpad
        p.display = 2
        store.save("mac", p)
        #expect(store.load("mac") == p)
        #expect(store.load("seoul") == DesktopPrefs())
        #expect(DesktopPrefsStore(defaults: defaults, space: "space-2").load("mac") == DesktopPrefs())
        // Something unreadable is the default.
        defaults.set(Data(#"{"mac":{"quality":"ultra","scale":7}}"#.utf8), forKey: store.key)
        #expect(store.load("mac").quality == .auto && store.load("mac").scale == .fit)
        store.forget()
        #expect(store.load("mac") == DesktopPrefs())
    }

    @Test func theStatsLine() {
        var i = DesktopInfo()
        i.path = "channel"
        i.mode = .video
        i.fps = 30
        i.drawnFps = 24
        i.kbps = 2100
        i.delayMs = 81.6
        #expect(i.statsLine.hasSuffix("H.264 · 24 fps · 2.1 Mbit/s · 82 ms"))
        i.kbps = 640
        #expect(i.statsLine.contains("640 kbit/s"))
        i.width = 1920; i.height = 1200; i.sourceWidth = 2880; i.sourceHeight = 1800
        #expect(i.sizeLine == "2880×1800 → 1920×1200")
        #expect(DesktopRules.encoderName("x264enc") == "x264" && DesktopRules.encoderName(nil) == "")
    }

    @Test func numbersOutOfRangeNeverTrap() {
        #expect(Int(host: .nan) == 0 && Int(host: .infinity) == .max && Int(host: -.infinity) == .min)
        #expect(Int(host: 1e300) == .max && Int(host: -1e300) == .min && Int(host: 81.6) == 82 && Int(host: 81.6, .down) == 81)
        #expect(Int(host: 9_223_372_036_854_775_807.0) == .max)
        // A host's absurd stats read and print.
        guard case .stats(let fps, let kbps, let delay, _, _)? = DesktopHostMessage.read(#"{"type":"stats","fps":1e300,"kbps":-1e300,"delayMs":1e308,"held":0}"#) else {
            Issue.record("stats not read")
            return
        }
        var i = DesktopInfo()
        i.fps = fps; i.kbps = kbps; i.delayMs = delay
        #expect(!i.statsLine.isEmpty && !DesktopRules.rate(.infinity).isEmpty && !DesktopRules.rate(.nan).isEmpty)
        if case .source(_, let w, _, _, _, _)? = DesktopHostMessage.read(#"{"type":"source","display":1,"width":1e300,"height":2}"#) { #expect(w == .max) }
        #expect(HubFormat.count(1e300) != "" && HubFormat.tokens(-1e300) != "" && HubFormat.duration(ms: -1e300) == "0 ms")
        #expect(OrdersRules.elapsed(since: -1e300) != "")
    }

    @Test func picturesPastTheLimitAreRefused() {
        #expect(DesktopPictureLimit.allows(width: 7680, height: 4320))
        #expect(!DesktopPictureLimit.allows(width: 0, height: 10) && !DesktopPictureLimit.allows(width: 100_000, height: 1))
        #expect(!DesktopPictureLimit.allows(width: 16_384, height: 16_384) && !DesktopPictureLimit.allows(width: .max, height: .max))
    }

    @Test func aSlowPathSwitchesToPicturesOnce() {
        var s = DesktopSlowPath()
        var seen: [Bool] = []
        for _ in 0..<6 { seen.append(s.feed(mode: .video, remote: true, held: 0.9, targetKbps: 300, picturesOffered: true)) }
        #expect(seen == [false, false, false, false, true, false])
        var local = DesktopSlowPath()
        seen = []
        for _ in 0..<8 { seen.append(local.feed(mode: .video, remote: false, held: 0.9, targetKbps: 300, picturesOffered: true)) }
        #expect(!seen.contains(true))
        // A path that is only far keeps its video.
        var far = DesktopSlowPath()
        seen = []
        for _ in 0..<8 { seen.append(far.feed(mode: .video, remote: true, held: 0.3, targetKbps: 1500, picturesOffered: true)) }
        #expect(!seen.contains(true))
        var reset = DesktopSlowPath()
        seen = []
        for d in [0.9, 0.9, 0.9, 0.9, 0.1, 0.9] { seen.append(reset.feed(mode: .video, remote: true, held: d, targetKbps: 300, picturesOffered: true)) }
        #expect(!seen.contains(true))
    }
}

struct DesktopProtocolTests {
    @Test func aFrameHeaderBothWays() throws {
        let f = DesktopFrame(kind: DesktopFrame.video, key: true, num: 0x0102_0304, time: 1_765_000_000_123.5, payload: Data([9, 8, 7]))
        let bytes = f.encoded()
        #expect(bytes.count == 17)
        #expect([UInt8](bytes.prefix(6)) == [1, 1, 1, 2, 3, 4])
        #expect(DesktopFrame.decode(bytes) == f)
        // A slice that does not start at zero reads the same.
        let sliced = (Data([0xFF]) + bytes).dropFirst()
        #expect(DesktopFrame.decode(sliced) == f)
        #expect(DesktopFrame.decode(Data(count: 13)) == nil)
        let empty = try #require(DesktopFrame.decode(Data([2, 0] + [UInt8](repeating: 0, count: 12))))
        #expect(empty.kind == DesktopFrame.picture && !empty.key && empty.payload.isEmpty)
    }

    @Test func hostMessages() {
        let ready = DesktopHostMessage.read(#"{"type":"ready","id":"s","mode":"video","modes":["video","pictures"],"width":1920,"height":1200,"encoder":"vtenc","input":true,"idleMs":1,"quality":"sharp","path":"channel","unlocked":true,"sourceWidth":2880,"sourceHeight":1800,"display":2}"#)
        #expect(ready == .ready(DesktopReady(mode: .video, modes: [.video, .pictures], width: 1920, height: 1200, encoder: "vtenc", input: true,
                                             quality: .sharp, path: "channel", unlocked: true, sourceWidth: 2880, sourceHeight: 1800, source: .display(2))))
        #expect(DesktopHostMessage.read(#"{"type":"mode","mode":"pictures","reason":"frames too large for the path"}"#) == .mode(.pictures, reason: "frames too large for the path"))
        #expect(DesktopHostMessage.read(#"{"type":"source","window":7,"width":800,"height":600,"sourceWidth":800,"sourceHeight":600,"reason":"resized"}"#)
            == .source(.window(7), width: 800, height: 600, sourceWidth: 800, sourceHeight: 600, reason: "resized"))
        #expect(DesktopHostMessage.read(#"{"type":"stats","fps":29,"kbps":1500,"delayMs":null,"held":0,"targetKbps":2000}"#) == .stats(fps: 29, kbps: 1500, delayMs: nil, held: 0, targetKbps: 2000))
        #expect(DesktopHostMessage.read(#"{"type":"closed","reason":"idle"}"#) == .closed("idle"))
        #expect(DesktopHostMessage.read(#"{"type":"error","error":"boom"}"#) == .error("boom"))
        let sources = DesktopHostMessage.read(#"{"type":"sources","displays":[{"id":1,"name":"Built-in","width":1512,"height":982,"pixelWidth":3024,"pixelHeight":1964,"main":true}],"windows":[{"id":5,"app":"Safari","title":"x","width":800,"height":600,"onScreen":true}],"windowsNeed":"screen"}"#)
        guard case .sources(let list)? = sources else { Issue.record("no sources"); return }
        #expect(list.displays.first?.pixelWidth == 3024 && list.windows?.first?.app == "Safari" && list.windowsNeed == "screen")
        #expect(DesktopHostMessage.read(#"{"type":"nope"}"#) == nil && DesktopHostMessage.read("not json") == nil)
    }

    @Test func viewerMessages() throws {
        func object(_ m: DesktopViewerMessage) throws -> NSDictionary {
            try #require(try JSONSerialization.jsonObject(with: Data(m.json.utf8)) as? NSDictionary)
        }
        #expect(try object(.ack(num: 7, bytes: 1200)) == ["type": "ack", "num": 7, "bytes": 1200])
        #expect(try object(.pointer(x: 1.4, y: 0.25, buttons: 2)) == ["type": "pointer", "x": 1, "y": 0.25, "buttons": 2])
        #expect(try object(.key(code: "KeyA", key: "a", down: true)) == ["type": "key", "code": "KeyA", "key": "a", "down": true])
        #expect(try object(.source(.window(3))) == ["type": "source", "window": 3])
        #expect(try object(.source(.display(1))) == ["type": "source", "display": 1])
        #expect(try object(.bye) == ["type": "bye"])
        #expect(DesktopViewerMessage.lock.isInput && !DesktopViewerMessage.ack(num: 1, bytes: 1).isInput)
    }

    @Test func aPasteIsCutAtTheHostsLimit() {
        #expect(DesktopText.clip("hello").cut == false)
        let long = String(repeating: "字", count: 2100)
        let c = DesktopText.clip(long)
        #expect(c.cut && c.text.unicodeScalars.count == 2000)
    }
}

struct DesktopVideoTests {
    static let sps: [UInt8] = [0x67, 0x42, 0xC0, 0x1F, 0xAB, 0xCD]
    static let pps: [UInt8] = [0x68, 0xCE, 0x3C, 0x80]
    static let idr: [UInt8] = [0x65, 0x88, 0x84, 0x00, 0x21]
    static let slice: [UInt8] = [0x41, 0x9A, 0x02]

    @Test func splitsAnnexB() {
        // A 4-byte start code, a 3-byte one, an access unit delimiter, and zero bytes trailing a unit.
        let stream = Data([0, 0, 0, 1, 0x09, 0xF0, 0, 0, 0, 1] + Self.sps + [0, 0, 1] + Self.pps + [0, 0] + [0, 0, 0, 1] + Self.idr)
        let units = AnnexB.units(stream)
        #expect(units.map { [UInt8]($0) } == [[0x09, 0xF0], Self.sps, Self.pps, Self.idr])
        #expect(units.map(AnnexB.type) == [9, 7, 8, 5])
        #expect(AnnexB.units(Data([1, 2, 3])).isEmpty)
    }

    @Test func aKeyframeBecomesAVCC() {
        let stream = Data([0, 0, 0, 1] + Self.sps + [0, 0, 0, 1] + Self.pps + [0, 0, 0, 1, 0x06, 0x05] + [0, 0, 0, 1] + Self.idr)
        let unit = H264AccessUnit(annexB: stream)
        #expect(unit.isKeyframe && unit.sps.map { [UInt8]($0) } == Self.sps && unit.pps.map { [UInt8]($0) } == Self.pps)
        // The SEI and the slice, each after its length; the parameter sets left out.
        #expect([UInt8](unit.avcc) == [0, 0, 0, 2, 0x06, 0x05, 0, 0, 0, 5] + Self.idr)
        #expect(unit.unitCount == 2)
        #expect(unit.codec == "avc1.42C01F" && unit.profile == "Baseline")
    }

    @Test func aDeltaFrameHasNoParameterSets() {
        let unit = H264AccessUnit(annexB: Data([0, 0, 1] + Self.slice))
        #expect(!unit.isKeyframe && unit.sps == nil && unit.codec == nil)
        #expect([UInt8](unit.avcc) == [0, 0, 0, 3] + Self.slice)
    }

    @Test func whenTheDecoderIsSetUpAgain() {
        var t = H264FormatTracker()
        let key = H264AccessUnit(annexB: Data([0, 0, 1] + Self.sps + [0, 0, 1] + Self.pps + [0, 0, 1] + Self.idr))
        let delta = H264AccessUnit(annexB: Data([0, 0, 1] + Self.slice))
        let bigger = H264AccessUnit(annexB: Data([0, 0, 1, 0x67, 0x64, 0x0C, 0x33, 0x01] + [0, 0, 1] + Self.pps + [0, 0, 1] + Self.idr))
        var seen: [Bool] = []
        seen.append(t.needsNewFormat(key, force: false))
        seen.append(t.needsNewFormat(key, force: false))
        // A unit without parameter sets never does; a source switch does with the same ones.
        seen.append(t.needsNewFormat(delta, force: true))
        seen.append(t.needsNewFormat(key, force: true))
        seen.append(t.needsNewFormat(bigger, force: false))
        t.reset()
        seen.append(t.needsNewFormat(bigger, force: false))
        #expect(seen == [true, false, false, true, true, true])
        #expect(bigger.codec == "avc1.640C33" && bigger.profile == "High")
    }
}

struct DesktopInputTests {
    @Test func charactersAsUSKeys() {
        #expect(DesktopKeys.stroke("a") == .init(code: "KeyA", shift: false))
        #expect(DesktopKeys.stroke("Q") == .init(code: "KeyQ", shift: true))
        #expect(DesktopKeys.stroke("7") == .init(code: "Digit7", shift: false))
        #expect(DesktopKeys.stroke("&") == .init(code: "Digit7", shift: true))
        #expect(DesktopKeys.stroke(" ") == .init(code: "Space", shift: false))
        #expect(DesktopKeys.stroke("?") == .init(code: "Slash", shift: true))
        #expect(DesktopKeys.stroke("é") == nil && DesktopKeys.stroke("中") == nil && DesktopKeys.stroke("👍") == nil)
    }

    @Test func typingWithStickyModifiers() {
        #expect(DesktopTyping.messages(for: "c", modifiers: [.ctrl]) == [
            .key(code: "ControlLeft", key: "", down: true), .key(code: "KeyC", key: "c", down: true),
            .key(code: "KeyC", key: "c", down: false), .key(code: "ControlLeft", key: "", down: false),
        ])
        // Shift is added for a capital, and the modifiers apply to the first key only.
        let m = DesktopTyping.messages(for: "Ab", modifiers: [.alt])
        #expect(m.prefix(6) == [.key(code: "AltLeft", key: "", down: true), .key(code: "ShiftLeft", key: "", down: true),
                                .key(code: "KeyA", key: "A", down: true), .key(code: "KeyA", key: "A", down: false),
                                .key(code: "ShiftLeft", key: "", down: false), .key(code: "AltLeft", key: "", down: false)])
        #expect(Array(m.suffix(2)) == [.key(code: "KeyB", key: "b", down: true), .key(code: "KeyB", key: "b", down: false)])
    }

    @Test func otherScriptsGoAsText() {
        #expect(DesktopTyping.messages(for: "你好") == [.text("你好")])
        #expect(DesktopTyping.messages(for: "é1\n") == [.text("é"), .key(code: "Digit1", key: "1", down: true), .key(code: "Digit1", key: "1", down: false),
                                                        .key(code: "Enter", key: "", down: true), .key(code: "Enter", key: "", down: false)])
    }

    @Test func combosAndHardwareKeys() {
        #expect(DesktopKeys.combos.map(\.id) == ["cad", "super", "alttab", "esc", "print", "taskmgr"])
        #expect(DesktopKeys.combo(["ControlLeft", "AltLeft", "Delete"]).map(\.json).count == 6)
        #expect(DesktopKeys.combo(["AltLeft", "Tab"]).last == .key(code: "AltLeft", key: "", down: false))
        #expect(DesktopKeys.code(hidUsage: 0x04) == "KeyA" && DesktopKeys.code(hidUsage: 0x1D) == "KeyZ")
        #expect(DesktopKeys.code(hidUsage: 0x1E) == "Digit1" && DesktopKeys.code(hidUsage: 0x27) == "Digit0")
        #expect(DesktopKeys.code(hidUsage: 0x3A) == "F1" && DesktopKeys.code(hidUsage: 0x45) == "F12" && DesktopKeys.code(hidUsage: 0x68) == "F13")
        #expect(DesktopKeys.code(hidUsage: 0x52) == "ArrowUp" && DesktopKeys.code(hidUsage: 0xE3) == "MetaLeft" && DesktopKeys.code(hidUsage: 0x62) == "Numpad0")
        #expect(DesktopKeys.code(hidUsage: 0x99) == nil)
        #expect(DesktopKeys.mapMeta("MetaLeft", metaAsCtrl: true) == "ControlLeft" && DesktopKeys.mapMeta("MetaLeft", metaAsCtrl: false) == "MetaLeft")
    }

    @Test func pointerAndWheel() {
        #expect(DesktopPointer.click(x: 1.2, y: 0.5, button: DesktopPointer.right) == [
            .pointer(x: 1, y: 0.5, buttons: 0), .pointer(x: 1, y: 0.5, buttons: 2), .pointer(x: 1, y: 0.5, buttons: 0),
        ])
        // Fingers moving up scroll down, as content follows a finger.
        #expect(DesktopPointer.wheel(dx: 0, dy: -10) == .wheel(dx: 0, dy: 20))
        #expect(DesktopPointer.twoFingerScrolls(mode: .trackpad, zoomed: true))
        #expect(DesktopPointer.twoFingerScrolls(mode: .touch, zoomed: false))
        #expect(!DesktopPointer.twoFingerScrolls(mode: .touch, zoomed: true))
    }

    @Test func theTrackpadCursor() {
        var c = DesktopCursor()
        c.move(dx: 2, dy: 0, size: (400, 200))
        let slow = c.x - 0.5
        #expect(slow > 0 && slow < 0.01)
        var fast = DesktopCursor()
        fast.move(dx: 40, dy: 0, size: (400, 200))
        // A quick stroke goes further than its share of the picture.
        #expect(fast.x - 0.5 > 0.1)
        fast.move(dx: -5000, dy: 5000, size: (400, 200))
        #expect(fast.x == 0 && fast.y == 1)
    }

    @Test func aSecondTapLandsOnTheFirst() {
        var s = DesktopTapSnap()
        let a = s.place(x: 0.2, y: 0.3, px: 100, py: 100, at: 10)
        #expect(a == (0.2, 0.3))
        let b = s.place(x: 0.21, y: 0.31, px: 110, py: 104, at: 10.3)
        #expect(b == (0.2, 0.3))
        let far = s.place(x: 0.5, y: 0.5, px: 300, py: 300, at: 10.4)
        #expect(far == (0.5, 0.5))
        let late = s.place(x: 0.51, y: 0.5, px: 302, py: 300, at: 12)
        #expect(late == (0.51, 0.5))
    }
}
