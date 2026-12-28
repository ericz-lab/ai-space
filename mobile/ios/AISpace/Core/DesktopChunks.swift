import Foundation

/// Puts the frames of the direct path back together (src/space/desktop/protocol.ts `Reassembler`,
/// docs/desktop.md#the-udp-path): a chunk is 4 bytes frame number, 2 bytes chunk index, 2 bytes chunk
/// count, then that part of the frame; big-endian. Chunks come in order but may be missing: a chunk of a
/// later frame abandons the one being built, and `lost` says how many frames never arrived whole.
struct DesktopChunks {
    static let headerBytes = 8
    private var num: UInt32?
    private var parts: [Data?] = []
    private var got = 0
    /// The last frame number completed or abandoned.
    private var last: UInt32 = 0

    mutating func push(_ chunk: Data) -> (frame: Data?, lost: Int) {
        guard chunk.count >= Self.headerBytes else { return (nil, 0) }
        let b = [UInt8](chunk.prefix(Self.headerBytes))
        let n = UInt32(b[0]) << 24 | UInt32(b[1]) << 16 | UInt32(b[2]) << 8 | UInt32(b[3])
        let index = Int(b[4]) << 8 | Int(b[5]), count = Int(b[6]) << 8 | Int(b[7])
        guard n > last, count > 0, index < count else { return (nil, 0) }
        var lost = 0
        if n != num {
            lost = Int(n - last) - 1
            num = n
            parts = Array(repeating: nil, count: count)
            got = 0
        }
        guard count == parts.count, parts[index] == nil else { return (nil, lost) }
        parts[index] = chunk.dropFirst(Self.headerBytes)
        got += 1
        guard got == count else { return (nil, lost) }
        last = n
        num = nil
        var frame = Data()
        for p in parts { if let p { frame.append(p) } }
        parts = []
        return (frame, lost)
    }
}
