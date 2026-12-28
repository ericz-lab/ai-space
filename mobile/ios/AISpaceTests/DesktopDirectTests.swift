import Foundation
import Testing
#if canImport(AISpace)
@testable import AISpace
#endif

@MainActor
final class ScriptedDirectPath: DesktopDirectPath {
    var onOffer: (String) -> Void = { _ in }
    var onChunk: (Data) -> Void = { _ in }
    var offer: DesktopDirectOffer?
    var answer: String?
    var open = false
    var acks: [String] = []
    var inputs: [String] = []
    var closed = false
    func start(_ offer: DesktopDirectOffer) { self.offer = offer }
    func accept(answer: String) { self.answer = answer }
    func acknowledge(_ text: String) -> Bool { if open { acks.append(text) }; return open }
    func input(_ text: String) -> Bool { if open { inputs.append(text) }; return open }
    func close() { closed = true; open = false }
}

/// The direct path of a session and the keys that travel together (docs/desktop.md#the-udp-path).
@MainActor
struct DesktopDirectTests {
    static let ready = #"{"type":"ready","id":"s1","mode":"video","modes":["video","pictures"],"width":1280,"height":800,"encoder":"x264enc","input":true,"path":"channel","keys":true,"udp":{"iceServers":[{"urls":"stun:hub:3478"}],"input":true}}"#

    static func chunk(_ num: UInt32, _ i: Int, _ n: Int, _ d: Data) -> Data {
        Data([UInt8(num >> 24), UInt8(num >> 16 & 255), UInt8(num >> 8 & 255), UInt8(num & 255), UInt8(i >> 8), UInt8(i & 255), UInt8(n >> 8), UInt8(n & 255)]) + d
    }

    final class Clock { var t = 100.0 }

    func until(_ ok: () -> Bool) async { for _ in 0..<200 where !ok() { try? await Task.sleep(nanoseconds: 2_000_000) } }

    @Test func chunksComeTogetherAndAGapIsCounted() {
        var c = DesktopChunks()
        #expect(c.push(Self.chunk(1, 0, 2, Data([1, 2]))).frame == nil)
        #expect(c.push(Self.chunk(1, 1, 2, Data([3]))).frame == Data([1, 2, 3]))
        #expect(c.push(Self.chunk(2, 0, 2, Data([9]))).frame == nil)
        let next = c.push(Self.chunk(4, 0, 1, Data([4])))
        #expect(next.frame == Data([4]) && next.lost == 2)
        #expect(c.push(Self.chunk(3, 0, 1, Data([3]))).frame == nil)
        #expect(c.push(Data([1])).frame == nil)
    }

    @Test func aPressAndItsReleaseAreOneMessage() async {
        let socket = ScriptedDesktopSocket(), sink = ScriptedSink()
        let s = DesktopSession(id: "s1", socket: socket, sink: sink, viewOnly: false)
        s.start()
        socket.host(Self.ready)
        await until { s.usable }
        s.send(DesktopTyping.messages(for: "5"))
        #expect(socket.messages("key").isEmpty)
        let keys = socket.messages("keys").first?["keys"] as? [[String: Any]]
        #expect(keys?.map { $0["code"] as? String } == ["Digit5", "Digit5"])
        #expect(keys?.map { $0["down"] as? Bool } == [true, false])
        s.close()
    }

    @Test func framesAndInputMoveToTheDirectPathAndBack() async {
        let socket = ScriptedDesktopSocket(), sink = ScriptedSink(), path = ScriptedDirectPath(), clock = Clock()
        let s = DesktopSession(id: "s1", socket: socket, sink: sink, viewOnly: false, direct: { path }, clock: { clock.t })
        s.start()
        socket.host(Self.ready)
        await until { path.offer != nil }
        #expect(path.offer == DesktopDirectOffer(stun: ["stun:hub:3478"], input: true))
        path.onOffer("v=0 mine")
        #expect(socket.messages("rtc").first?["sdp"] as? String == "v=0 mine")
        socket.host(#"{"type":"rtc","sdp":"v=0 host"}"#)
        await until { path.answer != nil }
        #expect(path.answer == "v=0 host")

        // A key just went on the socket: input stays there until it has surely arrived.
        s.send(DesktopKeys.press("Enter"))
        path.open = true
        socket.host(#"{"type":"via","via":"udp"}"#)
        await until { s.info.direct }
        s.send(DesktopKeys.press("Tab"))
        #expect(path.inputs.isEmpty && socket.messages("keys").count == 2)
        clock.t += 2
        s.send(DesktopKeys.press("Tab"))
        #expect(path.inputs.count == 1 && socket.messages("keys").count == 2)

        let key = DesktopFrame(kind: DesktopFrame.video, key: true, num: 7, time: 0, payload: DesktopStoreTests.keyframe).encoded()
        path.onChunk(Self.chunk(7, 0, 1, key))
        #expect(sink.units.count == 1 && path.acks.count == 1 && socket.messages("ack").isEmpty)
        // One that was still on its way on the socket is not shown.
        socket.host(.data(DesktopFrame(kind: DesktopFrame.video, key: true, num: 6, time: 0, payload: DesktopStoreTests.keyframe).encoded()))
        // A lost frame asks for a keyframe.
        path.onChunk(Self.chunk(9, 0, 1, DesktopFrame(kind: DesktopFrame.video, key: false, num: 9, time: 0, payload: DesktopStoreTests.delta).encoded()))
        #expect(sink.units.count == 1 && socket.messages("keyframe").count == 1)
        // The keyframe itself was lost: a second later it is asked for again, once.
        clock.t += 1.5
        for n in UInt32(10)...11 { path.onChunk(Self.chunk(n, 0, 1, DesktopFrame(kind: DesktopFrame.video, key: false, num: n, time: 0, payload: DesktopStoreTests.delta).encoded())) }
        #expect(socket.messages("keyframe").count == 2)

        socket.host(#"{"type":"via","via":"ws","reason":"udp: stalled"}"#)
        await until { !s.info.direct }
        #expect(path.closed)
        s.send(DesktopKeys.press("Tab"))
        #expect(socket.messages("keys").count == 3)
        s.close()
    }
}
