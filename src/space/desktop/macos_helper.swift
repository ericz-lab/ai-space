// The desktop's host helper on macOS (docs/desktop.md#shape): one process per session that owns the
// capture, the encoders and input injection. The counterpart of linux_helper.py, with the same record
// stream and stdin lines.
//
// Capture: ScreenCaptureKit (`SCStream` of the main display, cursor drawn into the picture, BGRA,
// scaled to at most --max-width). SCK delivers a frame only when the screen changes, so a still screen
// sends nothing. Video: VideoToolbox H.264 (constrained baseline, no frame reordering, real time, one
// keyframe at the start and then only on request), its AVCC samples rewritten as Annex B access units
// with SPS and PPS in front of every keyframe. Pictures: JPEG through ImageIO at most 5 per second.
// Input: CGEvent posted at the HID tap.
//
// stdout: records of 1 byte kind, 4 bytes big-endian length, payload.
//   kind 1, frame: 1 byte branch (1 video, 2 pictures), 1 byte flags (bit 0 keyframe), 8 bytes capture
//           time in milliseconds (float64, big-endian), the encoded data
//   kind 2, event: JSON ({"type":"ready",...}, {"type":"mode",...}, {"type":"error","error":...},
//           {"type":"closed","reason":...})
// stdin: JSON lines: pointer {x,y,buttons}, wheel {dx,dy}, key {code,key,down}, text {text},
//   mode {mode}, bitrate {kbps}, hold, go, keyframe, quit.
//
// Flags: --token-file (accepted, unused), --mode video|pictures, --encoder (ignored), --max-width N,
// --fps N, --bitrate KBPS, --view-only; --test-pattern (synthetic frames instead of the screen, no
// permission needed, no input injected); --probe (one JSON line with the permission answers, no
// prompts); --request-permissions (ask macOS for what is missing, then exit).
//
// Built by macos.ts with `swiftc -O -swift-version 5` on first use; nothing but records goes to stdout.

import AppKit
import ApplicationServices
import CoreGraphics
import CoreMedia
import CoreVideo
import Foundation
import ImageIO
import ScreenCaptureKit
import VideoToolbox

// MARK: - output

let outLock = NSLock()

func writeAll(_ fd: Int32, _ bytes: UnsafeRawBufferPointer) -> Bool {
  var off = 0
  while off < bytes.count {
    let n = write(fd, bytes.baseAddress! + off, bytes.count - off)
    if n < 0 {
      if errno == EINTR { continue }
      return false
    }
    off += n
  }
  return true
}

func record(_ kind: UInt8, _ payload: Data) {
  var buf = Data(capacity: payload.count + 5)
  buf.append(kind)
  var len = UInt32(payload.count).bigEndian
  withUnsafeBytes(of: &len) { buf.append(contentsOf: $0) }
  buf.append(payload)
  outLock.lock()
  let ok = buf.withUnsafeBytes { writeAll(1, $0) }
  outLock.unlock()
  // The reader is gone (ai-space ended the session or died): nothing left to do.
  if !ok { exit(0) }
}

func event(_ obj: [String: Any]) {
  guard let data = try? JSONSerialization.data(withJSONObject: obj, options: []) else { return }
  record(2, data)
}

func frameRecord(branch: UInt8, key: Bool, timeMs: Double, data: Data) {
  var p = Data(capacity: data.count + 10)
  p.append(branch)
  p.append(key ? 1 : 0)
  var t = timeMs.bitPattern.bigEndian
  withUnsafeBytes(of: &t) { p.append(contentsOf: $0) }
  p.append(data)
  record(1, p)
}

func diag(_ s: String) {
  FileHandle.standardError.write(("macos_helper: " + s + "\n").data(using: .utf8)!)
}

let finishLock = NSLock()
var finishing = false
var releaseInput: (() -> Void)?

/// Ends the process: an `error` event first when there is one, held keys and buttons released.
func finish(_ code: Int32, error: String? = nil) -> Never {
  finishLock.lock()
  if finishing {
    finishLock.unlock()
    // Another thread is already ending the process.
    while true { sleep(1) }
  }
  finishing = true
  finishLock.unlock()
  releaseInput?()
  if let error { event(["type": "error", "error": error]) }
  exit(code)
}

// MARK: - arguments

struct Options {
  var mode = "video"
  var maxWidth = 1920
  var fps = 30
  var bitrateKbps = 8000
  var viewOnly = false
  var testPattern = false
  var probe = false
  var requestPermissions = false
}

func parseArgs() -> Options {
  var o = Options()
  var args = Array(CommandLine.arguments.dropFirst())
  func value(_ name: String) -> String {
    guard !args.isEmpty else { finish(2, error: "\(name) needs a value") }
    return args.removeFirst()
  }
  func int(_ name: String, _ lo: Int, _ hi: Int) -> Int {
    let v = value(name)
    guard let n = Int(v), n >= lo, n <= hi else { finish(2, error: "bad \(name): \(v)") }
    return n
  }
  while !args.isEmpty {
    let a = args.removeFirst()
    switch a {
    case "--token-file", "--encoder": _ = value(a)
    case "--mode":
      let m = value(a)
      guard m == "video" || m == "pictures" else { finish(2, error: "bad --mode: \(m)") }
      o.mode = m
    case "--max-width": o.maxWidth = int(a, 64, 16384)
    case "--fps": o.fps = int(a, 1, 120)
    case "--bitrate": o.bitrateKbps = int(a, 50, 200_000)
    case "--view-only": o.viewOnly = true
    case "--test-pattern": o.testPattern = true
    case "--probe": o.probe = true
    case "--request-permissions": o.requestPermissions = true
    default: diag("unknown argument \(a) ignored")
    }
  }
  return o
}

/// The picture's size: at most `maxWidth` wide, the aspect kept, both even.
func scaled(_ w: Int, _ h: Int, _ maxWidth: Int) -> (Int, Int) {
  if w <= maxWidth { return (w - w % 2, h - h % 2) }
  let nh = Int((Double(h) * Double(maxWidth) / Double(w)).rounded())
  return (maxWidth - maxWidth % 2, max(2, nh - nh % 2))
}

func mainDisplayPixels() -> (Int, Int) {
  let id = CGMainDisplayID()
  if let m = CGDisplayCopyDisplayMode(id) { return (m.pixelWidth, m.pixelHeight) }
  return (CGDisplayPixelsWide(id), CGDisplayPixelsHigh(id))
}

func inputAllowed() -> Bool { CGPreflightPostEventAccess() || AXIsProcessTrusted() }

// MARK: - encoders

let startCode: [UInt8] = [0, 0, 0, 1]

/// One AVCC sample from VideoToolbox as an Annex B access unit; SPS and PPS in front of a keyframe.
func annexB(_ sb: CMSampleBuffer) -> (Data, Bool)? {
  guard let block = CMSampleBufferGetDataBuffer(sb) else { return nil }
  var key = true
  if let atts = CMSampleBufferGetSampleAttachmentsArray(sb, createIfNecessary: false) as? [[CFString: Any]],
    let a = atts.first, let notSync = a[kCMSampleAttachmentKey_NotSync] as? Bool, notSync
  {
    key = false
  }
  var out = Data()
  var headerLen: Int32 = 4
  if let fmt = CMSampleBufferGetFormatDescription(sb) {
    var count = 0
    CMVideoFormatDescriptionGetH264ParameterSetAtIndex(
      fmt, parameterSetIndex: 0, parameterSetPointerOut: nil, parameterSetSizeOut: nil, parameterSetCountOut: &count,
      nalUnitHeaderLengthOut: &headerLen)
    if key {
      for i in 0..<count {
        var p: UnsafePointer<UInt8>?
        var size = 0
        let st = CMVideoFormatDescriptionGetH264ParameterSetAtIndex(
          fmt, parameterSetIndex: i, parameterSetPointerOut: &p, parameterSetSizeOut: &size, parameterSetCountOut: nil,
          nalUnitHeaderLengthOut: nil)
        if st == noErr, let p {
          out.append(contentsOf: startCode)
          out.append(p, count: size)
        }
      }
    }
  }
  let total = CMBlockBufferGetDataLength(block)
  var raw = [UInt8](repeating: 0, count: total)
  guard CMBlockBufferCopyDataBytes(block, atOffset: 0, dataLength: total, destination: &raw) == noErr else { return nil }
  let hl = Int(headerLen)
  var i = 0
  while i + hl <= total {
    var len = 0
    for k in 0..<hl { len = (len << 8) | Int(raw[i + k]) }
    i += hl
    guard len > 0, i + len <= total else { break }
    out.append(contentsOf: startCode)
    out.append(contentsOf: raw[i..<(i + len)])
    i += len
  }
  return out.isEmpty ? nil : (out, key)
}

final class VideoEncoder {
  private var session: VTCompressionSession?
  let width: Int
  let height: Int

  init?(width: Int, height: Int, fps: Int, bitrateKbps: Int) {
    self.width = width
    self.height = height
    let source: [CFString: Any] = [
      kCVPixelBufferPixelFormatTypeKey: kCVPixelFormatType_32BGRA,
      kCVPixelBufferWidthKey: width,
      kCVPixelBufferHeightKey: height,
    ]
    // The low-latency rate control (what real-time calls use) when this Mac has it, else the default one.
    for spec in [[kVTVideoEncoderSpecification_EnableLowLatencyRateControl: true] as CFDictionary, nil] {
      var s: VTCompressionSession?
      let st = VTCompressionSessionCreate(
        allocator: nil, width: Int32(width), height: Int32(height), codecType: kCMVideoCodecType_H264,
        encoderSpecification: spec, imageBufferAttributes: source as CFDictionary, compressedDataAllocator: nil,
        outputCallback: nil, refcon: nil, compressionSessionOut: &s)
      if st == noErr, let s {
        session = s
        diag("videotoolbox session \(width)x\(height)\(spec == nil ? "" : ", low-latency rate control")")
        break
      }
      diag("VTCompressionSessionCreate failed (\(st))\(spec == nil ? "" : " with low-latency rate control")")
    }
    guard let s = session else { return nil }
    func set(_ key: CFString, _ value: CFTypeRef) -> OSStatus { VTSessionSetProperty(s, key: key, value: value) }
    _ = set(kVTCompressionPropertyKey_RealTime, kCFBooleanTrue)
    _ = set(kVTCompressionPropertyKey_AllowFrameReordering, kCFBooleanFalse)
    if set(kVTCompressionPropertyKey_ProfileLevel, kVTProfileLevel_H264_ConstrainedBaseline_AutoLevel) != noErr {
      _ = set(kVTCompressionPropertyKey_ProfileLevel, kVTProfileLevel_H264_Baseline_AutoLevel)
    }
    _ = set(kVTCompressionPropertyKey_MaxKeyFrameInterval, NSNumber(value: Int32.max))
    _ = set(kVTCompressionPropertyKey_MaxKeyFrameIntervalDuration, NSNumber(value: 1_000_000.0))
    _ = set(kVTCompressionPropertyKey_ExpectedFrameRate, NSNumber(value: fps))
    setBitrate(bitrateKbps)
    VTCompressionSessionPrepareToEncodeFrames(s)
  }

  func setBitrate(_ kbps: Int) {
    guard let s = session else { return }
    let bps = kbps * 1000
    VTSessionSetProperty(s, key: kVTCompressionPropertyKey_AverageBitRate, value: NSNumber(value: bps))
    // At most twice the average in any one second: room for a keyframe, no long bursts.
    let limits = [NSNumber(value: bps / 8 * 2), NSNumber(value: 1.0)] as CFArray
    VTSessionSetProperty(s, key: kVTCompressionPropertyKey_DataRateLimits, value: limits)
  }

  /// Encodes one picture; the access unit comes back on VideoToolbox's thread through `done`.
  func encode(_ pb: CVPixelBuffer, timeUs: Int64, forceKey: Bool, done: @escaping (Data, Bool, Double) -> Void) {
    guard let s = session else { return }
    let pts = CMTime(value: timeUs, timescale: 1_000_000)
    let props: CFDictionary? = forceKey ? [kVTEncodeFrameOptionKey_ForceKeyFrame: true] as CFDictionary : nil
    let st = VTCompressionSessionEncodeFrame(
      s, imageBuffer: pb, presentationTimeStamp: pts, duration: .invalid, frameProperties: props, infoFlagsOut: nil
    ) { status, flags, sb in
      if status != noErr {
        diag("encode failed (\(status))")
        return
      }
      if flags.contains(.frameDropped) { return }
      guard let sb, let (data, key) = annexB(sb) else { return }
      let t = CMSampleBufferGetPresentationTimeStamp(sb)
      done(data, key, t.isValid ? Double(t.value) / 1000.0 : Date().timeIntervalSince1970 * 1000)
    }
    if st != noErr { diag("VTCompressionSessionEncodeFrame: \(st)") }
  }

  func invalidate() {
    if let s = session { VTCompressionSessionInvalidate(s) }
    session = nil
  }
}

let srgb = CGColorSpace(name: CGColorSpace.sRGB) ?? CGColorSpaceCreateDeviceRGB()

func jpeg(_ pb: CVPixelBuffer, quality: Double = 0.7) -> Data? {
  CVPixelBufferLockBaseAddress(pb, .readOnly)
  defer { CVPixelBufferUnlockBaseAddress(pb, .readOnly) }
  guard let base = CVPixelBufferGetBaseAddress(pb) else { return nil }
  let info = CGImageAlphaInfo.noneSkipFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue
  guard
    let ctx = CGContext(
      data: base, width: CVPixelBufferGetWidth(pb), height: CVPixelBufferGetHeight(pb), bitsPerComponent: 8,
      bytesPerRow: CVPixelBufferGetBytesPerRow(pb), space: srgb, bitmapInfo: info),
    let image = ctx.makeImage()
  else { return nil }
  let out = NSMutableData()
  guard let dest = CGImageDestinationCreateWithData(out, "public.jpeg" as CFString, 1, nil) else { return nil }
  CGImageDestinationAddImage(dest, image, [kCGImageDestinationLossyCompressionQuality: quality] as CFDictionary)
  guard CGImageDestinationFinalize(dest) else { return nil }
  return out as Data
}

// MARK: - the session: frames in, records out

/// Everything here runs on `work`, one serial queue: captured frames, the test pattern's timer and
/// every control message, so the state needs no lock.
final class Pipeline {
  let work = DispatchQueue(label: "space.desktop.work")
  let width: Int
  let height: Int
  let fps: Int
  var encoder: VideoEncoder?
  var mode: String
  var held = false
  var forceKey = false
  var latest: CVPixelBuffer?
  var latestSeq = 0
  var emittedSeq = 0
  var lastEmit = 0.0
  var scheduled = false
  var lastPts: Int64 = 0
  /// Frames wait for the `ready` event.
  var started = false

  init(width: Int, height: Int, fps: Int, bitrateKbps: Int, mode: String) {
    self.width = width
    self.height = height
    self.fps = fps
    self.encoder = VideoEncoder(width: width, height: height, fps: fps, bitrateKbps: bitrateKbps)
    self.mode = (mode == "video" && encoder != nil) ? "video" : "pictures"
  }

  var modes: [String] { encoder != nil ? ["video", "pictures"] : ["pictures"] }

  /// A new picture of the screen. While held it is kept (the newest only) but not encoded.
  func submit(_ pb: CVPixelBuffer) {
    latest = pb
    latestSeq += 1
    tryEmit()
  }

  /// Encode the newest picture when it is new (or a keyframe is owed) and the rate allows; a picture
  /// that came too soon is sent when the rate allows, unless a newer one replaced it by then.
  func tryEmit() {
    guard started, !held, let pb = latest else { return }
    let video = mode == "video"
    guard latestSeq != emittedSeq || (video && forceKey) else { return }
    let gap = 1.0 / Double(video ? fps : min(fps, 5))
    let now = ProcessInfo.processInfo.systemUptime
    let wait = lastEmit + gap * 0.9 - now
    if wait > 0 {
      if !scheduled {
        scheduled = true
        work.asyncAfter(deadline: .now() + wait) { [self] in
          scheduled = false
          tryEmit()
        }
      }
      return
    }
    lastEmit = now
    emittedSeq = latestSeq
    if video, let enc = encoder {
      var us = Int64(Date().timeIntervalSince1970 * 1_000_000)
      if us <= lastPts { us = lastPts + 1 }
      lastPts = us
      let key = forceKey
      forceKey = false
      enc.encode(pb, timeUs: us, forceKey: key) { data, isKey, ms in
        frameRecord(branch: 1, key: isKey, timeMs: ms, data: data)
      }
    } else if let data = jpeg(pb) {
      frameRecord(branch: 2, key: true, timeMs: Date().timeIntervalSince1970 * 1000, data: data)
    }
  }

  func control(_ m: [String: Any]) {
    switch m["type"] as? String {
    case "hold":
      held = true
    case "go":
      held = false
      tryEmit()
    case "keyframe":
      forceKey = true
      tryEmit()
    case "mode":
      let want = m["mode"] as? String
      mode = (want == "video" && encoder != nil) ? "video" : "pictures"
      if mode == "video" { forceKey = true }
      // The screen as it is now, in the new mode, without waiting for it to change.
      emittedSeq = -1
      lastEmit = 0
      event(["type": "mode", "mode": mode])
      tryEmit()
    case "bitrate":
      if let k = (m["kbps"] as? NSNumber)?.intValue, k >= 50, k <= 200_000 { encoder?.setBitrate(k) }
    default:
      break
    }
  }
}

// MARK: - input

/// DOM KeyboardEvent.code → macOS virtual key code (HIToolbox Events.h, kVK_*).
let keycodes: [String: CGKeyCode] = [
  "KeyA": 0x00, "KeyS": 0x01, "KeyD": 0x02, "KeyF": 0x03, "KeyH": 0x04, "KeyG": 0x05, "KeyZ": 0x06, "KeyX": 0x07,
  "KeyC": 0x08, "KeyV": 0x09, "IntlBackslash": 0x0A, "KeyB": 0x0B, "KeyQ": 0x0C, "KeyW": 0x0D, "KeyE": 0x0E,
  "KeyR": 0x0F, "KeyY": 0x10, "KeyT": 0x11, "Digit1": 0x12, "Digit2": 0x13, "Digit3": 0x14, "Digit4": 0x15,
  "Digit6": 0x16, "Digit5": 0x17, "Equal": 0x18, "Digit9": 0x19, "Digit7": 0x1A, "Minus": 0x1B, "Digit8": 0x1C,
  "Digit0": 0x1D, "BracketRight": 0x1E, "KeyO": 0x1F, "KeyU": 0x20, "BracketLeft": 0x21, "KeyI": 0x22,
  "KeyP": 0x23, "Enter": 0x24, "KeyL": 0x25, "KeyJ": 0x26, "Quote": 0x27, "KeyK": 0x28, "Semicolon": 0x29,
  "Backslash": 0x2A, "Comma": 0x2B, "Slash": 0x2C, "KeyN": 0x2D, "KeyM": 0x2E, "Period": 0x2F, "Tab": 0x30,
  "Space": 0x31, "Backquote": 0x32, "Backspace": 0x33, "Escape": 0x35, "MetaRight": 0x36, "MetaLeft": 0x37,
  "ShiftLeft": 0x38, "CapsLock": 0x39, "AltLeft": 0x3A, "ControlLeft": 0x3B, "ShiftRight": 0x3C, "AltRight": 0x3D,
  "ControlRight": 0x3E, "Fn": 0x3F, "F17": 0x40, "NumpadDecimal": 0x41, "NumpadMultiply": 0x43, "NumpadAdd": 0x45,
  "NumLock": 0x47, "AudioVolumeUp": 0x48, "AudioVolumeDown": 0x49, "AudioVolumeMute": 0x4A, "NumpadDivide": 0x4B,
  "NumpadEnter": 0x4C, "NumpadSubtract": 0x4E, "F18": 0x4F, "F19": 0x50, "NumpadEqual": 0x51, "Numpad0": 0x52,
  "Numpad1": 0x53, "Numpad2": 0x54, "Numpad3": 0x55, "Numpad4": 0x56, "Numpad5": 0x57, "Numpad6": 0x58,
  "Numpad7": 0x59, "F20": 0x5A, "Numpad8": 0x5B, "Numpad9": 0x5C, "IntlYen": 0x5D, "IntlRo": 0x5E,
  "NumpadComma": 0x5F, "F5": 0x60, "F6": 0x61, "F7": 0x62, "F3": 0x63, "F8": 0x64, "F9": 0x65, "Lang2": 0x66,
  "F11": 0x67, "Lang1": 0x68, "F13": 0x69, "F16": 0x6A, "F14": 0x6B, "F10": 0x6D, "ContextMenu": 0x6E, "F12": 0x6F,
  "F15": 0x71, "Insert": 0x72, "Help": 0x72, "Home": 0x73, "PageUp": 0x74, "Delete": 0x75, "F4": 0x76, "End": 0x77,
  "F2": 0x78, "PageDown": 0x79, "F1": 0x7A, "ArrowLeft": 0x7B, "ArrowRight": 0x7C, "ArrowDown": 0x7D,
  "ArrowUp": 0x7E,
]

/// Modifier keys: the flag they hold and the device bit for their side (IOLLEvent.h NX_DEVICE*KEYMASK).
let modifierKeys: [String: (CGEventFlags, UInt64)] = [
  "ControlLeft": (.maskControl, 0x0001), "ShiftLeft": (.maskShift, 0x0002), "ShiftRight": (.maskShift, 0x0004),
  "MetaLeft": (.maskCommand, 0x0008), "MetaRight": (.maskCommand, 0x0010), "AltLeft": (.maskAlternate, 0x0020),
  "AltRight": (.maskAlternate, 0x0040), "ControlRight": (.maskControl, 0x2000), "Fn": (.maskSecondaryFn, 0),
]

/// Keys a Mac keyboard sends with the function flag (and the arrows also with the keypad flag).
let fnKeys: Set<String> = [
  "Home", "End", "PageUp", "PageDown", "Delete", "Insert", "Help", "F1", "F2", "F3", "F4", "F5", "F6", "F7", "F8",
  "F9", "F10", "F11", "F12", "F13", "F14", "F15", "F16", "F17", "F18", "F19", "F20",
]
let arrowKeys: Set<String> = ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"]

final class Input {
  let queue = DispatchQueue(label: "space.desktop.input")
  let source = CGEventSource(stateID: .hidSystemState)
  var buttons = 0
  var held: [String: (CGEventFlags, UInt64)] = [:]
  var capsLock = false
  var lastPoint = CGPoint.zero
  var clicks: [Int: (time: TimeInterval, point: CGPoint, count: Int)] = [:]

  var flags: CGEventFlags {
    var f = CGEventFlags(rawValue: 0x100)  // NX_NONCOALSESCEDMASK, as the hardware sends
    for (_, (flag, device)) in held { f.insert(flag); f.insert(CGEventFlags(rawValue: device)) }
    if capsLock { f.insert(.maskAlphaShift) }
    return f
  }

  func handle(_ m: [String: Any]) {
    switch m["type"] as? String {
    case "pointer": pointer(m)
    case "wheel": wheel(m)
    case "key": key(m)
    case "text": text(m["text"] as? String ?? "")
    default: break
    }
  }

  func point(_ m: [String: Any]) -> CGPoint {
    let b = CGDisplayBounds(CGMainDisplayID())
    let fx = min(max((m["x"] as? NSNumber)?.doubleValue ?? 0, 0), 1)
    let fy = min(max((m["y"] as? NSNumber)?.doubleValue ?? 0, 0), 1)
    return CGPoint(x: b.minX + min(fx * b.width, b.width - 1), y: b.minY + min(fy * b.height, b.height - 1))
  }

  // DOM buttons bits → CGMouseButton, and the event types of each.
  static let buttonBits: [(Int, CGMouseButton, CGEventType, CGEventType, CGEventType)] = [
    (1, .left, .leftMouseDown, .leftMouseUp, .leftMouseDragged),
    (2, .right, .rightMouseDown, .rightMouseUp, .rightMouseDragged),
    (4, .center, .otherMouseDown, .otherMouseUp, .otherMouseDragged),
  ]

  func post(_ e: CGEvent?) { e?.post(tap: .cghidEventTap) }

  func mouse(_ type: CGEventType, _ p: CGPoint, _ button: CGMouseButton, clickState: Int? = nil) {
    guard let e = CGEvent(mouseEventSource: source, mouseType: type, mouseCursorPosition: p, mouseButton: button) else { return }
    e.flags = flags
    if button == .center { e.setIntegerValueField(.mouseEventButtonNumber, value: 2) }
    if let c = clickState { e.setIntegerValueField(.mouseEventClickState, value: Int64(c)) }
    post(e)
  }

  func pointer(_ m: [String: Any]) {
    let p = point(m)
    let next = ((m["buttons"] as? NSNumber)?.intValue ?? 0) & 7
    if p != lastPoint || next == buttons {
      // A drag carries the button that is down (the first of left, right, middle).
      if let (_, b, _, _, drag) = Input.buttonBits.first(where: { buttons & $0.0 != 0 }) {
        mouse(drag, p, b)
      } else {
        mouse(.mouseMoved, p, .left)
      }
    }
    lastPoint = p
    for (bit, b, down, up, _) in Input.buttonBits where (next ^ buttons) & bit != 0 {
      if next & bit != 0 {
        let now = ProcessInfo.processInfo.systemUptime
        var count = 1
        if let c = clicks[bit], now - c.time <= NSEvent.doubleClickInterval, abs(c.point.x - p.x) <= 4, abs(c.point.y - p.y) <= 4 {
          count = c.count + 1
        }
        clicks[bit] = (now, p, count)
        mouse(down, p, b, clickState: count)
      } else {
        mouse(up, p, b, clickState: clicks[bit]?.count ?? 1)
      }
    }
    buttons = next
  }

  func wheel(_ m: [String: Any]) {
    // The browser's dy > 0 scrolls down; a CGEvent's wheel value > 0 scrolls up.
    let dy = Int32(max(-5000, min(5000, (m["dy"] as? NSNumber)?.doubleValue ?? 0)).rounded())
    let dx = Int32(max(-5000, min(5000, (m["dx"] as? NSNumber)?.doubleValue ?? 0)).rounded())
    if dx == 0 && dy == 0 { return }
    guard let e = CGEvent(scrollWheelEvent2Source: source, units: .pixel, wheelCount: 2, wheel1: -dy, wheel2: -dx, wheel3: 0) else { return }
    e.flags = flags
    post(e)
  }

  func key(_ m: [String: Any]) {
    let code = m["code"] as? String ?? ""
    let down = m["down"] as? Bool ?? false
    if let mod = modifierKeys[code], let kc = keycodes[code] {
      if down { held[code] = mod } else { held[code] = nil }
      let e = CGEvent(keyboardEventSource: source, virtualKey: kc, keyDown: down)
      e?.type = .flagsChanged
      e?.flags = flags
      post(e)
      return
    }
    if code == "CapsLock" {
      if down {
        capsLock.toggle()
        let e = CGEvent(keyboardEventSource: source, virtualKey: 0x39, keyDown: true)
        e?.type = .flagsChanged
        e?.flags = flags
        post(e)
      }
      return
    }
    if let kc = keycodes[code] {
      let e = CGEvent(keyboardEventSource: source, virtualKey: kc, keyDown: down)
      var f = flags
      if fnKeys.contains(code) { f.insert(.maskSecondaryFn) }
      if arrowKeys.contains(code) { f.formUnion([.maskSecondaryFn, .maskNumericPad]) }
      if code.hasPrefix("Numpad") { f.insert(.maskNumericPad) }
      e?.flags = f
      post(e)
      return
    }
    // A key this table does not know (another layout's): its character, if it is one.
    let k = m["key"] as? String ?? ""
    if k.count == 1 { unicode(k, down: down) }
  }

  func unicode(_ s: String, down: Bool) {
    let units = Array(s.utf16)
    guard let e = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: down) else { return }
    units.withUnsafeBufferPointer { e.keyboardSetUnicodeString(stringLength: units.count, unicodeString: $0.baseAddress) }
    e.flags = CGEventFlags(rawValue: 0x100)
    post(e)
  }

  func tap(_ kc: CGKeyCode) {
    for down in [true, false] {
      let e = CGEvent(keyboardEventSource: source, virtualKey: kc, keyDown: down)
      e?.flags = CGEventFlags(rawValue: 0x100)
      post(e)
    }
  }

  func text(_ s: String) {
    for ch in s.prefix(4096) {
      if ch == "\n" || ch == "\r\n" || ch == "\r" {
        tap(0x24)
      } else if ch == "\t" {
        tap(0x30)
      } else {
        unicode(String(ch), down: true)
        unicode(String(ch), down: false)
      }
      // Paced a little: a burst of synthetic keys can outrun the app that reads them.
      usleep(2000)
    }
  }

  /// Nothing stays pressed after the session.
  func releaseAll() {
    for (bit, b, _, up, _) in Input.buttonBits where buttons & bit != 0 { mouse(up, lastPoint, b) }
    buttons = 0
    for code in held.keys {
      held[code] = nil
      if let kc = keycodes[code] {
        let e = CGEvent(keyboardEventSource: source, virtualKey: kc, keyDown: false)
        e?.type = .flagsChanged
        e?.flags = flags
        post(e)
      }
    }
  }
}

// MARK: - sources

final class ScreenSource: NSObject, SCStreamOutput, SCStreamDelegate {
  let pipeline: Pipeline
  var stream: SCStream?

  init(pipeline: Pipeline) { self.pipeline = pipeline }

  func start(fps: Int, ready: @escaping () -> Void) {
    SCShareableContent.getExcludingDesktopWindows(false, onScreenWindowsOnly: true) { content, error in
      if let error { finish(2, error: "cannot list the screens: \(error.localizedDescription)") }
      let main = CGMainDisplayID()
      guard let displays = content?.displays, let display = displays.first(where: { $0.displayID == main }) ?? displays.first else {
        finish(2, error: "no display to capture")
      }
      let filter = SCContentFilter(display: display, excludingWindows: [])
      let cfg = SCStreamConfiguration()
      cfg.width = self.pipeline.width
      cfg.height = self.pipeline.height
      cfg.pixelFormat = kCVPixelFormatType_32BGRA
      cfg.colorSpaceName = CGColorSpace.sRGB
      cfg.showsCursor = true
      cfg.minimumFrameInterval = CMTime(value: 1, timescale: CMTimeScale(fps))
      cfg.queueDepth = 4
      let stream = SCStream(filter: filter, configuration: cfg, delegate: self)
      do {
        try stream.addStreamOutput(self, type: .screen, sampleHandlerQueue: self.pipeline.work)
      } catch {
        finish(2, error: "cannot read the screen: \(error.localizedDescription)")
      }
      self.stream = stream
      stream.startCapture { error in
        if let error { finish(2, error: "cannot start the screen capture: \(error.localizedDescription)") }
        ready()
      }
    }
  }

  func stream(_ stream: SCStream, didOutputSampleBuffer sb: CMSampleBuffer, of type: SCStreamOutputType) {
    guard type == .screen, sb.isValid else { return }
    // Only complete frames carry a new picture; idle, blank, suspended and started ones do not.
    guard let atts = CMSampleBufferGetSampleAttachmentsArray(sb, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]],
      let info = atts.first, let raw = info[.status] as? Int, SCFrameStatus(rawValue: raw) == .complete,
      let pb = CMSampleBufferGetImageBuffer(sb)
    else { return }
    pipeline.submit(pb)
  }

  func stream(_ stream: SCStream, didStopWithError error: Error) {
    let ns = error as NSError
    finish(2, error: "the screen capture stopped: \(ns.localizedDescription) (\(ns.domain) \(ns.code))")
  }
}

/// Synthetic frames for tests: busy blocks (so the encoder meets its bitrate), a moving bar and the
/// frame counter in binary, at --fps. Needs no permission.
final class TestPattern {
  let pipeline: Pipeline
  var pool: CVPixelBufferPool?
  var timer: DispatchSourceTimer?
  var n: UInt32 = 0
  var seed: UInt32 = 0x1234_5678

  init(pipeline: Pipeline) {
    self.pipeline = pipeline
    let attrs: [CFString: Any] = [
      kCVPixelBufferPixelFormatTypeKey: kCVPixelFormatType_32BGRA,
      kCVPixelBufferWidthKey: pipeline.width,
      kCVPixelBufferHeightKey: pipeline.height,
      kCVPixelBufferIOSurfacePropertiesKey: [:] as CFDictionary,
    ]
    CVPixelBufferPoolCreate(nil, nil, attrs as CFDictionary, &pool)
  }

  func start(fps: Int) {
    let t = DispatchSource.makeTimerSource(queue: pipeline.work)
    t.schedule(deadline: .now(), repeating: 1.0 / Double(fps))
    t.setEventHandler { [self] in
      if let pb = draw() { pipeline.submit(pb) }
    }
    t.resume()
    timer = t
  }

  func rand() -> UInt32 {
    seed = seed &* 1_664_525 &+ 1_013_904_223
    return seed
  }

  func draw() -> CVPixelBuffer? {
    guard let pool else { return nil }
    var out: CVPixelBuffer?
    guard CVPixelBufferPoolCreatePixelBuffer(nil, pool, &out) == kCVReturnSuccess, let pb = out else { return nil }
    CVPixelBufferLockBaseAddress(pb, [])
    defer { CVPixelBufferUnlockBaseAddress(pb, []) }
    guard let base = CVPixelBufferGetBaseAddress(pb) else { return nil }
    let w = CVPixelBufferGetWidth(pb)
    let h = CVPixelBufferGetHeight(pb)
    let row = CVPixelBufferGetBytesPerRow(pb) / 4
    let px = base.bindMemory(to: UInt32.self, capacity: row * h)
    n &+= 1
    // 16-pixel blocks of random colour, new every frame.
    let block = 16
    for by in stride(from: 0, to: h, by: block) {
      for bx in stride(from: 0, to: w, by: block) {
        let c = rand() | 0xFF00_0000
        for y in by..<min(by + block, h) {
          let line = px + y * row
          for x in bx..<min(bx + block, w) { line[x] = c }
        }
      }
    }
    // A white bar moving across.
    let barX = Int(n * 8) % max(w - 24, 1)
    for y in 0..<h {
      let line = px + y * row
      for x in barX..<(barX + 24) { line[x] = 0xFFFF_FFFF }
    }
    // The counter: 16 squares, white for a 1 bit.
    for bit in 0..<16 {
      let on = (n >> UInt32(15 - bit)) & 1 == 1
      for y in 8..<40 where y < h {
        let line = px + y * row
        for x in (8 + bit * 40)..<(8 + bit * 40 + 32) where x < w { line[x] = on ? 0xFFFF_FFFF : 0xFF00_0000 }
      }
    }
    return pb
  }
}

// MARK: - main

signal(SIGPIPE, SIG_IGN)
let opts = parseArgs()

func printLine(_ obj: [String: Any]) {
  if let d = try? JSONSerialization.data(withJSONObject: obj, options: [.sortedKeys]) {
    FileHandle.standardOutput.write(d)
    FileHandle.standardOutput.write("\n".data(using: .utf8)!)
  }
}

if opts.probe {
  var count: UInt32 = 0
  CGGetActiveDisplayList(0, nil, &count)
  let (w, h) = mainDisplayPixels()
  printLine(["screen": CGPreflightScreenCaptureAccess(), "input": inputAllowed(), "displays": Int(count), "width": w, "height": h])
  exit(0)
}

if opts.requestPermissions {
  // Each request lists this program's responsible process (ai-space's `bun`) in System Settings and,
  // the first time, shows macOS's prompt. Only what is not granted yet is asked for.
  let screen = CGPreflightScreenCaptureAccess() || CGRequestScreenCaptureAccess()
  let input = inputAllowed() || CGRequestPostEventAccess()
  printLine(["screen": screen, "input": input])
  exit(0)
}

// End with ai-space: when the parent goes away, so does the session.
let parent = getppid()
if parent == 1 { exit(0) }
let parentWatch = DispatchSource.makeProcessSource(identifier: parent, eventMask: .exit, queue: .main)
parentWatch.setEventHandler { finish(0) }
parentWatch.resume()

if !opts.testPattern && !CGPreflightScreenCaptureAccess() {
  _ = CGRequestScreenCaptureAccess()
  finish(
    3,
    error:
      "permission: screen recording is not granted to ai-space (bun); allow it in System Settings → Privacy & Security → Screen & System Audio Recording, then restart ai-space."
  )
}

var inputNeeds: String?
var input: Input?
if !opts.viewOnly && !opts.testPattern {
  if inputAllowed() {
    input = Input()
  } else {
    _ = CGRequestPostEventAccess()
    inputNeeds = "accessibility"
    diag("no Accessibility permission: view only")
  }
}
if let inp = input { releaseInput = { inp.queue.sync { inp.releaseAll() } } }

let (srcW, srcH) = opts.testPattern ? (1920, 1080) : mainDisplayPixels()
let (width, height) = scaled(srcW, srcH, opts.maxWidth)
let pipeline = Pipeline(width: width, height: height, fps: opts.fps, bitrateKbps: opts.bitrateKbps, mode: opts.mode)
if pipeline.encoder == nil { diag("no H.264 encoder: pictures only") }

func announce() {
  var ready: [String: Any] = [
    "type": "ready", "mode": pipeline.mode, "width": width, "height": height,
    "encoder": pipeline.encoder != nil ? "videotoolbox" : NSNull(), "modes": pipeline.modes, "input": input != nil,
    "source": opts.testPattern ? "test-pattern" : "screencapturekit",
  ]
  if let inputNeeds { ready["inputNeeds"] = inputNeeds }
  event(ready)
  pipeline.started = true
  pipeline.tryEmit()
  startStdin()
}

func startStdin() {
  let t = Thread {
    while let line = readLine(strippingNewline: true) {
      guard let data = line.data(using: .utf8),
        let m = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
        let type = m["type"] as? String
      else { continue }
      switch type {
      case "quit":
        finish(0)
      case "pointer", "wheel", "key", "text":
        if let inp = input { inp.queue.async { inp.handle(m) } }
      default:
        pipeline.work.async { pipeline.control(m) }
      }
    }
    finish(0)
  }
  t.start()
}

var keep: AnyObject?
if opts.testPattern {
  let tp = TestPattern(pipeline: pipeline)
  keep = tp
  pipeline.work.async {
    announce()
    tp.start(fps: opts.fps)
  }
} else {
  let screen = ScreenSource(pipeline: pipeline)
  keep = screen
  screen.start(fps: opts.fps) { pipeline.work.async { announce() } }
}

dispatchMain()
