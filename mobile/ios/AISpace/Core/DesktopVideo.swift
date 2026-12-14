import Foundation

/// H.264 as the host sends it: one access unit per frame in Annex B (start codes before each NAL
/// unit), SPS and PPS before every IDR, constrained baseline or constrained high without B-frames
/// (docs/desktop.md#two-modes). VideoToolbox takes AVCC instead: each NAL unit after a 4-byte
/// big-endian length, and the parameter sets apart, in the format description. This is that
/// conversion, without the frameworks, so it is tested on its own.
enum AnnexB {
    /// The NAL units of a stream, without their start codes (3 or 4 bytes) and the zero bytes
    /// that may trail a unit before the next start code.
    static func units(_ data: Data) -> [Data] {
        let b = [UInt8](data)
        var starts: [(code: Int, body: Int)] = []
        var i = 0
        while i + 2 < b.count {
            if b[i] == 0, b[i + 1] == 0, b[i + 2] == 1 {
                starts.append((i, i + 3))
                i += 3
            } else {
                i += 1
            }
        }
        var out: [Data] = []
        for (n, s) in starts.enumerated() {
            var end = n + 1 < starts.count ? starts[n + 1].code : b.count
            // A 4-byte start code leaves its first zero here, and trailing_zero_8bits may follow a unit.
            while end > s.body, b[end - 1] == 0 { end -= 1 }
            if end > s.body { out.append(Data(b[s.body..<end])) }
        }
        return out
    }

    /// nal_unit_type: 1 a slice, 5 an IDR slice, 6 SEI, 7 SPS, 8 PPS, 9 an access unit delimiter.
    static func type(_ unit: Data) -> UInt8 { unit.first.map { $0 & 0x1F } ?? 0 }
}

/// One access unit, ready for VideoToolbox: its parameter sets (when it carries them), whether it
/// starts a picture on its own, and the rest as an AVCC sample.
struct H264AccessUnit: Equatable {
    var sps: Data?
    var pps: Data?
    /// An IDR slice is in it: decoding can start here.
    var isKeyframe: Bool
    /// The slices and SEI, each after its 4-byte length; parameter sets and delimiters left out.
    var avcc: Data
    var unitCount: Int

    init(annexB data: Data) {
        var sps: Data?, pps: Data?, key = false, avcc = Data(), count = 0
        for unit in AnnexB.units(data) {
            switch AnnexB.type(unit) {
            case 7: sps = unit
            case 8: pps = unit
            case 9: continue
            default:
                if AnnexB.type(unit) == 5 { key = true }
                let n = UInt32(unit.count)
                avcc.append(contentsOf: [UInt8(n >> 24 & 0xFF), UInt8(n >> 16 & 0xFF), UInt8(n >> 8 & 0xFF), UInt8(n & 0xFF)])
                avcc.append(unit)
                count += 1
            }
        }
        self.sps = sps
        self.pps = pps
        isKeyframe = key
        self.avcc = avcc
        unitCount = count
    }

    /// The codec string (`avc1.PPCCLL`) read from the SPS, as the web viewer configures its decoder.
    var codec: String? {
        guard let sps, sps.count >= 4 else { return nil }
        let b = [UInt8](sps)
        return "avc1." + b[1...3].map { String(format: "%02X", $0) }.joined()
    }

    /// The profile's name, for the connection info.
    var profile: String? {
        guard let sps, sps.count >= 2 else { return nil }
        switch [UInt8](sps)[1] {
        case 66: return "Baseline"
        case 77: return "Main"
        case 100: return "High"
        default: return nil
        }
    }
}

/// When the decoder must be set up afresh: on the first keyframe, when the parameter sets change
/// (a new size, a new profile), and on the keyframe after a source switch even with the same ones.
struct H264FormatTracker: Equatable {
    private(set) var sps: Data?
    private(set) var pps: Data?

    /// Whether this unit needs a new decoder; a unit without parameter sets never does.
    mutating func needsNewFormat(_ unit: H264AccessUnit, force: Bool) -> Bool {
        guard let s = unit.sps, let p = unit.pps else { return false }
        defer { sps = s; pps = p }
        return force || s != sps || p != pps
    }

    mutating func reset() {
        sps = nil
        pps = nil
    }
}

/// The largest picture the viewer takes from a host: a JPEG whose header says more, or an SPS
/// that sets up a larger video, is refused before anything that size is decoded. 8K is 33 MP.
enum DesktopPictureLimit {
    static let maxSide = 16_384
    static let maxPixels = 64 << 20

    static func allows(width: Int, height: Int) -> Bool {
        width > 0 && height > 0 && width <= maxSide && height <= maxSide && width * height <= maxPixels
    }
}
