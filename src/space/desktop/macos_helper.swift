// The desktop's host helper on macOS (docs/desktop.md#shape): one process per session that owns the
// capture, the encoders and input injection. The counterpart of linux_helper.py, with the same record
// stream and stdin lines.
//
// Capture: ScreenCaptureKit (`SCStream` of a display, the main one unless asked otherwise, or of one
// window; the cursor drawn into the picture unless the viewer draws it itself, BGRA, scaled to at most --max-width pixels). SCK delivers a
// frame only when the screen changes, so a still screen sends nothing. Video: VideoToolbox H.264 (no
// frame reordering, real time, one keyframe at the start and then only on request), its AVCC samples
// rewritten as Annex B access units with SPS and PPS in front of every keyframe. Pictures: JPEG through
// ImageIO at most 5 per second. Input: CGEvent posted at the HID tap, or for Live Desk's `post` to one
// app's process (CGEvent.postToPid), which moves no pointer.
//
// Its own TCC identity: macos.ts builds this file into "AI Space Screen.app" (bundle id
// dev.ai-space.screen). On start the helper re-executes itself in place (posix_spawn with
// POSIX_SPAWN_SETEXEC, so the pid, the pipes and the process group stay) with the responsibility
// disclaimed, so macOS asks for and checks Screen Recording and Accessibility against the helper, not
// against the `bun` that started it. `identity` in the probe and in `ready` says which one it is.
//
// stdout: records of 1 byte kind, 4 bytes big-endian length, payload.
//   kind 1, frame: 1 byte branch (1 video, 2 pictures), 1 byte flags (bit 0 keyframe), 8 bytes capture
//           time in milliseconds (float64, big-endian), the encoded data
//   kind 2, event: JSON ({"type":"ready",...}, {"type":"mode",...}, {"type":"source",...},
//           {"type":"sources",...}, {"type":"cursor",...}, {"type":"cursorAt",...},
//           {"type":"snap",...}, {"type":"ax",...}, {"type":"userInput","kind":...},
//           {"type":"error","error":...}, {"type":"closed","reason":...})
// stdin: JSON lines: pointer {x,y,buttons}, wheel {dx,dy}, key {code,key,down}, text {text},
//   mode {mode}, bitrate {kbps}, fps {fps}, source {display} or {window}, sources, cursor {local}, hold,
//   go, keyframe, quit; and Live Desk's snap {id,maxWidth}, ax {id,op,...} (snapshot, act, front, focused,
//   open, at), post {pid,input}, watchInput {on}
//   (docs/desktop.md#live-desk-commands). Anything else is ignored.
//
// Flags: --token-file (accepted, unused), --mode video|pictures, --encoder (ignored), --max-width N,
// --fps N, --bitrate KBPS, --view-only, --pictures-max-width N (pictures only: the JPEG is scaled to
// at most this width), --display ID, --window ID; --test-pattern (synthetic frames
// instead of the screen, no permission needed, no input injected; a drawn cursor stands in for the
// system's), --test-input (with --test-pattern: say input is on and move that cursor by the pointer
// messages, injecting nothing), --fake-sources (with
// --test-pattern: two displays and two windows to switch between), --fake-ax (with --test-pattern: a
// stand-in accessibility tree instead of the real apps'), --fake-ax-denied (the same, as if the
// Accessibility grant were missing); --probe (one JSON line with the
// permission answers and the main display, no prompts); --list-sources (one JSON line: the displays
// and windows, no prompts); --request-permissions (ask macOS for what is missing, then exit).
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

// MARK: - the responsible process

/// Set in the environment of the re-executed helper; when present the helper does not re-execute.
let disclaimEnv = "SPACE_HELPER_DISCLAIMED"

typealias SetDisclaimFn = @convention(c) (UnsafeMutablePointer<posix_spawnattr_t?>, Int32) -> Int32
typealias ResponsibleForFn = @convention(c) (pid_t) -> pid_t

/// A libsystem symbol that is not in the SDK's headers (RTLD_DEFAULT is -2 on Darwin).
func systemSymbol<T>(_ name: String, _ type: T.Type) -> T? {
  guard let p = dlsym(UnsafeMutableRawPointer(bitPattern: -2), name) else { return nil }
  return unsafeBitCast(p, to: type)
}

/// Makes this process its own responsible process for TCC: re-executes the same program in place with
/// `responsibility_spawnattrs_setdisclaim` (private but stable: Chromium, LLDB, Qt Creator and iTerm2
/// use it). POSIX_SPAWN_SETEXEC keeps the pid, the open pipes and the process group, so ai-space
/// still talks to and kills the same process. Returns only when that is not possible.
func disclaimResponsibility() {
  guard getenv(disclaimEnv) == nil else { return }
  guard let setDisclaim = systemSymbol("responsibility_spawnattrs_setdisclaim", SetDisclaimFn.self) else {
    diag("responsibility_spawnattrs_setdisclaim is missing: permissions stay with the parent")
    return
  }
  var path = [CChar](repeating: 0, count: Int(MAXPATHLEN) + 1)
  var size = UInt32(path.count)
  guard _NSGetExecutablePath(&path, &size) == 0 else { return }
  var attr: posix_spawnattr_t?
  guard posix_spawnattr_init(&attr) == 0 else { return }
  defer { posix_spawnattr_destroy(&attr) }
  guard setDisclaim(&attr, 1) == 0, posix_spawnattr_setflags(&attr, Int16(POSIX_SPAWN_SETEXEC)) == 0 else {
    diag("cannot disclaim the responsibility: permissions stay with the parent")
    return
  }
  setenv(disclaimEnv, "1", 1)
  var pid: pid_t = 0
  let rc = posix_spawn(&pid, path, nil, &attr, CommandLine.unsafeArgv, environ)
  // Only a failure comes back here.
  unsetenv(disclaimEnv)
  diag("re-executing with the responsibility disclaimed failed (\(rc)): permissions stay with the parent")
}

/// "helper" when macOS holds this process responsible for itself (its own grants), else "parent".
func responsibleIdentity() -> String {
  if let responsibleFor = systemSymbol("responsibility_get_pid_responsible_for_pid", ResponsibleForFn.self) {
    return responsibleFor(getpid()) == getpid() ? "helper" : "parent"
  }
  return getenv(disclaimEnv).map { String(cString: $0) } == "1" ? "helper" : "parent"
}

// MARK: - arguments

struct Options {
  var mode = "video"
  var maxWidth = 1920
  var picturesMaxWidth: Int?
  var fps = 30
  var bitrateKbps = 8000
  var viewOnly = false
  var testPattern = false
  var fakeSources = false
  var testInput = false
  var probe = false
  var listSources = false
  var requestPermissions = false
  var fakeAx = false
  var fakeAxDenied = false
  var target: Target?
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
    case "--pictures-max-width": o.picturesMaxWidth = int(a, 64, 16384)
    case "--fps": o.fps = int(a, 1, 120)
    case "--bitrate": o.bitrateKbps = int(a, 50, 200_000)
    case "--view-only": o.viewOnly = true
    case "--display": o.target = .display(UInt32(int(a, 0, Int(UInt32.max))))
    case "--window": o.target = .window(UInt32(int(a, 0, Int(UInt32.max))))
    case "--test-pattern": o.testPattern = true
    case "--fake-sources": o.fakeSources = true
    case "--test-input": o.testInput = true
    case "--fake-ax": o.fakeAx = true
    case "--fake-ax-denied":
      o.fakeAx = true
      o.fakeAxDenied = true
    case "--probe": o.probe = true
    case "--list-sources": o.listSources = true
    case "--request-permissions": o.requestPermissions = true
    default: diag("unknown argument \(a) ignored")
    }
  }
  return o
}

/// The picture's size: at most `maxWidth` wide, the aspect kept, both even.
func scaled(_ w: Int, _ h: Int, _ maxWidth: Int) -> (Int, Int) {
  if w <= maxWidth { return (max(2, w - w % 2), max(2, h - h % 2)) }
  let nh = Int((Double(h) * Double(maxWidth) / Double(w)).rounded())
  return (maxWidth - maxWidth % 2, max(2, nh - nh % 2))
}

/// The widest picture VideoToolbox's H.264 encodes: at most 4096 pixels wide and 36864 macroblocks
/// (level 5.1/5.2, e.g. 4096x2304). A 5K display's session is created but every frame fails (-12915),
/// so a wider screen is scaled down to this, whatever --max-width allows.
func h264MaxWidth(_ w: Int, _ h: Int) -> Int {
  var mw = min(w, 4096)
  while mw > 64 {
    let mh = Int((Double(h) * Double(mw) / Double(max(w, 1))).rounded())
    if ((mw + 15) / 16) * ((mh + 15) / 16) <= 36864 { break }
    mw -= 16
  }
  return mw
}

/// The picture's size for a source of `w` by `h` pixels: --max-width and H.264's limit.
func pictureSize(_ w: Int, _ h: Int, _ maxWidth: Int) -> (Int, Int) { scaled(w, h, min(maxWidth, h264MaxWidth(w, h))) }

/// A display's size in pixels (its mode's, which on a Retina screen is twice its points), not points.
func displayPixels(_ id: CGDirectDisplayID) -> (Int, Int) {
  if let m = CGDisplayCopyDisplayMode(id), m.pixelWidth > 0 { return (m.pixelWidth, m.pixelHeight) }
  return (CGDisplayPixelsWide(id), CGDisplayPixelsHigh(id))
}

func mainDisplayPixels() -> (Int, Int) { displayPixels(CGMainDisplayID()) }

func inputAllowed() -> Bool { CGPreflightPostEventAccess() || AXIsProcessTrusted() }

// MARK: - sources: what can be captured

/// What a session captures: a display (CGDirectDisplayID, which is SCDisplay.displayID) or a window
/// (CGWindowID, which is SCWindow.windowID).
enum Target: Equatable {
  case display(UInt32)
  case window(UInt32)

  var json: [String: Any] {
    switch self {
    case .display(let id): return ["display": Int(id)]
    case .window(let id): return ["window": Int(id)]
    }
  }

  var name: String {
    switch self {
    case .display(let id): return "display \(id)"
    case .window(let id): return "window \(id)"
    }
  }

  /// `{"display": id}` or `{"window": id}` from a stdin command.
  static func from(_ m: [String: Any]) -> Target? {
    if let d = (m["display"] as? NSNumber)?.int64Value, d >= 0, d <= Int64(UInt32.max) { return .display(UInt32(d)) }
    if let w = (m["window"] as? NSNumber)?.int64Value, w >= 0, w <= Int64(UInt32.max) { return .window(UInt32(w)) }
    return nil
  }
}

struct DisplayInfo {
  let id: UInt32
  let name: String
  /// Points.
  let width: Int
  let height: Int
  let pixelWidth: Int
  let pixelHeight: Int
  let main: Bool

  var json: [String: Any] {
    ["id": Int(id), "name": name, "width": width, "height": height, "pixelWidth": pixelWidth, "pixelHeight": pixelHeight, "main": main]
  }
}

struct WindowInfo {
  let id: UInt32
  let app: String
  let title: String
  /// Points.
  let width: Int
  let height: Int
  let onScreen: Bool

  var json: [String: Any] {
    ["id": Int(id), "app": app, "title": title, "width": width, "height": height, "onScreen": onScreen]
  }
}

/// The displays from CoreGraphics: no permission needed, no prompt.
func systemDisplays() -> [DisplayInfo] {
  var count: UInt32 = 0
  CGGetActiveDisplayList(0, nil, &count)
  var ids = [CGDirectDisplayID](repeating: 0, count: Int(count))
  CGGetActiveDisplayList(count, &ids, &count)
  var names: [UInt32: String] = [:]
  for s in NSScreen.screens {
    if let n = s.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber {
      names[n.uint32Value] = s.localizedName
    }
  }
  let main = CGMainDisplayID()
  return ids.prefix(Int(count)).map { id in
    let b = CGDisplayBounds(id)
    let (pw, ph) = displayPixels(id)
    return DisplayInfo(
      id: id, name: names[id] ?? "Display \(id)", width: Int(b.width), height: Int(b.height), pixelWidth: pw,
      pixelHeight: ph, main: id == main)
  }
}

/// Apps whose windows are the system's own chrome, not something to show a viewer.
let chromeApps: Set<String> = [
  "com.apple.dock", "com.apple.WindowManager", "com.apple.controlcenter", "com.apple.systemuiserver",
  "com.apple.notificationcenterui", "com.apple.Spotlight", "com.apple.wallpaper.agent", "com.apple.loginwindow",
  "com.apple.screencaptureui", "com.apple.TextInputMenuAgent", "com.apple.TextInputSwitcher",
]

/// Normal windows worth capturing: layer 0, at least 100 by 60 points, not this helper's, not the
/// system's chrome, on screen or with a title (an untitled off-screen window is a helper's surface).
func normalWindows(_ content: SCShareableContent) -> [SCWindow] {
  let me = getpid()
  return content.windows.filter { w in
    guard w.windowLayer == 0, w.frame.width >= 100, w.frame.height >= 60, let app = w.owningApplication else { return false }
    if app.processID == me || chromeApps.contains(app.bundleIdentifier) || app.applicationName.isEmpty { return false }
    return w.isOnScreen || !(w.title ?? "").isEmpty
  }
}

func windowInfo(_ w: SCWindow) -> WindowInfo {
  WindowInfo(
    id: w.windowID, app: w.owningApplication?.applicationName ?? "", title: w.title ?? "", width: Int(w.frame.width),
    height: Int(w.frame.height), onScreen: w.isOnScreen)
}

/// A window's frame in global display coordinates (top-left origin, points) and its owner, from the
/// window server; nil once the window is gone.
func liveWindow(_ id: UInt32) -> (frame: CGRect, pid: pid_t)? {
  guard let list = CGWindowListCopyWindowInfo([.optionIncludingWindow], CGWindowID(id)) as? [[CFString: Any]],
    let info = list.first, let bounds = info[kCGWindowBounds] as? NSDictionary,
    let frame = CGRect(dictionaryRepresentation: bounds as CFDictionary)
  else { return nil }
  return (frame, (info[kCGWindowOwnerPID] as? NSNumber)?.int32Value ?? 0)
}

/// The `sources` answer. Windows need Screen Recording (their list comes from ScreenCaptureKit); without
/// it the list is empty and `windowsNeed` says why, and nothing is asked of macOS.
func sourcesAnswer(_ done: @escaping ([String: Any]) -> Void) {
  var out: [String: Any] = ["type": "sources", "displays": systemDisplays().map(\.json)]
  guard CGPreflightScreenCaptureAccess() else {
    out["windows"] = [Any]()
    out["windowsNeed"] = "screen"
    done(out)
    return
  }
  SCShareableContent.getExcludingDesktopWindows(true, onScreenWindowsOnly: false) { content, error in
    if let content {
      out["windows"] = normalWindows(content).map { windowInfo($0).json }
    } else {
      out["windows"] = [Any]()
      out["windowsError"] = error?.localizedDescription ?? "unknown"
    }
    done(out)
  }
}

/// The current target, shared with the input thread.
let targetLock = NSLock()
var currentTarget = Target.display(CGMainDisplayID())
var targetGeneration = 0

func setTarget(_ t: Target) {
  targetLock.lock()
  currentTarget = t
  targetGeneration += 1
  targetLock.unlock()
}

func readTarget() -> (Target, Int) {
  targetLock.lock()
  defer { targetLock.unlock() }
  return (currentTarget, targetGeneration)
}

// MARK: - encoders

let startCode: [UInt8] = [0, 0, 0, 1]
/// ai-space refuses a record over 16 MB and the panel's socket a frame over 4 MB; an access unit stays
/// well under the latter.
let maxFrameBytes = 3_500_000
/// What the rate control lets out in any quarter second: under a channel message's 1 MiB, so a keyframe
/// fits one even at a high bitrate.
let quarterSecondBytes = 900_000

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
  /// "constrained-baseline" or "constrained-high".
  private(set) var profile = "constrained-baseline"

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
    // Up to 1080p (8160 macroblocks) constrained baseline, which every decoder takes. Above it,
    // constrained high: the high profile without B-frames (CABAC and 8x8 transforms, a third smaller at
    // the same quality, which a 2880-wide picture needs under the same bitrate), still no reordering.
    // Both at the automatic level: VideoToolbox picks 5.1 or 5.2 for a Retina-sized picture.
    let macroblocks = ((width + 15) / 16) * ((height + 15) / 16)
    var levels: [(CFString, String)] = [
      (kVTProfileLevel_H264_ConstrainedBaseline_AutoLevel, "constrained-baseline"),
      (kVTProfileLevel_H264_Baseline_AutoLevel, "constrained-baseline"),
    ]
    if macroblocks > 8160 {
      levels.insert((kVTProfileLevel_H264_High_AutoLevel, "constrained-high"), at: 0)
      levels.insert((kVTProfileLevel_H264_ConstrainedHigh_AutoLevel, "constrained-high"), at: 0)
    }
    for (level, name) in levels where set(kVTCompressionPropertyKey_ProfileLevel, level) == noErr {
      profile = name
      break
    }
    _ = set(kVTCompressionPropertyKey_MaxKeyFrameInterval, NSNumber(value: Int32.max))
    _ = set(kVTCompressionPropertyKey_MaxKeyFrameIntervalDuration, NSNumber(value: 1_000_000.0))
    setFps(fps)
    setBitrate(bitrateKbps)
    VTCompressionSessionPrepareToEncodeFrames(s)
  }

  func setFps(_ fps: Int) {
    guard let s = session else { return }
    VTSessionSetProperty(s, key: kVTCompressionPropertyKey_ExpectedFrameRate, value: NSNumber(value: fps))
  }

  func setBitrate(_ kbps: Int) {
    guard let s = session else { return }
    let bps = kbps * 1000
    VTSessionSetProperty(s, key: kVTCompressionPropertyKey_AverageBitRate, value: NSNumber(value: bps))
    // At most twice the average in any one second (room for a keyframe, no long bursts), and never
    // more than a channel message holds in a quarter second.
    let perSecond = min(bps / 8 * 2, quarterSecondBytes * 4)
    let limits = [NSNumber(value: perSecond), NSNumber(value: 1.0), NSNumber(value: quarterSecondBytes), NSNumber(value: 0.25)] as CFArray
    VTSessionSetProperty(s, key: kVTCompressionPropertyKey_DataRateLimits, value: limits)
  }

  /// Encodes one picture; the access unit comes back on VideoToolbox's thread through `done`.
  func encode(
    _ pb: CVPixelBuffer, timeUs: Int64, forceKey: Bool, failed: @escaping (OSStatus) -> Void = { _ in },
    done: @escaping (Data, Bool, Double) -> Void
  ) {
    guard let s = session else { return }
    let pts = CMTime(value: timeUs, timescale: 1_000_000)
    let props: CFDictionary? = forceKey ? [kVTEncodeFrameOptionKey_ForceKeyFrame: true] as CFDictionary : nil
    let st = VTCompressionSessionEncodeFrame(
      s, imageBuffer: pb, presentationTimeStamp: pts, duration: .invalid, frameProperties: props, infoFlagsOut: nil
    ) { status, flags, sb in
      if status != noErr {
        diag("encode failed (\(status))")
        failed(status)
        return
      }
      if flags.contains(.frameDropped) { return }
      guard let sb, let (data, key) = annexB(sb) else { return }
      let t = CMSampleBufferGetPresentationTimeStamp(sb)
      done(data, key, t.isValid ? Double(t.value) / 1000.0 : Date().timeIntervalSince1970 * 1000)
    }
    if st != noErr {
      diag("VTCompressionSessionEncodeFrame: \(st)")
      failed(st)
    }
  }

  func invalidate() {
    if let s = session {
      VTCompressionSessionCompleteFrames(s, untilPresentationTimeStamp: .invalid)
      VTCompressionSessionInvalidate(s)
    }
    session = nil
  }
}

let srgb = CGColorSpace(name: CGColorSpace.sRGB) ?? CGColorSpaceCreateDeviceRGB()

/// A picture as JPEG, scaled down to at most `maxWidth` pixels wide when given.
func jpeg(_ pb: CVPixelBuffer, quality: Double = 0.7, maxWidth: Int? = nil) -> Data? {
  CVPixelBufferLockBaseAddress(pb, .readOnly)
  defer { CVPixelBufferUnlockBaseAddress(pb, .readOnly) }
  guard let image = pixelImage(pb) else { return nil }
  return encodeJpeg(image, quality: quality, maxWidth: maxWidth)
}

/// A BGRA picture as a CGImage; the caller holds the buffer's base address locked while it uses it.
func pixelImage(_ pb: CVPixelBuffer) -> CGImage? {
  guard let base = CVPixelBufferGetBaseAddress(pb) else { return nil }
  let info = CGImageAlphaInfo.noneSkipFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue
  return CGContext(
    data: base, width: CVPixelBufferGetWidth(pb), height: CVPixelBufferGetHeight(pb), bitsPerComponent: 8,
    bytesPerRow: CVPixelBufferGetBytesPerRow(pb), space: srgb, bitmapInfo: info)?.makeImage()
}

/// An image as JPEG, scaled down to at most `maxWidth` pixels wide when given.
func encodeJpeg(_ source: CGImage, quality: Double, maxWidth: Int? = nil) -> Data? {
  let info = CGImageAlphaInfo.noneSkipFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue
  var image = source
  if let mw = maxWidth, image.width > mw {
    let (w, h) = scaled(image.width, image.height, mw)
    guard let small = CGContext(data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: 0, space: srgb, bitmapInfo: info)
    else { return nil }
    small.interpolationQuality = .medium
    small.draw(image, in: CGRect(x: 0, y: 0, width: w, height: h))
    guard let scaledImage = small.makeImage() else { return nil }
    image = scaledImage
  }
  let out = NSMutableData()
  guard let dest = CGImageDestinationCreateWithData(out, "public.jpeg" as CFString, 1, nil) else { return nil }
  CGImageDestinationAddImage(dest, image, [kCGImageDestinationLossyCompressionQuality: quality] as CFDictionary)
  guard CGImageDestinationFinalize(dest) else { return nil }
  return out as Data
}

// MARK: - the session: frames in, records out

/// What a source (the screen or the test pattern) does for the commands that change the capture.
protocol CaptureSource: AnyObject {
  /// Deliver at most this many pictures a second from now on.
  func setFps(_ fps: Int)
  /// Capture this target instead; the source calls `Pipeline.switched` when the new pictures come.
  func switchTo(_ target: Target, reason: String?)
  /// The displays and windows, as the `sources` event.
  func listSources(_ done: @escaping ([String: Any]) -> Void)
  /// Draw the cursor into the picture, or leave it out because the viewer draws it.
  func setCursorShown(_ shown: Bool)
}

/// Everything here runs on `work`, one serial queue: captured frames, the test pattern's timer and
/// every control message, so the state needs no lock.
final class Pipeline {
  let work = DispatchQueue(label: "space.desktop.work")
  private(set) var width: Int
  private(set) var height: Int
  let maxWidth: Int
  /// Pictures (JPEG) are scaled to at most this width; video keeps `width`.
  let picturesMaxWidth: Int?
  /// The captured source's own size in pixels, before scaling.
  private(set) var sourceWidth: Int
  private(set) var sourceHeight: Int
  var fps: Int
  var bitrateKbps: Int
  var encoder: VideoEncoder?
  var mode: String
  var target: Target
  weak var source: CaptureSource?
  var held = false
  var forceKey = false
  var latest: CVPixelBuffer?
  var latestSeq = 0
  var emittedSeq = 0
  var lastEmit = 0.0
  var scheduled = false
  var lastPts: Int64 = 0
  var oversized = 0
  /// The current encoder produced at least one access unit.
  var encodedAny = false
  /// Frames wait for the `ready` event.
  var started = false

  init(
    sourceWidth: Int, sourceHeight: Int, maxWidth: Int, picturesMaxWidth: Int?, fps: Int, bitrateKbps: Int, mode: String,
    target: Target
  ) {
    (self.width, self.height) = pictureSize(sourceWidth, sourceHeight, maxWidth)
    self.sourceWidth = sourceWidth
    self.sourceHeight = sourceHeight
    self.maxWidth = maxWidth
    self.picturesMaxWidth = picturesMaxWidth
    self.fps = fps
    self.bitrateKbps = bitrateKbps
    self.target = target
    self.encoder = VideoEncoder(width: self.width, height: self.height, fps: fps, bitrateKbps: bitrateKbps)
    self.mode = (mode == "video" && encoder != nil) ? "video" : "pictures"
  }

  var modes: [String] { encoder != nil ? ["video", "pictures"] : ["pictures"] }

  /// A new picture of the screen. While held it is kept (the newest only) but not encoded. A picture of
  /// the size before a switch is dropped.
  func submit(_ pb: CVPixelBuffer) {
    guard CVPixelBufferGetWidth(pb) == width, CVPixelBufferGetHeight(pb) == height else { return }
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
      enc.encode(
        pb, timeUs: us, forceKey: key,
        failed: { [self] _ in
          // An encoder that never produced a frame will not: pictures instead.
          work.async { [self] in
            guard !encodedAny, encoder === enc else { return }
            encoder?.invalidate()
            encoder = nil
            mode = "pictures"
            emittedSeq = -1
            event(["type": "mode", "mode": mode])
          }
        }
      ) { [self] data, isKey, ms in
        work.async { [self] in if encoder === enc { encodedAny = true } }
        // Over what the socket carries: never sent; the next picture is a keyframe instead.
        if data.count > maxFrameBytes {
          diag("an access unit of \(data.count) bytes dropped")
          work.async { [self] in
            oversized += 1
            forceKey = true
          }
          return
        }
        frameRecord(branch: 1, key: isKey, timeMs: ms, data: data)
      }
    } else if let data = jpeg(pb, quality: width * height > 2_500_000 ? 0.6 : 0.7, maxWidth: picturesMaxWidth) {
      frameRecord(branch: 2, key: true, timeMs: Date().timeIntervalSince1970 * 1000, data: data)
    }
  }

  /// The source now delivers `target` at `w` by `h` pixels (before scaling): a new encoder for the new
  /// size, the `source` event, and a keyframe with the first new picture.
  func switched(to target: Target, sourceWidth w: Int, sourceHeight h: Int, reason: String?) {
    resize(to: target, sourceWidth: w, sourceHeight: h)
    var e: [String: Any] = [
      "type": "source", "width": width, "height": height, "sourceWidth": sourceWidth, "sourceHeight": sourceHeight,
    ]
    e.merge(target.json) { a, _ in a }
    if let reason { e["reason"] = reason }
    event(e)
  }

  /// The target and its size without an event (the first source, before `ready`).
  func resize(to target: Target, sourceWidth w: Int, sourceHeight h: Int) {
    let (nw, nh) = pictureSize(w, h, maxWidth)
    sourceWidth = w
    sourceHeight = h
    self.target = target
    setTarget(target)
    if nw != width || nh != height {
      encoder?.invalidate()
      width = nw
      height = nh
      encoder = VideoEncoder(width: nw, height: nh, fps: fps, bitrateKbps: bitrateKbps)
      encodedAny = false
      if encoder == nil && mode == "video" {
        mode = "pictures"
        event(["type": "mode", "mode": mode])
      }
    }
    latest = nil
    emittedSeq = latestSeq
    lastEmit = 0
    forceKey = true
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
      if let k = (m["kbps"] as? NSNumber)?.intValue, k >= 50, k <= 200_000 {
        bitrateKbps = k
        encoder?.setBitrate(k)
      }
    case "fps":
      if let f = (m["fps"] as? NSNumber)?.intValue, f >= 1, f <= 120, f != fps {
        fps = f
        encoder?.setFps(f)
        source?.setFps(f)
      }
    case "source":
      if let t = Target.from(m) { source?.switchTo(t, reason: nil) }
    case "sources":
      source?.listSources { answer in event(answer) }
    case "cursor":
      guard let local = m["local"] as? Bool, local != cursorLocal else { break }
      cursorLocal = local
      source?.setCursorShown(!local)
      DispatchQueue.main.async { cursorWatch.set(local: local) }
    default:
      break
    }
  }
}

// MARK: - the cursor, for a viewer that draws it itself

/// The viewer draws the pointer itself (docs/desktop.md#the-cursor): the capture leaves it out and the
/// helper sends its shape and position as events. Set by `cursor` on stdin; read by the stream's settings.
var cursorLocal = false

/// The area the picture shows, in global display points: the display's bounds, or the window's frame as
/// it is now (it may have moved).
func captureRegion(_ t: Target) -> CGRect {
  switch t {
  case .display(let id):
    let b = CGDisplayBounds(id)
    return b.isEmpty ? CGDisplayBounds(CGMainDisplayID()) : b
  case .window(let id):
    return liveWindow(id)?.frame ?? CGDisplayBounds(CGMainDisplayID())
  }
}

let injectedLock = NSLock()
/// The last pointer position the viewer sent, as fractions of the picture, and when (system uptime):
/// the cursor got there because the viewer put it there, so its position is not echoed back.
var injectedAt: (x: Double, y: Double, at: Double) = (-1, -1, 0)

func noteInjected(_ m: [String: Any]) {
  let x = min(max((m["x"] as? NSNumber)?.doubleValue ?? 0, 0), 1)
  let y = min(max((m["y"] as? NSNumber)?.doubleValue ?? 0, 0), 1)
  injectedLock.lock()
  injectedAt = (x, y, ProcessInfo.processInfo.systemUptime)
  injectedLock.unlock()
}

func readInjected() -> (x: Double, y: Double, at: Double) {
  injectedLock.lock()
  defer { injectedLock.unlock() }
  return injectedAt
}

/// A cursor image drawn at `scale` pixels per point: its pixels, its size and hot spot in points.
struct CursorShape {
  let image: CGImage
  /// A hash of the pixels and the hot spot: the same cursor gets the same id.
  let id: String
  let pointSize: CGSize
  let hotSpot: CGPoint
}

func drawShape(pointSize: CGSize, hotSpot: CGPoint, scale: Double, _ draw: (CGContext) -> Void) -> CursorShape? {
  let pw = Int((pointSize.width * scale).rounded(.up))
  let ph = Int((pointSize.height * scale).rounded(.up))
  guard pw > 0, ph > 0, pw <= 256, ph <= 256,
    let ctx = CGContext(
      data: nil, width: pw, height: ph, bitsPerComponent: 8, bytesPerRow: pw * 4, space: CGColorSpace(name: CGColorSpace.sRGB)!,
      bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)
  else { return nil }
  ctx.interpolationQuality = .high
  ctx.scaleBy(x: scale, y: scale)
  draw(ctx)
  guard let data = ctx.data, let image = ctx.makeImage() else { return nil }
  var h = Hasher()
  h.combine(bytes: UnsafeRawBufferPointer(start: data, count: pw * ph * 4))
  h.combine(Int(hotSpot.x * 8))
  h.combine(Int(hotSpot.y * 8))
  h.combine(Int(pointSize.width * 8))
  let id = String(UInt64(bitPattern: Int64(h.finalize())), radix: 16)
  return CursorShape(image: image, id: id, pointSize: pointSize, hotSpot: hotSpot)
}

/// The cursor macOS shows now (whichever app set it), drawn at `scale` pixels per point.
func systemShape(scale: Double) -> CursorShape? {
  guard let c = NSCursor.currentSystem else { return nil }
  let img = c.image
  let size = img.size
  return drawShape(pointSize: size, hotSpot: c.hotSpot, scale: scale) { ctx in
    NSGraphicsContext.saveGraphicsState()
    NSGraphicsContext.current = NSGraphicsContext(cgContext: ctx, flipped: false)
    img.draw(in: NSRect(origin: .zero, size: size))
    NSGraphicsContext.restoreGraphicsState()
  }
}

/// The test pattern's stand-in: an arrow over the left half of the picture, an I-beam over the right.
func testShape(ibeam: Bool, scale: Double) -> CursorShape? {
  if ibeam {
    return drawShape(pointSize: CGSize(width: 9, height: 18), hotSpot: CGPoint(x: 4.5, y: 9), scale: scale) { ctx in
      ctx.setFillColor(CGColor(gray: 0, alpha: 1))
      ctx.fill(CGRect(x: 4, y: 1, width: 1, height: 16))
      ctx.fill(CGRect(x: 1, y: 0, width: 7, height: 1.5))
      ctx.fill(CGRect(x: 1, y: 16.5, width: 7, height: 1.5))
    }
  }
  return drawShape(pointSize: CGSize(width: 14, height: 22), hotSpot: CGPoint(x: 1, y: 1), scale: scale) { ctx in
    // CoreGraphics' origin is the bottom left: the tip at the top left.
    let path = CGMutablePath()
    path.addLines(between: [
      CGPoint(x: 1, y: 21), CGPoint(x: 1, y: 4), CGPoint(x: 5, y: 8), CGPoint(x: 8, y: 1), CGPoint(x: 10.5, y: 2),
      CGPoint(x: 7.5, y: 9), CGPoint(x: 13, y: 9),
    ])
    path.closeSubpath()
    ctx.addPath(path)
    ctx.setFillColor(CGColor(gray: 0, alpha: 1))
    ctx.setStrokeColor(CGColor(gray: 1, alpha: 1))
    ctx.setLineWidth(1.2)
    ctx.drawPath(using: .fillStroke)
  }
}

func pngData(_ image: CGImage) -> Data? {
  let out = NSMutableData()
  guard let dest = CGImageDestinationCreateWithData(out, "public.png" as CFString, 1, nil) else { return nil }
  CGImageDestinationAddImage(dest, image, nil)
  return CGImageDestinationFinalize(dest) ? out as Data : nil
}

/// While the viewer draws the cursor: 30 times a second, on the main queue, the cursor's shape (sent
/// when it changes, its image only the first time) and its position (sent when it moves, unless the
/// viewer's own pointer message put it there).
final class CursorWatch {
  var timer: DispatchSourceTimer?
  /// The shape and size the viewer was last told, and the ids whose image it already has.
  var told = ""
  var sentImages = Set<String>()
  var lastAt: (x: Double, y: Double)?
  var phase = 0.0

  func set(local: Bool) {
    timer?.cancel()
    timer = nil
    told = ""
    lastAt = nil
    guard local else { return }
    let t = DispatchSource.makeTimerSource(queue: .main)
    t.schedule(deadline: .now(), repeating: 1.0 / 30)
    t.setEventHandler { [weak self] in self?.tick() }
    t.resume()
    timer = t
  }

  func tick() {
    let pictureWidth = Double(pipeline.width)
    let sourceWidth = Double(pipeline.sourceWidth)
    var fx: Double
    var fy: Double
    /// Points across the picture, and the shape drawn at the source's own pixels per point.
    var pointsWide: Double
    var shape: CursorShape?
    if opts.testPattern {
      let inj = readInjected()
      if inj.at > 0 {
        (fx, fy) = (inj.x, inj.y)
      } else {
        phase += 1.0 / 30
        (fx, fy) = (0.5 + 0.3 * cos(phase), 0.5 + 0.3 * sin(phase))
      }
      pointsWide = sourceWidth
      shape = testShape(ibeam: fx > 0.5, scale: 1)
    } else {
      let region = captureRegion(readTarget().0)
      guard region.width > 0, region.height > 0, let loc = CGEvent(source: nil)?.location else { return }
      fx = (loc.x - region.minX) / region.width
      fy = (loc.y - region.minY) / region.height
      pointsWide = region.width
      shape = systemShape(scale: max(1, sourceWidth / region.width))
    }
    guard pointsWide > 0, pictureWidth > 0 else { return }
    let perPoint = pictureWidth / pointsWide
    if let shape {
      let key = "\(shape.id)@\(Int(perPoint * 1000))"
      if key != told, let png = sentImages.contains(shape.id) ? Data() : pngData(shape.image) {
        told = key
        let r = { (v: Double) in (v * 10).rounded() / 10 }
        var e: [String: Any] = [
          "type": "cursor", "id": shape.id, "width": r(shape.pointSize.width * perPoint), "height": r(shape.pointSize.height * perPoint),
          "hotX": r(shape.hotSpot.x * perPoint), "hotY": r(shape.hotSpot.y * perPoint),
        ]
        if !png.isEmpty {
          e["image"] = png.base64EncodedString()
          e["imageWidth"] = shape.image.width
          e["imageHeight"] = shape.image.height
          sentImages.insert(shape.id)
        }
        event(e)
      }
    }
    if let last = lastAt, abs(last.x - fx) < 0.0002, abs(last.y - fy) < 0.0002 { return }
    lastAt = (fx, fy)
    let inj = readInjected()
    if ProcessInfo.processInfo.systemUptime - inj.at < 2, abs(inj.x - fx) < 0.003, abs(inj.y - fy) < 0.003 { return }
    let r4 = { (v: Double) in (v * 10000).rounded() / 10000 }
    event(["type": "cursorAt", "x": r4(fx), "y": r4(fy)])
  }
}

let cursorWatch = CursorWatch()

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

/// Brings a window's app to the front and raises that window (Accessibility, which input has anyway).
func raiseWindow(_ id: UInt32) {
  guard let (frame, pid) = liveWindow(id), pid > 0 else { return }
  let app = AXUIElementCreateApplication(pid)
  AXUIElementSetAttributeValue(app, kAXFrontmostAttribute as CFString, kCFBooleanTrue)
  var value: CFTypeRef?
  if AXUIElementCopyAttributeValue(app, kAXWindowsAttribute as CFString, &value) == .success, let windows = value as? [AXUIElement] {
    for w in windows {
      var pos: CFTypeRef?
      var size: CFTypeRef?
      var p = CGPoint.zero
      var s = CGSize.zero
      guard AXUIElementCopyAttributeValue(w, kAXPositionAttribute as CFString, &pos) == .success,
        AXUIElementCopyAttributeValue(w, kAXSizeAttribute as CFString, &size) == .success,
        let pos, let size, AXValueGetValue(pos as! AXValue, .cgPoint, &p), AXValueGetValue(size as! AXValue, .cgSize, &s)
      else { continue }
      if abs(p.x - frame.minX) <= 2 && abs(p.y - frame.minY) <= 2 && abs(s.width - frame.width) <= 2 && abs(s.height - frame.height) <= 2 {
        AXUIElementPerformAction(w, kAXRaiseAction as CFString)
        break
      }
    }
  }
  NSRunningApplication(processIdentifier: pid)?.activate(options: [])
  // Let the window server put it in front before the event that asked for it.
  usleep(60_000)
}

/// Input: at the HID tap (the system's pointer and keyboard focus, the person's), or, with a `target`,
/// posted to that one process (`CGEvent.postToPid`, Live Desk's `post`): the event carries its location
/// and the window it is for, but the real cursor is not warped and no app is activated or raised
/// (docs/livedesk.md#two-pointers). A targeted pointer event that is not over one of the target's
/// windows is dropped (a release still goes), and targeted text is dropped when the target's focused
/// element is a secure text field.
final class Input {
  let queue: DispatchQueue
  let source: CGEventSource?
  let target: pid_t?
  var buttons = 0
  var held: [String: (CGEventFlags, UInt64)] = [:]
  var capsLock = false
  var lastPoint = CGPoint.zero
  var clicks: [Int: (time: TimeInterval, point: CGPoint, count: Int)] = [:]
  /// The target generation whose window was last brought to the front.
  var raised = -1
  /// The target's window under the last pointer event (its window number), for the event's window fields.
  var window: UInt32 = 0

  init(target: pid_t? = nil, queue: DispatchQueue = DispatchQueue(label: "space.desktop.input")) {
    self.target = target
    self.queue = queue
    // Its own state for an app's input: the person's held keys do not leak in, ours do not leak out.
    source = CGEventSource(stateID: target == nil ? .hidSystemState : .privateState)
    // Marks what this helper posts, so the watch of the person's own input skips it.
    source?.userData = injectedMark
  }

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
    case "text":
      front()
      if let t = target, targetSecureFocus(t) {
        diag("post: text dropped, the target's focused element is a secure text field")
        return
      }
      text(m["text"] as? String ?? "")
    default: break
    }
  }

  /// A window target: its app comes to the front on the first click or key after the switch, so keys go to it.
  /// Never for input posted to one app: that is the point of it.
  func front() {
    if target != nil { return }
    let (t, gen) = readTarget()
    guard case .window(let id) = t, raised != gen else { return }
    raised = gen
    raiseWindow(id)
  }

  func point(_ m: [String: Any]) -> CGPoint {
    let b = captureRegion(readTarget().0)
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

  func post(_ e: CGEvent?) {
    guard let e else { return }
    if let t = target {
      e.setIntegerValueField(.eventTargetUnixProcessID, value: Int64(t))
      e.postToPid(t)
    } else {
      e.post(tap: .cghidEventTap)
    }
  }

  func mouse(_ type: CGEventType, _ p: CGPoint, _ button: CGMouseButton, clickState: Int? = nil) {
    guard let e = CGEvent(mouseEventSource: source, mouseType: type, mouseCursorPosition: p, mouseButton: button) else { return }
    e.flags = flags
    if button == .center { e.setIntegerValueField(.mouseEventButtonNumber, value: 2) }
    if let c = clickState { e.setIntegerValueField(.mouseEventClickState, value: Int64(c)) }
    if target != nil && window != 0 {
      // Which window it is for: AppKit routes a posted mouse event by these, not by the window server's hit test.
      e.setIntegerValueField(.mouseEventWindowUnderMousePointer, value: Int64(window))
      e.setIntegerValueField(.mouseEventWindowUnderMousePointerThatCanHandleThisEvent, value: Int64(window))
    }
    post(e)
  }

  func pointer(_ m: [String: Any]) {
    let next = ((m["buttons"] as? NSNumber)?.intValue ?? 0) & 7
    if next & ~buttons != 0 { front() }
    let p = point(m)
    if let t = target {
      // Only onto the target's own window; letting go of a button always goes, so nothing stays down.
      let w = windowOf(t, at: p)
      if w == nil && next & ~buttons != 0 { return }
      if w == nil && next == buttons { return }
      window = w ?? window
    }
    if p != lastPoint || next == buttons {
      // A drag carries the button that is down (the first of left, right, middle).
      if let (_, b, _, _, drag) = Input.buttonBits.first(where: { buttons & $0.0 != 0 }) {
        mouse(drag, p, b)
      } else {
        mouse(.mouseMoved, p, .left)
      }
    }
    lastPoint = p
    noteInjected(m)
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
    if let t = target {
      // There is no pointer of the app's own: the wheel scrolls at its point, over the target's window only.
      let p = point(m)
      guard let w = windowOf(t, at: p) else { return }
      e.location = p
      e.setIntegerValueField(.mouseEventWindowUnderMousePointer, value: Int64(w))
      e.setIntegerValueField(.mouseEventWindowUnderMousePointerThatCanHandleThisEvent, value: Int64(w))
    }
    post(e)
  }

  func key(_ m: [String: Any]) {
    let code = m["code"] as? String ?? ""
    let down = m["down"] as? Bool ?? false
    if down { front() }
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

/// Live Desk's `post`: one `Input` per target pid, all on the one input queue (so the HID input and
/// every app's keep their order), at most 8 (the oldest lets go of what it holds and is dropped).
var targetedInputs: [(pid: pid_t, input: Input)] = []

func targetedInput(_ pid: pid_t, _ queue: DispatchQueue) -> Input {
  if let i = targetedInputs.firstIndex(where: { $0.pid == pid }) {
    let entry = targetedInputs.remove(at: i)
    targetedInputs.append(entry)
    return entry.input
  }
  if targetedInputs.count >= 8 { targetedInputs.removeFirst().input.releaseAll() }
  let inp = Input(target: pid, queue: queue)
  targetedInputs.append((pid, inp))
  return inp
}

/// `post` {pid, input}: the input message (`pointer`, `wheel`, `key`, `text`) for that process only.
func postTo(_ m: [String: Any], on queue: DispatchQueue) {
  guard let pid = (m["pid"] as? NSNumber)?.int32Value, pid > 0, pid != getpid(), let inner = m["input"] as? [String: Any] else { return }
  queue.async { targetedInput(pid, queue).handle(inner) }
}

/// The on-screen windows, front to back, as the window server lists them: not this helper's, not nearly
/// transparent ones. Needs no grant (titles need Screen Recording).
struct ListedWindow {
  let id: UInt32
  let pid: pid_t
  let owner: String?
  let title: String?
  let bounds: CGRect
  let layer: Int
  let sharing: Int
}

func listedWindows() -> [ListedWindow] {
  guard let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]]
  else { return [] }
  let me = getpid()
  var out: [ListedWindow] = []
  for w in list {
    guard let id = (w[kCGWindowNumber as String] as? NSNumber)?.uint32Value,
      let pid = (w[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value, pid != me,
      let b = w[kCGWindowBounds as String] as? NSDictionary, let r = CGRect(dictionaryRepresentation: b)
    else { continue }
    if let a = w[kCGWindowAlpha as String] as? NSNumber, a.doubleValue < 0.05 { continue }
    out.append(
      ListedWindow(
        id: id, pid: pid, owner: w[kCGWindowOwnerName as String] as? String, title: clipText(w[kCGWindowName as String] as? String),
        bounds: r, layer: (w[kCGWindowLayer as String] as? NSNumber)?.intValue ?? 0,
        sharing: (w[kCGWindowSharingState as String] as? NSNumber)?.intValue ?? 1))
  }
  // As in windowListFront: a window no capture shows (Live Desk's overlay) is not one the person sees.
  if out.contains(where: { $0.sharing != 0 }) { out.removeAll { $0.sharing == 0 } }
  return out
}

/// The target's frontmost window that contains `p` (global points), whatever lies over it.
func windowOf(_ pid: pid_t, at p: CGPoint) -> UInt32? {
  listedWindows().first { $0.pid == pid && $0.bounds.contains(p) }?.id
}

/// Whether the focused element of the app `pid` is a secure text field (false when it cannot be told).
func targetSecureFocus(_ pid: pid_t) -> Bool {
  guard AXIsProcessTrusted() else { return false }
  let app = AXUIElementCreateApplication(pid)
  AXUIElementSetMessagingTimeout(app, axMessagingTimeout)
  var v: CFTypeRef?
  guard AXUIElementCopyAttributeValue(app, kAXFocusedUIElementAttribute as CFString, &v) == .success, let v,
    CFGetTypeID(v) == AXUIElementGetTypeID()
  else { return false }
  return RealAx(v as! AXUIElement).attribute(kAXSubroleAttribute) as? String == kAXSecureTextFieldSubrole
}

// MARK: - sources

/// The real screen through ScreenCaptureKit: a display or a window. A switch stops the stream and starts
/// one with the new filter and size; a window that closes, or a display that goes away, falls back to
/// the main display with a reason instead of ending the session.
final class ScreenSource: NSObject, SCStreamOutput, SCStreamDelegate, CaptureSource {
  let pipeline: Pipeline
  var stream: SCStream?
  var fps: Int
  /// A window target's size in points, to notice a resize.
  var windowSize = CGSize.zero
  var watch: DispatchSourceTimer?

  init(pipeline: Pipeline, fps: Int) {
    self.pipeline = pipeline
    self.fps = fps
  }

  /// What `target` resolves to now: its filter and its size in pixels; the main display (and why) when it
  /// is not there.
  func resolve(_ target: Target, _ content: SCShareableContent) -> (Target, SCContentFilter, Int, Int, String?)? {
    let main = CGMainDisplayID()
    func mainDisplay(_ why: String?) -> (Target, SCContentFilter, Int, Int, String?)? {
      guard let d = content.displays.first(where: { $0.displayID == main }) ?? content.displays.first else { return nil }
      let (w, h) = displayPixels(d.displayID)
      return (.display(d.displayID), SCContentFilter(display: d, excludingWindows: []), w, h, why)
    }
    switch target {
    case .display(let id):
      guard let d = content.displays.first(where: { $0.displayID == id }) else { return mainDisplay("no display \(id)") }
      let (w, h) = displayPixels(id)
      return (target, SCContentFilter(display: d, excludingWindows: []), w, h, nil)
    case .window(let id):
      guard let w = content.windows.first(where: { $0.windowID == id }) else { return mainDisplay("no window \(id)") }
      let filter = SCContentFilter(desktopIndependentWindow: w)
      var scale = 1.0
      if #available(macOS 14.0, *) {
        scale = Double(filter.pointPixelScale)
      } else {
        let (pw, _) = mainDisplayPixels()
        scale = Double(pw) / max(1, Double(CGDisplayBounds(main).width))
      }
      windowSize = w.frame.size
      return (target, filter, Int(w.frame.width * scale), Int(w.frame.height * scale), nil)
    }
  }

  func start(_ want: Target, ready: @escaping (String?) -> Void) {
    open(want, reason: nil, first: true, ready: ready)
  }

  func switchTo(_ target: Target, reason: String?) {
    open(target, reason: reason, first: false, ready: { _ in })
  }

  private func open(_ want: Target, reason: String?, first: Bool, ready: @escaping (String?) -> Void) {
    SCShareableContent.getExcludingDesktopWindows(true, onScreenWindowsOnly: false) { content, error in
      guard let content, let (target, filter, w, h, why) = self.resolve(want, content) else {
        let msg = error?.localizedDescription ?? "no display to capture"
        if first { finish(2, error: "cannot list the screens: \(msg)") }
        diag("cannot switch to \(want.name): \(msg)")
        return
      }
      let (sw, sh) = pictureSize(w, h, self.pipeline.maxWidth)
      let cfg = self.configuration(width: sw, height: sh)
      let old = self.stream
      self.stream = nil
      old?.stopCapture { _ in }
      let stream = SCStream(filter: filter, configuration: cfg, delegate: self)
      do {
        try stream.addStreamOutput(self, type: .screen, sampleHandlerQueue: self.pipeline.work)
      } catch {
        finish(2, error: "cannot read the screen: \(error.localizedDescription)")
      }
      self.stream = stream
      setSnapFilter(filter, w, h)
      self.pipeline.work.async {
        // The new size before the first picture of it arrives.
        if first {
          self.pipeline.resize(to: target, sourceWidth: w, sourceHeight: h)
        } else {
          self.pipeline.switched(to: target, sourceWidth: w, sourceHeight: h, reason: why ?? reason)
        }
      }
      stream.startCapture { error in
        if let error {
          if first || target == .display(CGMainDisplayID()) {
            finish(2, error: "cannot start the screen capture: \(error.localizedDescription)")
          }
          self.fallBack("the capture of \(target.name) did not start: \(error.localizedDescription)")
          return
        }
        if first { ready(why) }
      }
      self.watchWindow(target)
    }
  }

  /// A window target is checked once a second: closed falls back to the main display, resized
  /// restarts the capture at the new size.
  func watchWindow(_ target: Target) {
    watch?.cancel()
    watch = nil
    guard case .window(let id) = target else { return }
    let t = DispatchSource.makeTimerSource(queue: pipeline.work)
    t.schedule(deadline: .now() + 1, repeating: 1)
    t.setEventHandler { [weak self] in
      guard let self, self.pipeline.target == target else { return }
      guard let (frame, _) = liveWindow(id) else {
        self.watch?.cancel()
        self.watch = nil
        self.fallBack("window closed")
        return
      }
      if abs(frame.width - self.windowSize.width) > 1 || abs(frame.height - self.windowSize.height) > 1 {
        self.windowSize = frame.size
        self.switchTo(target, reason: "resized")
      }
    }
    t.resume()
    watch = t
  }

  func fallBack(_ reason: String) {
    switchTo(.display(CGMainDisplayID()), reason: reason)
  }

  /// The stream's settings: the picture's size, the frame rate, and the cursor drawn in unless the
  /// viewer draws it (`cursor` with `local`).
  func configuration(width: Int, height: Int) -> SCStreamConfiguration {
    let cfg = SCStreamConfiguration()
    cfg.width = width
    cfg.height = height
    cfg.pixelFormat = kCVPixelFormatType_32BGRA
    cfg.colorSpaceName = CGColorSpace.sRGB
    cfg.showsCursor = !cursorLocal
    cfg.minimumFrameInterval = CMTime(value: 1, timescale: CMTimeScale(fps))
    cfg.queueDepth = 4
    return cfg
  }

  func setFps(_ fps: Int) {
    self.fps = fps
    guard let stream else { return }
    // The pipeline drops by time as well, so a refusal here only costs some wasted captures.
    stream.updateConfiguration(configuration(width: pipeline.width, height: pipeline.height)) { error in
      if let error { diag("the frame rate was not changed on the stream: \(error.localizedDescription)") }
    }
  }

  func setCursorShown(_ shown: Bool) {
    guard let stream else { return }
    stream.updateConfiguration(configuration(width: pipeline.width, height: pipeline.height)) { error in
      if let error { diag("the cursor was not \(shown ? "shown" : "hidden") on the stream: \(error.localizedDescription)") }
    }
  }

  func listSources(_ done: @escaping ([String: Any]) -> Void) { sourcesAnswer(done) }

  func stream(_ stream: SCStream, didOutputSampleBuffer sb: CMSampleBuffer, of type: SCStreamOutputType) {
    guard type == .screen, sb.isValid, stream === self.stream else { return }
    // Only complete frames carry a new picture; idle, blank, suspended and started ones do not.
    guard let atts = CMSampleBufferGetSampleAttachmentsArray(sb, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]],
      let info = atts.first, let raw = info[.status] as? Int, SCFrameStatus(rawValue: raw) == .complete,
      let pb = CMSampleBufferGetImageBuffer(sb)
    else { return }
    pipeline.submit(pb)
  }

  func stream(_ stream: SCStream, didStopWithError error: Error) {
    guard stream === self.stream else { return }
    let ns = error as NSError
    let why = "the capture stopped: \(ns.localizedDescription) (\(ns.domain) \(ns.code))"
    pipeline.work.async {
      // Another source than the main display: back to the main display. The main display: the end.
      if case .window = self.pipeline.target {
        self.fallBack("window closed")
      } else if self.pipeline.target != .display(CGMainDisplayID()) {
        self.fallBack(why)
      } else {
        finish(2, error: "the screen capture stopped: \(ns.localizedDescription) (\(ns.domain) \(ns.code))")
      }
    }
  }
}

/// Synthetic frames for tests: busy blocks (so the encoder meets its bitrate), a moving bar and the
/// frame counter in binary, at --fps. Needs no permission. With --fake-sources it stands in for two
/// displays and two windows; window 102 closes a second and a half after it is chosen.
final class TestPattern: CaptureSource {
  static let displays = [
    DisplayInfo(id: 1, name: "Test Display", width: 1920, height: 1080, pixelWidth: 1920, pixelHeight: 1080, main: true),
    DisplayInfo(id: 2, name: "Test Retina", width: 1440, height: 900, pixelWidth: 2880, pixelHeight: 1800, main: false),
  ]
  static let windows = [
    WindowInfo(id: 101, app: "Test App", title: "Notes", width: 800, height: 600, onScreen: true),
    WindowInfo(id: 102, app: "Test App", title: "Closes soon", width: 640, height: 480, onScreen: true),
  ]

  let pipeline: Pipeline
  let fake: Bool
  var pool: CVPixelBufferPool?
  var timer: DispatchSourceTimer?
  var closer: DispatchWorkItem?
  var n: UInt32 = 0
  var seed: UInt32 = 0x1234_5678

  init(pipeline: Pipeline, fake: Bool) {
    self.pipeline = pipeline
    self.fake = fake
    makePool()
  }

  /// The size of a target in pixels; nil when this pattern has no such source.
  static func size(_ t: Target, fake: Bool) -> (Int, Int)? {
    switch t {
    case .display(let id):
      guard let d = displays.first(where: { $0.id == id }), fake || d.main else { return nil }
      return (d.pixelWidth, d.pixelHeight)
    case .window(let id):
      guard fake, let w = windows.first(where: { $0.id == id }) else { return nil }
      return (w.width, w.height)
    }
  }

  func makePool() {
    let attrs: [CFString: Any] = [
      kCVPixelBufferPixelFormatTypeKey: kCVPixelFormatType_32BGRA,
      kCVPixelBufferWidthKey: pipeline.width,
      kCVPixelBufferHeightKey: pipeline.height,
      kCVPixelBufferIOSurfacePropertiesKey: [:] as CFDictionary,
    ]
    pool = nil
    CVPixelBufferPoolCreate(nil, nil, attrs as CFDictionary, &pool)
  }

  func start(fps: Int) {
    timer?.cancel()
    let t = DispatchSource.makeTimerSource(queue: pipeline.work)
    t.schedule(deadline: .now(), repeating: 1.0 / Double(fps))
    t.setEventHandler { [self] in
      if let pb = draw() { pipeline.submit(pb) }
    }
    t.resume()
    timer = t
  }

  func setFps(_ fps: Int) { start(fps: fps) }

  /// The pattern draws no cursor of its own: nothing to hide.
  func setCursorShown(_ shown: Bool) {}

  func switchTo(_ target: Target, reason: String?) {
    closer?.cancel()
    closer = nil
    var t = target
    var why = reason
    if TestPattern.size(target, fake: fake) == nil {
      why = "no \(target.name)"
      t = .display(1)
    }
    let (w, h) = TestPattern.size(t, fake: fake)!
    pipeline.switched(to: t, sourceWidth: w, sourceHeight: h, reason: why)
    makePool()
    if t == .window(102) {
      let item = DispatchWorkItem { [weak self] in self?.switchTo(.display(1), reason: "window closed") }
      closer = item
      pipeline.work.asyncAfter(deadline: .now() + 1.5, execute: item)
    }
  }

  func listSources(_ done: @escaping ([String: Any]) -> Void) {
    done(TestPattern.answer(fake: fake))
  }

  static func answer(fake: Bool) -> [String: Any] {
    [
      "type": "sources", "displays": displays.filter { fake || $0.main }.map(\.json),
      "windows": fake ? windows.map(\.json) : [Any](),
    ]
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
      for x in barX..<min(barX + 24, w) { line[x] = 0xFFFF_FFFF }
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

// MARK: - Live Desk: the sharp screenshot, the accessibility tree, the person's own input

// docs/livedesk.md#reading-the-screen-three-layers and docs/desktop.md#live-desk-commands. None of this
// runs on the capture's queue (`pipeline.work`) or the input queue: `snap` encodes on `snapQueue`, `ax`
// runs on `axQueue` (an app that does not answer blocks only the next `ax`), the input watch has a
// thread and a run loop of its own. So frames keep flowing whatever these do.

let snapQueue = DispatchQueue(label: "space.desktop.snap")
let axQueue = DispatchQueue(label: "space.desktop.ax")

/// A snap's JPEG at most this big (base64 adds a third): ai-space ends a helper whose record passes 16 MB.
let maxSnapBytes = 9_000_000

/// The real screen's current filter and its size in pixels (set by ScreenSource), for `snap`.
let snapLock = NSLock()
var snapFilter: (filter: SCContentFilter, width: Int, height: Int)?

func setSnapFilter(_ f: SCContentFilter, _ w: Int, _ h: Int) {
  snapLock.lock()
  snapFilter = (f, w, h)
  snapLock.unlock()
}

func readSnapFilter() -> (filter: SCContentFilter, width: Int, height: Int)? {
  snapLock.lock()
  defer { snapLock.unlock() }
  return snapFilter
}

/// The `snap` answer for an image already at its size.
func snapReply(_ id: String, _ image: CGImage) {
  var quality = 0.85
  var out = encodeJpeg(image, quality: quality)
  // A huge display at full width: less quality rather than a record ai-space refuses.
  while let o = out, o.count > maxSnapBytes, quality > 0.4 {
    quality -= 0.2
    out = encodeJpeg(image, quality: quality)
  }
  guard let o = out, o.count <= maxSnapBytes else {
    event(["type": "snap", "id": id, "error": "the picture could not be encoded small enough"])
    return
  }
  event(["type": "snap", "id": id, "width": image.width, "height": image.height, "jpeg": o.base64EncodedString()])
}

/// `snap`: one sharp JPEG of what is being captured, at most `maxWidth` wide, whatever the stream's mode,
/// pacing or hold. The real screen is grabbed anew at the source's own pixels (ScreenCaptureKit's
/// screenshot, macOS 14 and later); the test pattern, or an older macOS, gives the newest picture of the
/// stream (at most the stream's width).
func snap(_ m: [String: Any]) {
  guard let id = m["id"] as? String else { return }
  let maxWidth = min(max((m["maxWidth"] as? NSNumber)?.intValue ?? 1920, 64), 16384)
  if !opts.testPattern, #available(macOS 14.0, *), let (filter, w, h) = readSnapFilter() {
    let cfg = SCStreamConfiguration()
    let (sw, sh) = scaled(w, h, maxWidth)
    cfg.width = sw
    cfg.height = sh
    cfg.pixelFormat = kCVPixelFormatType_32BGRA
    cfg.colorSpaceName = CGColorSpace.sRGB
    cfg.showsCursor = true
    SCScreenshotManager.captureImage(contentFilter: filter, configuration: cfg) { image, error in
      snapQueue.async {
        if let image {
          snapReply(id, scaledImage(image, maxWidth))
        } else {
          diag("the screenshot failed (\(error?.localizedDescription ?? "unknown")): the stream's picture instead")
          snapFromStream(id, maxWidth)
        }
      }
    }
    return
  }
  snapFromStream(id, maxWidth)
}

/// An image no wider than `maxWidth` (the screenshot may come back at the display's own size).
func scaledImage(_ image: CGImage, _ maxWidth: Int) -> CGImage {
  guard image.width > maxWidth else { return image }
  let (w, h) = scaled(image.width, image.height, maxWidth)
  let info = CGImageAlphaInfo.noneSkipFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue
  guard let ctx = CGContext(data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: 0, space: srgb, bitmapInfo: info)
  else { return image }
  ctx.interpolationQuality = .high
  ctx.draw(image, in: CGRect(x: 0, y: 0, width: w, height: h))
  return ctx.makeImage() ?? image
}

/// The stream's newest picture (kept while held too), encoded on `snapQueue`.
func snapFromStream(_ id: String, _ maxWidth: Int) {
  pipeline.work.async {
    let latest = pipeline.latest
    snapQueue.async {
      guard let pb = latest else {
        event(["type": "snap", "id": id, "error": "no picture yet"])
        return
      }
      CVPixelBufferLockBaseAddress(pb, .readOnly)
      defer { CVPixelBufferUnlockBaseAddress(pb, .readOnly) }
      guard let image = pixelImage(pb) else {
        event(["type": "snap", "id": id, "error": "the picture could not be read"])
        return
      }
      snapReply(id, scaledImage(image, maxWidth))
    }
  }
}

// The accessibility tree (docs/livedesk.md#the-accessibility-tree).

struct AxFail: Error {
  let code: String
  let message: String
  init(_ code: String, _ message: String) {
    self.code = code
    self.message = message
  }
}

/// Every call to one app waits at most this long (AXUIElementSetMessagingTimeout, set per element).
let axMessagingTimeout: Float = 1.5
/// A whole snapshot takes at most about this long, then answers TIMEOUT.
let axDeadline = 4.0
let axMaxDepth = 40
let axTextMax = 200

/// An AXError as the wire's code.
func axFail(_ e: AXError) -> AxFail? {
  switch e {
  case .success: return nil
  case .apiDisabled: return AxFail("NO_PERMISSION", "Accessibility is not granted to \(identity == "helper" ? "AI Space Screen" : "bun")")
  case .invalidUIElement: return AxFail("STALE_REF", "the element is gone")
  case .cannotComplete: return AxFail("TIMEOUT", "the app did not answer in time")
  case .actionUnsupported, .attributeUnsupported, .notImplemented, .parameterizedAttributeUnsupported:
    return AxFail("UNSUPPORTED", "the element does not support that (AXError \(e.rawValue))")
  default: return AxFail("FAILED", "AXError \(e.rawValue)")
  }
}

func clipText(_ s: String?) -> String? {
  guard let s else { return nil }
  let t = s.trimmingCharacters(in: .whitespacesAndNewlines)
  return t.isEmpty ? nil : String(t.prefix(axTextMax))
}

/// What one element says about itself, already in the wire's terms.
struct AxAttrs {
  var role = "AXUnknown"
  var subrole: String?
  var name: String?
  /// Strings and numbers only, never a secure text field's.
  var value: String?
  var numeric = false
  var frame: CGRect?
  var focused: Bool?
  var enabled: Bool?
  /// AxAction names.
  var actions: [String] = []
  var children: [AxSource] = []

  var secure: Bool { subrole == kAXSecureTextFieldSubrole }
  /// What a ref's element must still be when it is acted on.
  var roleKey: String { role + "/" + (subrole ?? "") }
}

/// AX action names and settable attributes as the wire's actions, in a fixed order.
func wireActions(_ axNames: [String], valueSettable: Bool, focusSettable: Bool, selectSettable: Bool = false) -> [String] {
  var out: [String] = []
  if axNames.contains(kAXPressAction) { out.append("press") }
  if focusSettable { out.append("focus") }
  if valueSettable { out.append("setValue") }
  if axNames.contains(kAXShowMenuAction) { out.append("showMenu") }
  if axNames.contains(kAXIncrementAction) { out.append("increment") }
  if axNames.contains(kAXDecrementAction) { out.append("decrement") }
  if axNames.contains("AXScrollToVisible") { out.append("scrollTo") }
  if selectSettable || axNames.contains(kAXPickAction) { out.append("select") }
  if axNames.contains(kAXConfirmAction) { out.append("confirm") }
  if axNames.contains(kAXRaiseAction) { out.append("raise") }
  return out
}

/// Roles whose `AXSelected` is worth asking about (a row of a table or an outline, a cell): `select`.
let selectRoles: Set<String> = [kAXRowRole, kAXCellRole]

/// The wire's action as the AX action it performs (focus and setValue set attributes instead).
let axActionNames: [String: String] = [
  "press": kAXPressAction, "showMenu": kAXShowMenuAction, "increment": kAXIncrementAction,
  "decrement": kAXDecrementAction, "scrollTo": "AXScrollToVisible", "confirm": kAXConfirmAction, "raise": kAXRaiseAction,
]

/// An element of the tree: the real AXUIElement, or the fake one the tests drive.
protocol AxSource: AnyObject {
  func read() throws -> AxAttrs
  /// The role and subrole now (`AxAttrs.roleKey`); throws STALE_REF when the element is gone.
  func liveRole() throws -> String
  func perform(_ axAction: String) -> AxFail?
  func set(_ attribute: String, _ value: CFTypeRef) -> AxFail?
  /// The value now, whole and as the app gives it (strings, numbers as text); nil when there is none.
  func valueNow() -> String?
}

/// Roles whose focus is worth offering even without an action.
let focusRoles: Set<String> = [
  kAXTextFieldRole, kAXTextAreaRole, kAXComboBoxRole, kAXListRole, kAXTableRole, kAXOutlineRole, "AXWebArea",
  "AXSearchField",
]

final class RealAx: AxSource {
  static let names = [
    kAXRoleAttribute, kAXSubroleAttribute, kAXTitleAttribute, kAXDescriptionAttribute, kAXValueAttribute,
    kAXTitleUIElementAttribute, kAXPositionAttribute, kAXSizeAttribute, kAXFocusedAttribute, kAXEnabledAttribute,
    kAXChildrenAttribute,
  ] as CFArray

  let el: AXUIElement

  init(_ el: AXUIElement) {
    self.el = el
    AXUIElementSetMessagingTimeout(el, axMessagingTimeout)
  }

  static func isAxError(_ x: AnyObject) -> Bool {
    CFGetTypeID(x) == AXValueGetTypeID() && AXValueGetType(x as! AXValue) == .axError
  }

  func attribute(_ name: String) -> AnyObject? {
    var v: CFTypeRef?
    guard AXUIElementCopyAttributeValue(el, name as CFString, &v) == .success, let v else { return nil }
    return v
  }

  func settable(_ name: String) -> Bool {
    var b: DarwinBoolean = false
    return AXUIElementIsAttributeSettable(el, name as CFString, &b) == .success && b.boolValue
  }

  func read() throws -> AxAttrs {
    // One round trip for the attributes, two or three more for the actions and what can be set.
    var raw: CFArray?
    if let f = axFail(AXUIElementCopyMultipleAttributeValues(el, RealAx.names, AXCopyMultipleAttributeOptions(rawValue: 0), &raw)) {
      throw f
    }
    let vals = (raw as? [AnyObject]) ?? []
    func v(_ i: Int) -> AnyObject? {
      guard i < vals.count else { return nil }
      let x = vals[i]
      if x is NSNull || RealAx.isAxError(x) { return nil }
      return x
    }
    var a = AxAttrs()
    a.role = v(0) as? String ?? "AXUnknown"
    a.subrole = v(1) as? String
    a.name = clipText(v(2) as? String) ?? clipText(v(3) as? String)
    if a.name == nil, let t = v(5), CFGetTypeID(t) == AXUIElementGetTypeID() {
      let label = RealAx(t as! AXUIElement)
      a.name = clipText(label.attribute(kAXValueAttribute) as? String) ?? clipText(label.attribute(kAXTitleAttribute) as? String)
    }
    let hasValue = v(4) != nil
    if !a.secure, let value = v(4) {
      if CFGetTypeID(value) == CFStringGetTypeID() {
        a.value = clipText(value as? String)
      } else if CFGetTypeID(value) == CFNumberGetTypeID(), let n = value as? NSNumber {
        a.value = n.stringValue
        a.numeric = true
      }
    }
    if let p = v(6), let s = v(7), CFGetTypeID(p) == AXValueGetTypeID(), CFGetTypeID(s) == AXValueGetTypeID() {
      var pt = CGPoint.zero
      var sz = CGSize.zero
      if AXValueGetValue(p as! AXValue, .cgPoint, &pt), AXValueGetValue(s as! AXValue, .cgSize, &sz) {
        a.frame = CGRect(origin: pt, size: sz)
      }
    }
    a.focused = v(8) as? Bool
    a.enabled = v(9) as? Bool
    if let kids = v(10) as? [AXUIElement] { a.children = kids.map { RealAx($0) } }
    var names: CFArray?
    let actions = AXUIElementCopyActionNames(el, &names) == .success ? (names as? [String] ?? []) : []
    let valueSettable = (hasValue || a.secure) && settable(kAXValueAttribute)
    let focusSettable = (!actions.isEmpty || valueSettable || focusRoles.contains(a.role)) && settable(kAXFocusedAttribute)
    let selectSettable = selectRoles.contains(a.role) && settable(kAXSelectedAttribute)
    a.actions = wireActions(actions, valueSettable: valueSettable, focusSettable: focusSettable, selectSettable: selectSettable)
    return a
  }

  func liveRole() throws -> String {
    var v: CFTypeRef?
    let e = AXUIElementCopyAttributeValue(el, kAXRoleAttribute as CFString, &v)
    if let f = axFail(e) { throw f.code == "UNSUPPORTED" ? AxFail("STALE_REF", "the element is gone") : f }
    return ((v as? String) ?? "AXUnknown") + "/" + ((attribute(kAXSubroleAttribute) as? String) ?? "")
  }

  func perform(_ axAction: String) -> AxFail? { axFail(AXUIElementPerformAction(el, axAction as CFString)) }

  func set(_ attribute: String, _ value: CFTypeRef) -> AxFail? { axFail(AXUIElementSetAttributeValue(el, attribute as CFString, value)) }

  func valueNow() -> String? {
    let v = attribute(kAXValueAttribute)
    if let s = v as? String { return s }
    if let n = v as? NSNumber { return n.stringValue }
    return nil
  }
}

/// A stand-in tree for the tests (`--test-pattern --fake-ax`): no app is read or touched.
final class FakeAx: AxSource {
  let role: String
  var subrole: String?
  var name: String?
  var value: String?
  var numeric = false
  var frame: CGRect?
  var focused: Bool?
  var enabled: Bool?
  var axActions: [String]
  var valueSettable: Bool
  var focusSettable: Bool
  var selectSettable = false
  var selected = false
  var kids: [FakeAx]
  var dead = false
  /// Microseconds each read takes (an app that answers slowly).
  var slow: UInt32 = 0
  var onPress: (() -> Void)?

  init(
    _ role: String, _ name: String? = nil, subrole: String? = nil, value: String? = nil, numeric: Bool = false,
    frame: CGRect? = nil, actions: [String] = [], valueSettable: Bool = false, focusSettable: Bool = false,
    enabled: Bool? = nil, focused: Bool? = nil, kids: [FakeAx] = []
  ) {
    self.role = role
    self.name = name
    self.subrole = subrole
    self.value = value
    self.numeric = numeric
    self.frame = frame
    self.axActions = actions
    self.valueSettable = valueSettable
    self.focusSettable = focusSettable
    self.enabled = enabled
    self.focused = focused
    self.kids = kids
  }

  func read() throws -> AxAttrs {
    if slow > 0 { usleep(slow) }
    if dead { throw AxFail("STALE_REF", "the element is gone") }
    var a = AxAttrs()
    a.role = role
    a.subrole = subrole
    a.name = name
    if !a.secure {
      a.value = value
      a.numeric = numeric
    }
    a.frame = frame
    a.focused = focused
    a.enabled = enabled
    a.children = kids.filter { !$0.dead }
    a.actions = wireActions(axActions, valueSettable: valueSettable, focusSettable: focusSettable, selectSettable: selectSettable)
    return a
  }

  func liveRole() throws -> String {
    if dead { throw AxFail("STALE_REF", "the element is gone") }
    return role + "/" + (subrole ?? "")
  }

  func perform(_ axAction: String) -> AxFail? {
    if dead { return AxFail("STALE_REF", "the element is gone") }
    guard axActions.contains(axAction) else { return AxFail("UNSUPPORTED", "the element does not support that") }
    if axAction == kAXPressAction { onPress?() }
    return nil
  }

  func set(_ attribute: String, _ value: CFTypeRef) -> AxFail? {
    if dead { return AxFail("STALE_REF", "the element is gone") }
    if attribute == kAXValueAttribute {
      if let s = value as? String { self.value = s } else if let n = value as? NSNumber { self.value = n.stringValue }
    } else if attribute == kAXFocusedAttribute {
      focused = true
      fakeFocused = self
    } else if attribute == kAXSelectedAttribute {
      guard selectSettable else { return AxFail("UNSUPPORTED", "the element cannot be selected") }
      selected = true
    }
    return nil
  }

  func valueNow() -> String? { dead ? nil : value }
}

/// The fake element with the keyboard focus (the last one `focus` was acted on), for `ax` `focused`.
var fakeFocused: FakeAx?

/// The fake apps: "Test App" (a window with the controls the tests need, and a menu bar) and "Slow App"
/// (every element takes 0.4 s, so a snapshot runs past the deadline).
struct FakeApp {
  let name: String
  let bundle: String
  /// A made-up process id (`open`, `at`, `focused` by pid); nothing is ever posted to it.
  let pid: pid_t
  let window: FakeAx
  let menuBar: FakeAx?
}

let fakeApps: [FakeApp] = {
  let r = { (x: Double, y: Double, w: Double, h: Double) in CGRect(x: x, y: y, width: w, height: h) }
  let row1 = FakeAx(kAXRowRole, "Row 1", frame: r(120, 430, 200, 24), actions: [kAXPressAction])
  row1.selectSettable = true
  let row2 = FakeAx(kAXButtonRole, "Row 2", frame: r(120, 460, 200, 24), actions: [kAXPressAction])
  let delete = FakeAx(kAXButtonRole, "Delete row 2", frame: r(340, 460, 120, 24), actions: [kAXPressAction])
  delete.onPress = { row2.dead = true }
  let window = FakeAx(
    kAXWindowRole, "Notes", frame: r(100, 100, 800, 600), focused: true,
    kids: [
      FakeAx(
        kAXGroupRole, frame: r(100, 100, 800, 60),
        kids: [
          FakeAx(kAXGroupRole, kids: [FakeAx(kAXButtonRole, "Save", frame: r(120, 120, 80, 30), actions: [kAXPressAction])])
        ]),
      FakeAx(kAXTextFieldRole, "Title", value: "Hello", frame: r(120, 180, 300, 24), valueSettable: true, focusSettable: true),
      FakeAx(
        kAXTextFieldRole, "Password", subrole: kAXSecureTextFieldSubrole, value: "hunter2", frame: r(120, 220, 300, 24),
        valueSettable: true, focusSettable: true),
      FakeAx(
        kAXSliderRole, "Volume", value: "5", numeric: true, frame: r(120, 260, 200, 20),
        actions: [kAXIncrementAction, kAXDecrementAction], valueSettable: true),
      FakeAx(kAXStaticTextRole, value: "Just a label", frame: r(120, 300, 200, 20)),
      FakeAx(
        kAXGroupRole, "Rows", frame: r(100, 400, 800, 100),
        kids: [row1, row2, delete]),
      FakeAx(kAXButtonRole, "Off screen", frame: r(3000, 3000, 50, 50), actions: [kAXPressAction, kAXConfirmAction]),
      FakeAx(kAXButtonRole, "Disabled", frame: r(120, 520, 80, 24), actions: [kAXPressAction], enabled: false),
    ])
  let menuBar = FakeAx(
    kAXMenuBarRole, frame: r(0, 0, 1920, 24),
    kids: [
      FakeAx(
        kAXMenuBarItemRole, "File", frame: r(40, 0, 40, 24), actions: [kAXPressAction],
        kids: [FakeAx(kAXMenuRole, kids: [FakeAx(kAXMenuItemRole, "New", actions: [kAXPressAction])])])
    ])
  let slowWindow = FakeAx(
    kAXWindowRole, "Slow", frame: r(0, 0, 400, 400),
    kids: (1...12).map { FakeAx(kAXButtonRole, "Button \($0)", frame: r(10, Double($0) * 30, 80, 24), actions: [kAXPressAction]) })
  for k in slowWindow.kids { k.slow = 400_000 }
  return [
    FakeApp(name: "Test App", bundle: "dev.ai-space.test-app", pid: 4242, window: window, menuBar: menuBar),
    FakeApp(name: "Slow App", bundle: "dev.ai-space.slow-app", pid: 4243, window: slowWindow, menuBar: nil),
  ]
}()

/// What a snapshot starts from: the app, its focused window and its menu bar.
struct AxTarget {
  let app: String
  let bundle: String?
  let window: AxSource?
  let windowTitle: String?
  let menuBar: AxSource?
}

func axTrusted() -> Bool {
  if opts.testPattern && opts.fakeAx { return !opts.fakeAxDenied }
  return AXIsProcessTrusted()
}

// The frontmost app (docs/desktop.md#live-desk-commands). NSWorkspace's frontmostApplication goes stale
// here (this process runs no run loop), and the system-wide AXFocusedApplication asks the app in front,
// which a slow app (Electron) or Spotlight leaves unanswered. So the window server's list says which
// app is in front, and accessibility, asked with a short timeout, only corrects it when it answers.

/// Each accessibility question `front` asks waits at most this long, so it answers well under a second.
let axFrontTimeout: Float = 0.3

struct FrontApp {
  let pid: pid_t
  let name: String
  let bundle: String?
  /// The front window's title as the window list gives it (absent without Screen Recording).
  let listTitle: String?
}

/// The app of the frontmost ordinary window: the window list is ordered front to back, and layer 0 is
/// where apps' windows are, full screen ones too (the menu bar, the Dock, panels and overlays such as
/// Live Desk's sit above it). Needs no grant. Of the windows there, the first whose app is active wins,
/// else the first one (an app can keep a small window above the active app's for a moment).
func windowListFront() -> FrontApp? {
  guard let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]]
  else { return nil }
  let me = getpid()
  var candidates: [(pid: pid_t, owner: String?, title: String?, sharing: Int)] = []
  for w in list {
    guard (w[kCGWindowLayer as String] as? NSNumber)?.intValue == 0,
      let pid = (w[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value, pid != me
    else { continue }
    if let a = w[kCGWindowAlpha as String] as? NSNumber, a.doubleValue < 0.05 { continue }
    guard let b = w[kCGWindowBounds as String] as? NSDictionary, let r = CGRect(dictionaryRepresentation: b),
      r.width >= 32, r.height >= 32
    else { continue }
    candidates.append(
      (pid, w[kCGWindowOwnerName as String] as? String, clipText(w[kCGWindowName as String] as? String),
       (w[kCGWindowSharingState as String] as? NSNumber)?.intValue ?? 1))
  }
  // A window no capture may show (content protected, as Live Desk's overlay is) is never the one the
  // person works in. Without Screen Recording every other app's window reads 0 here, so the state counts
  // only when some window says otherwise.
  if candidates.contains(where: { $0.sharing != 0 }) { candidates.removeAll { $0.sharing == 0 } }
  var first: FrontApp?
  for c in candidates {
    // A fresh NSRunningApplication reads LaunchServices now, so its isActive is not stale.
    let running = NSRunningApplication(processIdentifier: c.pid)
    if running?.activationPolicy == .prohibited { continue }
    let app = FrontApp(
      pid: c.pid, name: running?.localizedName ?? c.owner ?? "pid \(c.pid)", bundle: running?.bundleIdentifier, listTitle: c.title)
    if running?.isActive == true { return app }
    if first == nil { first = app }
  }
  return first
}

/// The app the system-wide element says has the focus, when it answers within `axFrontTimeout`; nil
/// otherwise (no grant, no answer, nothing focused). `slow`: it did not answer in time.
func axFocusedPid() -> (pid: pid_t?, slow: Bool) {
  let system = AXUIElementCreateSystemWide()
  AXUIElementSetMessagingTimeout(system, axFrontTimeout)
  var v: CFTypeRef?
  let e = AXUIElementCopyAttributeValue(system, kAXFocusedApplicationAttribute as CFString, &v)
  var pid: pid_t = 0
  guard e == .success, let v, CFGetTypeID(v) == AXUIElementGetTypeID(), AXUIElementGetPid(v as! AXUIElement, &pid) == .success,
    pid > 0, pid != getpid()
  else { return (nil, e == .cannotComplete) }
  return (pid, false)
}

/// The frontmost app: the window list's, unless accessibility answers in time with another one (the
/// app with the keyboard focus: Spotlight, an app with no window, a panel). `axSlow`: accessibility did
/// not answer, so asking that app more is not worth it.
func frontmost() throws -> (app: FrontApp, axSlow: Bool) {
  let listed = windowListFront()
  let (axPid, slow) = axTrusted() ? axFocusedPid() : (nil, false)
  if let axPid, axPid != listed?.pid {
    let running = NSRunningApplication(processIdentifier: axPid)
    return (FrontApp(pid: axPid, name: running?.localizedName ?? "pid \(axPid)", bundle: running?.bundleIdentifier, listTitle: nil), slow)
  }
  guard let listed else { throw AxFail("NOT_FOUND", "no app window is on screen and accessibility did not say which app has the focus") }
  return (listed, slow)
}

/// `ax` `front`: needs no Accessibility grant for the app and its bundle id (the window list); the
/// window's title comes from accessibility when it answers in time, else from the window list.
func axFront() throws -> [String: Any] {
  if opts.testPattern && opts.fakeAx {
    let app = fakeApps[0]
    var out: [String: Any] = ["app": app.name, "bundle": app.bundle, "pid": Int(app.pid)]
    if !opts.fakeAxDenied, let w = app.window.name { out["window"] = w }
    return out
  }
  let (f, slow) = try frontmost()
  var out: [String: Any] = ["app": f.name, "pid": Int(f.pid)]
  if let b = f.bundle { out["bundle"] = b }
  var title: String?
  if axTrusted() && !slow {
    let app = AXUIElementCreateApplication(f.pid)
    AXUIElementSetMessagingTimeout(app, axFrontTimeout)
    var w: CFTypeRef?
    if AXUIElementCopyAttributeValue(app, kAXFocusedWindowAttribute as CFString, &w) == .success, let w,
      CFGetTypeID(w) == AXUIElementGetTypeID()
    {
      let window = w as! AXUIElement
      AXUIElementSetMessagingTimeout(window, axFrontTimeout)
      var t: CFTypeRef?
      if AXUIElementCopyAttributeValue(window, kAXTitleAttribute as CFString, &t) == .success { title = clipText(t as? String) }
    }
  }
  if let t = title ?? f.listTitle { out["window"] = t }
  return out
}

/// The frontmost app (`frontmost`), or the running app with this name or bundle id.
func axTarget(_ named: String?) throws -> AxTarget {
  let want = named?.trimmingCharacters(in: .whitespaces).lowercased() ?? ""
  if opts.testPattern && opts.fakeAx {
    let app = want.isEmpty ? fakeApps[0] : fakeApps.first { $0.name.lowercased() == want || $0.bundle.lowercased() == want }
    guard let app else { throw AxFail("NOT_FOUND", "no running app named \(named ?? "")") }
    return AxTarget(app: app.name, bundle: app.bundle, window: app.window, windowTitle: app.window.name, menuBar: app.menuBar)
  }
  var pid: pid_t = 0
  if !want.isEmpty {
    guard
      let r = NSWorkspace.shared.runningApplications.first(where: {
        $0.localizedName?.lowercased() == want || $0.bundleIdentifier?.lowercased() == want
      })
    else { throw AxFail("NOT_FOUND", "no running app named \(named ?? "")") }
    pid = r.processIdentifier
  } else {
    pid = try frontmost().app.pid
  }
  let app = RealAx(AXUIElementCreateApplication(pid))
  let running = NSRunningApplication(processIdentifier: pid)
  let name = running?.localizedName ?? (app.attribute(kAXTitleAttribute) as? String) ?? "pid \(pid)"
  func element(_ x: AnyObject?) -> RealAx? {
    guard let x, CFGetTypeID(x) == AXUIElementGetTypeID() else { return nil }
    return RealAx(x as! AXUIElement)
  }
  let window =
    element(app.attribute(kAXFocusedWindowAttribute)) ?? element(app.attribute(kAXMainWindowAttribute))
    ?? (app.attribute(kAXWindowsAttribute) as? [AXUIElement])?.first.map { RealAx($0) }
  let title = window.flatMap { clipText($0.attribute(kAXTitleAttribute) as? String) }
  return AxTarget(
    app: name, bundle: running?.bundleIdentifier, window: window, windowTitle: title, menuBar: element(app.attribute(kAXMenuBarAttribute)))
}

/// The area `box` is a fraction of, in global points: the captured display or window.
func axRegion() -> CGRect {
  if opts.testPattern { return opts.fakeAx ? CGRect(x: 0, y: 0, width: 1920, height: 1080) : CGDisplayBounds(CGMainDisplayID()) }
  return captureRegion(readTarget().0)
}

/// [x, y, w, h] as fractions of `region`, the part inside it only; nil when none of it is.
func axBox(_ f: CGRect?, _ region: CGRect) -> [Double]? {
  guard let f, region.width > 0, region.height > 0 else { return nil }
  let i = f.intersection(region)
  guard !i.isNull, i.width > 0, i.height > 0 else { return nil }
  let r = { (v: Double) in (v * 10000).rounded() / 10000 }
  return [
    r((i.minX - region.minX) / region.width), r((i.minY - region.minY) / region.height), r(i.width / region.width),
    r(i.height / region.height),
  ]
}

/// A node as built, before refs are given out.
final class AxBuilt {
  let src: AxSource?
  let roleKey: String
  let role: String
  var name: String?
  var value: String?
  var numeric = false
  var secure = false
  var actions: [String] = []
  var box: [Double]?
  var focused = false
  var enabled = true
  var children: [AxBuilt] = []
  /// Gets a ref without an action, to be passed as `root`: the menu bar, a root, a container whose
  /// children were cut by `maxNodes`.
  var refAlways = false

  init(src: AxSource?, roleKey: String, role: String) {
    self.src = src
    self.roleKey = roleKey
    self.role = role
  }

  /// "AXButton" as "button"; a secure text field says so.
  static func wireRole(_ a: AxAttrs) -> String {
    if a.secure { return "securetextfield" }
    let r = a.role.hasPrefix("AX") ? String(a.role.dropFirst(2)) : a.role
    return r.lowercased()
  }
}

/// Walks the tree depth first under the deadline and the node budget.
final class AxWalker {
  let deadline: Double
  let interactive: Bool
  let maxNodes: Int
  let region: CGRect
  var count = 0
  var cut = false

  init(interactive: Bool, maxNodes: Int) {
    deadline = ProcessInfo.processInfo.systemUptime + axDeadline
    self.interactive = interactive
    self.maxNodes = maxNodes
    region = axRegion()
  }

  /// The node and what is kept below it; nil when the filter drops it. `force`: a root, always kept
  /// as itself.
  func build(_ s: AxSource, depth: Int, force: Bool = false) throws -> AxBuilt? {
    if ProcessInfo.processInfo.systemUptime > deadline {
      throw AxFail("TIMEOUT", "reading the accessibility tree took longer than \(Int(axDeadline)) s; pass root to read a part")
    }
    if cut && !force { return nil }
    let a: AxAttrs
    do {
      a = try s.read()
    } catch let f as AxFail {
      // A child that went away or does not answer is left out; a root, or no permission, is the answer.
      if force || f.code == "NO_PERMISSION" { throw f }
      return nil
    }
    let b = AxBuilt(src: s, roleKey: a.roleKey, role: AxBuilt.wireRole(a))
    b.name = a.name
    b.value = a.value
    b.numeric = a.numeric
    b.secure = a.secure
    b.actions = a.actions
    b.box = axBox(a.frame, region)
    b.focused = a.focused == true
    b.enabled = a.enabled != false
    if depth < axMaxDepth {
      for c in a.children {
        // Children left unread: the node keeps a ref, so the model can read the rest with `root`.
        if cut {
          b.refAlways = true
          break
        }
        if let k = try build(c, depth: depth + 1) { b.children.append(k) }
      }
    }
    if interactive && !force && !b.actions.contains(where: { $0 != "scrollTo" }) {
      // Not something to act on: kept only as the way to what is, and a nameless one-child chain
      // collapses (unless it was cut: its ref is the way to the rest).
      if b.children.isEmpty { return nil }
      if b.name == nil && b.children.count == 1 && !b.refAlways { return b.children[0] }
    }
    count += 1
    if count >= maxNodes { cut = true }
    return b
  }
}

struct AxRef {
  let src: AxSource
  let roleKey: String
  let actions: [String]
  let secure: Bool
  let numeric: Bool
  let app: String
  let window: String?
}

/// The ref maps of the last four snapshots, oldest first; only `axQueue` touches them.
var axSnapshots: [(id: String, refs: [String: AxRef])] = []
var axSeq = 0

func axLookup(_ ref: String) -> AxRef? {
  // "@s3:e7": the snapshot "s3".
  guard ref.hasPrefix("@"), let colon = ref.firstIndex(of: ":") else { return nil }
  let sid = String(ref[ref.index(after: ref.startIndex)..<colon])
  return axSnapshots.first { $0.id == sid }?.refs[ref]
}

func axJson(_ b: AxBuilt, _ sid: String, _ refs: inout [String: AxRef], _ n: inout Int, app: String, window: String?) -> [String: Any] {
  var o: [String: Any] = ["role": b.role]
  if let name = b.name { o["name"] = name }
  if let value = b.value { o["value"] = value }
  if (!b.actions.isEmpty || b.refAlways), let src = b.src {
    n += 1
    let ref = "@\(sid):e\(n)"
    o["ref"] = ref
    refs[ref] = AxRef(src: src, roleKey: b.roleKey, actions: b.actions, secure: b.secure, numeric: b.numeric, app: app, window: window)
    if !b.actions.isEmpty { o["actions"] = b.actions }
  }
  if let box = b.box { o["box"] = box }
  if b.focused { o["focused"] = true }
  if !b.enabled { o["enabled"] = false }
  if !b.children.isEmpty { o["children"] = b.children.map { axJson($0, sid, &refs, &n, app: app, window: window) } }
  return o
}

/// `ax` `snapshot`: the app's node, its focused window's tree, and its menu bar as one node with a ref
/// (pass it as `root` to read the menus); or, with `root`, the tree below that ref.
func axSnapshot(_ m: [String: Any]) throws -> [String: Any] {
  let interactive = m["interactive"] as? Bool ?? true
  let maxNodes = min(max((m["maxNodes"] as? NSNumber)?.intValue ?? 400, 1), 5000)
  let walker = AxWalker(interactive: interactive, maxNodes: maxNodes)
  let tree: AxBuilt
  let app: String
  let window: String?
  if let root = m["root"] as? String, !root.isEmpty {
    guard let entry = axLookup(root) else { throw AxFail("STALE_REF", "\(root) is not a ref of the last four snapshots") }
    guard (try? entry.src.liveRole()) == entry.roleKey else { throw AxFail("STALE_REF", "\(root) is gone or changed") }
    guard let b = try walker.build(entry.src, depth: 0, force: true) else { throw AxFail("STALE_REF", "\(root) is gone") }
    b.refAlways = true
    (tree, app, window) = (b, entry.app, entry.window)
  } else {
    let t = try axTarget(m["app"] as? String)
    let top = AxBuilt(src: nil, roleKey: "AXApplication/", role: "application")
    top.name = t.app
    if let w = t.window, let b = try walker.build(w, depth: 1, force: true) { top.children.append(b) }
    if let mb = t.menuBar, let key = try? mb.liveRole() {
      let node = AxBuilt(src: mb, roleKey: key, role: "menubar")
      node.refAlways = true
      top.children.append(node)
    }
    (tree, app, window) = (top, t.app, t.windowTitle)
  }
  axSeq += 1
  let sid = "s\(axSeq)"
  var refs: [String: AxRef] = [:]
  var n = 0
  let json = axJson(tree, sid, &refs, &n, app: app, window: window)
  axSnapshots.append((sid, refs))
  if axSnapshots.count > 4 { axSnapshots.removeFirst(axSnapshots.count - 4) }
  var snap: [String: Any] = ["id": sid, "app": app, "complete": !walker.cut, "refCount": n, "tree": json]
  if let window { snap["window"] = window }
  return snap
}

/// `ax` `act`: the accessibility action itself; no pointer moves, no window comes forward. After `setValue`
/// the value is read again and answered as `readBack`: its length and whether it is the text asked for,
/// never the text (Live Desk's claim check, docs/livedesk.md#the-claim-check).
func axAct(_ m: [String: Any]) throws -> [String: Any] {
  if opts.viewOnly { throw AxFail("UNSUPPORTED", "view only: actions are off (--view-only)") }
  let ref = m["ref"] as? String ?? ""
  guard let entry = axLookup(ref) else { throw AxFail("STALE_REF", "\(ref) is not a ref of the last four snapshots") }
  let action = m["action"] as? String ?? ""
  guard action == "focus" || action == "setValue" || action == "select" || axActionNames[action] != nil else {
    throw AxFail("UNSUPPORTED", "unknown action \(action)")
  }
  let live: String
  do {
    live = try entry.src.liveRole()
  } catch let f as AxFail {
    throw f.code == "TIMEOUT" || f.code == "NO_PERMISSION" ? f : AxFail("STALE_REF", "\(ref) is gone")
  }
  guard live == entry.roleKey else { throw AxFail("STALE_REF", "\(ref) changed (it is no longer what the snapshot saw)") }
  guard entry.actions.contains(action) else { throw AxFail("UNSUPPORTED", "\(ref) does not offer \(action)") }
  var fail: AxFail?
  switch action {
  case "setValue":
    if entry.secure { throw AxFail("UNSUPPORTED", "a secure text field's value is never set") }
    guard let text = m["value"] as? String else { throw AxFail("FAILED", "setValue needs a value") }
    let value: CFTypeRef = entry.numeric ? (Double(text).map { NSNumber(value: $0) } ?? text as NSString) : text as NSString
    fail = entry.src.set(kAXValueAttribute, value)
  case "focus":
    fail = entry.src.set(kAXFocusedAttribute, kCFBooleanTrue)
  case "select":
    // A row's or a cell's AXSelected; what offers AXPick instead (a menu item, a pop-up's choice) picks.
    fail = entry.src.set(kAXSelectedAttribute, kCFBooleanTrue)
    if fail?.code == "UNSUPPORTED" { fail = entry.src.perform(kAXPickAction) }
  default:
    fail = entry.src.perform(axActionNames[action]!)
  }
  if let fail {
    // An app busy with what the action opened (a modal sheet) may not answer although it acted.
    if fail.code == "TIMEOUT" { throw AxFail("TIMEOUT", "the app did not answer in time (the action may still have happened)") }
    throw fail
  }
  guard action == "setValue", let asked = m["value"] as? String, let now = entry.src.valueNow() else { return [:] }
  let equals = entry.numeric ? (Double(asked).flatMap { a in Double(now).map { $0 == a } } ?? (now == asked)) : now == asked
  return ["readBack": ["length": now.utf16.count, "equals": equals]]
}

/// `ax` `focused`: the element with the keyboard focus, system wide (AXFocusedUIElement): its role,
/// whether it is a secure text field, its name; NSNull when nothing has the focus. Cheap, and it makes
/// no snapshot: no ref is given out and the last four snapshots' refs stay as they were.
func axFocused(pid: pid_t? = nil) throws -> Any {
  var role = "AXUnknown"
  var subrole: String?
  var name: String?
  if opts.testPattern && opts.fakeAx {
    if let pid, pid != fakeApps[0].pid { return NSNull() }
    guard let f = fakeFocused, !f.dead else { return NSNull() }
    (role, subrole, name) = (f.role, f.subrole, f.name)
  } else if let pid {
    // One app's own focused element (Live Desk types into it in the background), not the system's.
    let app = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(app, axMessagingTimeout)
    var v: CFTypeRef?
    let e = AXUIElementCopyAttributeValue(app, kAXFocusedUIElementAttribute as CFString, &v)
    if e == .noValue || e == .attributeUnsupported || e == .invalidUIElement { return NSNull() }
    if let f = axFail(e) { throw f }
    guard let v, CFGetTypeID(v) == AXUIElementGetTypeID() else { return NSNull() }
    let el = RealAx(v as! AXUIElement)
    role = el.attribute(kAXRoleAttribute) as? String ?? "AXUnknown"
    subrole = el.attribute(kAXSubroleAttribute) as? String
    name = clipText(el.attribute(kAXTitleAttribute) as? String) ?? clipText(el.attribute(kAXDescriptionAttribute) as? String)
  } else {
    let system = AXUIElementCreateSystemWide()
    AXUIElementSetMessagingTimeout(system, axMessagingTimeout)
    var v: CFTypeRef?
    var e = AXUIElementCopyAttributeValue(system, kAXFocusedUIElementAttribute as CFString, &v)
    if e == .noValue || e == .attributeUnsupported || e == .invalidUIElement {
      // The system-wide element may not know which app has the focus (as with AXFocusedApplication):
      // ask the frontmost app itself.
      guard let (f, slow) = try? frontmost(), !slow else { return NSNull() }
      let app = AXUIElementCreateApplication(f.pid)
      AXUIElementSetMessagingTimeout(app, axMessagingTimeout)
      v = nil
      e = AXUIElementCopyAttributeValue(app, kAXFocusedUIElementAttribute as CFString, &v)
      if e == .noValue || e == .attributeUnsupported || e == .invalidUIElement { return NSNull() }
    }
    if let f = axFail(e) { throw f }
    guard let v, CFGetTypeID(v) == AXUIElementGetTypeID() else { return NSNull() }
    let el = RealAx(v as! AXUIElement)
    role = el.attribute(kAXRoleAttribute) as? String ?? "AXUnknown"
    subrole = el.attribute(kAXSubroleAttribute) as? String
    name = clipText(el.attribute(kAXTitleAttribute) as? String) ?? clipText(el.attribute(kAXDescriptionAttribute) as? String)
  }
  var a = AxAttrs()
  a.role = role
  a.subrole = subrole
  var out: [String: Any] = ["role": AxBuilt.wireRole(a), "secure": a.secure]
  if let name { out["name"] = name }
  return out
}

// Opening an app without bringing it forward, and the window at a point (docs/livedesk.md#two-pointers).

/// Where apps are looked for by name (LaunchServices has no public lookup by name).
let appDirs: [String] = [
  "/Applications", "/Applications/Utilities", "/System/Applications", "/System/Applications/Utilities",
  "/System/Library/CoreServices", NSHomeDirectory() + "/Applications",
]

/// An app's bundle by bundle id, else by its file name or its localized name in `appDirs`.
func appURL(_ name: String) -> URL? {
  let want = name.lowercased()
  if name.contains("."), let u = NSWorkspace.shared.urlForApplication(withBundleIdentifier: name) { return u }
  let fm = FileManager.default
  var bundles: [URL] = []
  for d in appDirs {
    for f in (try? fm.contentsOfDirectory(atPath: d)) ?? [] where f.hasSuffix(".app") {
      let u = URL(fileURLWithPath: d).appendingPathComponent(f)
      if f.dropLast(4).lowercased() == want { return u }
      bundles.append(u)
    }
  }
  // "文本编辑" is TextEdit: the name the Finder shows.
  return bundles.first { fm.displayName(atPath: $0.path).lowercased().replacingOccurrences(of: ".app", with: "") == want }
}

/// The running app by name or bundle id (the newest LaunchServices knows).
func runningApp(_ name: String) -> NSRunningApplication? {
  let want = name.lowercased()
  return NSWorkspace.shared.runningApplications.first {
    $0.activationPolicy != .prohibited && ($0.localizedName?.lowercased() == want || $0.bundleIdentifier?.lowercased() == want)
  }
}

/// The app's ordinary windows on screen, front to back.
func appWindows(_ pid: pid_t) -> [ListedWindow] { listedWindows().filter { $0.pid == pid && $0.layer == 0 } }

/// Opens the app's bundle through LaunchServices (`NSWorkspace.openApplication`, as `open -a` does), the
/// running one included, waiting up to 8 s on axQueue (the completion comes on a queue of NSWorkspace's
/// own, never the main one). `activates`: false for `open` (the person keeps their app in front), true
/// for `desk activate`, which the person asked for. No recent item, no prompt.
func launchApp(_ url: URL, name: String, activates: Bool) throws -> NSRunningApplication? {
  let cfg = NSWorkspace.OpenConfiguration()
  cfg.activates = activates
  cfg.addsToRecentItems = false
  cfg.promptsUserIfNeeded = false
  final class Box: @unchecked Sendable {
    var app: NSRunningApplication?
    var error: Error?
  }
  let box = Box()
  let done = DispatchSemaphore(value: 0)
  NSWorkspace.shared.openApplication(at: url, configuration: cfg) { a, e in
    box.app = a
    box.error = e
    done.signal()
  }
  if done.wait(timeout: .now() + 8) == .timedOut { throw AxFail("TIMEOUT", "\(name) did not finish launching in 8 s") }
  if let e = box.error { throw AxFail("FAILED", "\(name) could not be opened: \(e.localizedDescription)") }
  return box.app
}

/// `ax` `open` {app}: the running app with that name or bundle id, else launched with `activates = false`,
/// so the person's app stays in front and keeps the keyboard. Answers `front` as `front` does, `pid`,
/// `launched` and `windows` (how many of its windows are on screen; a launch waits up to 3 s for one).
func axOpen(_ named: String) throws -> [String: Any] {
  let name = named.trimmingCharacters(in: .whitespacesAndNewlines)
  guard !name.isEmpty, name.count <= 200 else { throw AxFail("NOT_FOUND", "which app?") }
  if opts.testPattern && opts.fakeAx {
    guard let app = fakeApps.first(where: { $0.name.lowercased() == name.lowercased() || $0.bundle.lowercased() == name.lowercased() })
    else { throw AxFail("NOT_FOUND", "no app named \(name)") }
    var front: [String: Any] = ["app": app.name, "bundle": app.bundle]
    if let w = app.window.name { front["window"] = w }
    return ["front": front, "pid": Int(app.pid), "launched": false, "windows": 1]
  }
  var app = runningApp(name)
  let launched = app == nil
  if app == nil {
    guard let url = appURL(name) else { throw AxFail("NOT_FOUND", "no app named \(name) in /Applications, /System/Applications or ~/Applications") }
    app = try launchApp(url, name: name, activates: false)
  }
  guard let app else { throw AxFail("FAILED", "\(name) could not be opened") }
  var windows = appWindows(app.processIdentifier)
  if launched {
    let until = ProcessInfo.processInfo.systemUptime + 3
    while windows.isEmpty && ProcessInfo.processInfo.systemUptime < until {
      usleep(100_000)
      windows = appWindows(app.processIdentifier)
    }
  }
  var front: [String: Any] = ["app": app.localizedName ?? name]
  if let b = app.bundleIdentifier { front["bundle"] = b }
  if let t = windows.first?.title { front["window"] = t }
  return ["front": front, "pid": Int(app.processIdentifier), "launched": launched, "windows": windows.count]
}

/// `ax` `at` {x, y}: the topmost window at that point of the captured display (fractions), any layer,
/// any app's: `{window, pid, app, title?}`, or NSNull when none is there.
func axAt(_ m: [String: Any]) -> Any {
  let region = axRegion()
  let fx = min(max((m["x"] as? NSNumber)?.doubleValue ?? 0, 0), 1)
  let fy = min(max((m["y"] as? NSNumber)?.doubleValue ?? 0, 0), 1)
  let p = CGPoint(x: region.minX + fx * region.width, y: region.minY + fy * region.height)
  if opts.testPattern && opts.fakeAx {
    let app = fakeApps[0]
    guard let f = try? app.window.read().frame, f.contains(p) else { return NSNull() }
    var out: [String: Any] = ["window": 1, "pid": Int(app.pid), "app": app.name]
    if let t = app.window.name { out["title"] = t }
    return out
  }
  guard let w = listedWindows().first(where: { $0.bounds.contains(p) }) else { return NSNull() }
  var out: [String: Any] = [
    "window": Int(w.id), "pid": Int(w.pid),
    "app": NSRunningApplication(processIdentifier: w.pid)?.localizedName ?? w.owner ?? "pid \(w.pid)",
  ]
  if let t = w.title { out["title"] = t }
  return out
}

// System-level actions the person asked for (docs/livedesk.md#two-pointers, "by request";
// docs/desktop.md#live-desk-commands): what is in front changes because they said so. Each is one
// system API, never a keystroke (a global shortcut posted to one app's pid does nothing) and never the
// person's pointer. The answers say what was read back afterwards, not what was hoped for.

/// The one list, as Live Desk's `DESK_ACTIONS` (src/space/livedesk/types.ts).
let deskActionNames = [
  "show_desktop", "activate", "hide", "unhide", "minimize", "unminimize", "fullscreen", "exit_fullscreen", "place",
  "close_window", "quit",
]
/// These read and set an app's windows through accessibility: they need the grant. The others are LaunchServices' and need none.
let deskWindowActions: Set<String> = ["minimize", "unminimize", "fullscreen", "exit_fullscreen", "place", "close_window"]

/// What `ready.desk` offers: nothing in view only, nor on the test pattern without the fake apps (the real
/// apps of the Mac running the tests are never hidden or activated).
func deskOffered() -> [String] {
  if opts.viewOnly || (opts.testPattern && !opts.fakeAx) { return [] }
  return deskActionNames
}

/// Asks `ok` every 50 ms for up to `seconds`; whether it came true.
func waitFor(_ seconds: Double, _ ok: () -> Bool) -> Bool {
  let until = ProcessInfo.processInfo.systemUptime + seconds
  while true {
    if ok() { return true }
    if ProcessInfo.processInfo.systemUptime >= until { return false }
    usleep(50_000)
  }
}

/// The app as LaunchServices sees it now: this process runs no run loop, so its own copies go stale.
func fresh(_ pid: pid_t) -> NSRunningApplication? { NSRunningApplication(processIdentifier: pid) }

/// The AI Space client draws Live Desk's overlay: show_desktop never hides it (nor the dev client, Electron).
func isSpaceClient(_ a: NSRunningApplication) -> Bool {
  let b = a.bundleIdentifier?.lowercased() ?? ""
  return b.hasPrefix("dev.ai-space.") || b == "com.github.electron"
}

/// The pids of the ordinary apps with a window on screen, front to back (the window list is fresh; the
/// workspace's list of running apps may not be, here).
func onScreenApps() -> [pid_t] {
  var seen = Set<pid_t>()
  var out: [pid_t] = []
  for w in listedWindows() where w.layer == 0 && !seen.contains(w.pid) {
    seen.insert(w.pid)
    out.append(w.pid)
  }
  return out
}

/// The running app with that name or bundle id: LaunchServices by bundle id, the workspace's list, then the
/// apps with a window on screen.
func deskRunning(_ name: String) -> NSRunningApplication? {
  if name.contains("."), let a = NSRunningApplication.runningApplications(withBundleIdentifier: name).first(where: { !$0.isTerminated }) {
    return a
  }
  if let a = runningApp(name) { return a }
  let want = name.lowercased()
  return onScreenApps().lazy.compactMap { fresh($0) }.first {
    $0.localizedName?.lowercased() == want || $0.bundleIdentifier?.lowercased() == want
  }
}

func deskFront(_ a: NSRunningApplication, _ fallback: String) -> [String: Any] {
  var f: [String: Any] = ["app": a.localizedName ?? fallback]
  if let b = a.bundleIdentifier { f["bundle"] = b }
  return f
}

/// The window an action is for: the app's focused window, else its main one, else its first.
func deskWindow(_ pid: pid_t) throws -> AXUIElement {
  let app = AXUIElementCreateApplication(pid)
  AXUIElementSetMessagingTimeout(app, axMessagingTimeout)
  for attr in [kAXFocusedWindowAttribute, kAXMainWindowAttribute] {
    var v: CFTypeRef?
    let e = AXUIElementCopyAttributeValue(app, attr as CFString, &v)
    if e == .apiDisabled || e == .cannotComplete, let f = axFail(e) { throw f }
    if e == .success, let v, CFGetTypeID(v) == AXUIElementGetTypeID() { return v as! AXUIElement }
  }
  if let w = deskWindows(pid).first { return w }
  throw AxFail("NOT_FOUND", "it has no window open")
}

/// All of the app's windows, minimised ones included (AXWindows).
func deskWindows(_ pid: pid_t) -> [AXUIElement] {
  let app = AXUIElementCreateApplication(pid)
  AXUIElementSetMessagingTimeout(app, axMessagingTimeout)
  var v: CFTypeRef?
  guard AXUIElementCopyAttributeValue(app, kAXWindowsAttribute as CFString, &v) == .success, let list = v as? [AXUIElement] else { return [] }
  for w in list { AXUIElementSetMessagingTimeout(w, axMessagingTimeout) }
  return list
}

func axBool(_ el: AXUIElement, _ attr: String) -> Bool? {
  var v: CFTypeRef?
  guard AXUIElementCopyAttributeValue(el, attr as CFString, &v) == .success else { return nil }
  return (v as? NSNumber)?.boolValue
}

func axSetBool(_ el: AXUIElement, _ attr: String, _ on: Bool) -> AxFail? {
  axFail(AXUIElementSetAttributeValue(el, attr as CFString, on ? kCFBooleanTrue : kCFBooleanFalse))
}

func axFrame(_ el: AXUIElement) -> CGRect? {
  var p: CFTypeRef?
  var s: CFTypeRef?
  guard AXUIElementCopyAttributeValue(el, kAXPositionAttribute as CFString, &p) == .success,
    AXUIElementCopyAttributeValue(el, kAXSizeAttribute as CFString, &s) == .success, let p, let s,
    CFGetTypeID(p) == AXValueGetTypeID(), CFGetTypeID(s) == AXValueGetTypeID()
  else { return nil }
  var origin = CGPoint.zero
  var size = CGSize.zero
  guard AXValueGetValue(p as! AXValue, .cgPoint, &origin), AXValueGetValue(s as! AXValue, .cgSize, &size) else { return nil }
  return CGRect(origin: origin, size: size)
}

/// Moves and sizes a window: position, size, then position again (an app may refuse a size that does
/// not fit where the window still is).
func axSetFrame(_ el: AXUIElement, _ r: CGRect) -> AxFail? {
  var origin = r.origin
  var size = r.size
  guard let p = AXValueCreate(.cgPoint, &origin), let s = AXValueCreate(.cgSize, &size) else { return AxFail("FAILED", "no AXValue") }
  if let f = axFail(AXUIElementSetAttributeValue(el, kAXPositionAttribute as CFString, p)) { return f }
  _ = AXUIElementSetAttributeValue(el, kAXSizeAttribute as CFString, s)
  return axFail(AXUIElementSetAttributeValue(el, kAXPositionAttribute as CFString, p))
}

/// The visible area (no menu bar, no Dock) of the screen that holds most of `frame`, in global
/// top-left points as accessibility uses them. NSScreen's frames are bottom-left, from the first screen.
func visibleArea(_ frame: CGRect) -> CGRect {
  let screens = NSScreen.screens
  guard let primary = screens.first else {
    // No screen list without AppKit's connection: the display's bounds below the menu bar.
    var id = CGMainDisplayID()
    var count: UInt32 = 0
    _ = CGGetDisplaysWithPoint(CGPoint(x: frame.midX, y: frame.midY), 1, &id, &count)
    let b = CGDisplayBounds(count > 0 ? id : CGMainDisplayID())
    return CGRect(x: b.minX, y: b.minY + 25, width: b.width, height: b.height - 25)
  }
  let flip = { (r: CGRect) in CGRect(x: r.minX, y: primary.frame.height - r.maxY, width: r.width, height: r.height) }
  let best = screens.max { flip($0.frame).intersection(frame).area < flip($1.frame).intersection(frame).area } ?? primary
  return flip(best.visibleFrame)
}

extension CGRect {
  var area: CGFloat { isNull ? 0 : width * height }
}

/// Where `place` puts a window within `area`.
func placed(_ place: String, _ frame: CGRect, _ area: CGRect) -> CGRect? {
  let (x, y, w, h) = (area.minX, area.minY, area.width, area.height)
  switch place {
  case "left": return CGRect(x: x, y: y, width: w / 2, height: h)
  case "right": return CGRect(x: x + w / 2, y: y, width: w / 2, height: h)
  case "top": return CGRect(x: x, y: y, width: w, height: h / 2)
  case "bottom": return CGRect(x: x, y: y + h / 2, width: w, height: h / 2)
  case "maximize": return area
  case "center":
    let size = CGSize(width: min(frame.width, w), height: min(frame.height, h))
    return CGRect(x: x + (w - size.width) / 2, y: y + (h - size.height) / 2, width: size.width, height: size.height)
  default: return nil
  }
}

/// Two frames the same to a point (an app rounds what it is given).
func sameFrame(_ a: CGRect, _ b: CGRect) -> Bool {
  abs(a.minX - b.minX) < 2 && abs(a.minY - b.minY) < 2 && abs(a.width - b.width) < 2 && abs(a.height - b.height) < 2
}

/// The fake desk of `--test-pattern --fake-ax`: the fake apps' state only, nothing on this Mac is touched.
final class FakeDesk {
  var hidden = Set<pid_t>()
  var minimized = Set<pid_t>()
  var fullscreen = Set<pid_t>()
  var quit = Set<pid_t>()
  var front: pid_t = 4242
  var frames: [pid_t: CGRect] = [4242: CGRect(x: 100, y: 100, width: 800, height: 600), 4243: CGRect(x: 0, y: 0, width: 400, height: 400)]
}
let fakeDesk = FakeDesk()

func fakeDeskAnswer(_ action: String, _ named: String, _ place: String?) throws -> [String: Any] {
  if action == "show_desktop" {
    let hide = fakeApps.filter { !fakeDesk.hidden.contains($0.pid) && !fakeDesk.quit.contains($0.pid) }
    for a in hide { fakeDesk.hidden.insert(a.pid) }
    return ["changed": !hide.isEmpty, "hidden": hide.map { $0.name }]
  }
  let want = named.lowercased()
  let found = want.isEmpty ? fakeApps.first { $0.pid == fakeDesk.front } : fakeApps.first { $0.name.lowercased() == want || $0.bundle.lowercased() == want }
  guard let app = found, !fakeDesk.quit.contains(app.pid) else { throw AxFail("NOT_FOUND", "no running app named \(named)") }
  let pid = app.pid
  var changed = true
  var detail: String?
  switch action {
  case "activate":
    changed = fakeDesk.front != pid || fakeDesk.hidden.contains(pid)
    fakeDesk.front = pid
    fakeDesk.hidden.remove(pid)
  case "hide": changed = fakeDesk.hidden.insert(pid).inserted
  case "unhide": changed = fakeDesk.hidden.remove(pid) != nil
  case "minimize": changed = fakeDesk.minimized.insert(pid).inserted
  case "unminimize": changed = fakeDesk.minimized.remove(pid) != nil
  case "fullscreen": changed = fakeDesk.fullscreen.insert(pid).inserted
  case "exit_fullscreen": changed = fakeDesk.fullscreen.remove(pid) != nil
  case "place":
    let frame = fakeDesk.frames[pid] ?? .zero
    guard let r = placed(place ?? "", frame, CGRect(x: 0, y: 25, width: 1920, height: 1055)) else { throw AxFail("FAILED", "place needs left, right, top, bottom, maximize or center") }
    changed = !sameFrame(frame, r)
    fakeDesk.frames[pid] = r
  case "close_window": detail = "the close button was pressed; an app with unsaved work shows a sheet asking first"
  case "quit": fakeDesk.quit.insert(pid)
  default: throw AxFail("UNSUPPORTED", "unknown desk action \(action)")
  }
  var out: [String: Any] = ["front": ["app": app.name, "bundle": app.bundle], "pid": Int(pid), "changed": changed]
  if let detail { out["detail"] = detail }
  return out
}

/// `ax` `desk` {action, app?, place?}: answers `{front: {app, bundle?}, pid, changed, detail?}`, or for
/// `show_desktop` `{changed, hidden: [names], detail?}`.
func axDesk(_ m: [String: Any]) throws -> [String: Any] {
  let action = m["action"] as? String ?? ""
  guard deskActionNames.contains(action) else { throw AxFail("UNSUPPORTED", "unknown desk action \(action)") }
  guard deskOffered().contains(action) else { throw AxFail("UNSUPPORTED", "\(action) is off here (view only, or the test pattern)") }
  if deskWindowActions.contains(action) && !axTrusted() {
    throw AxFail("NO_PERMISSION", "Accessibility is not granted to \(identity == "helper" ? "AI Space Screen" : "bun"), which \(action) needs")
  }
  let named = (m["app"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
  let place = m["place"] as? String
  if opts.testPattern { return try fakeDeskAnswer(action, named, place) }

  if action == "show_desktop" {
    let finder = NSRunningApplication.runningApplications(withBundleIdentifier: "com.apple.finder").first
    var asked: [(pid: pid_t, name: String)] = []
    for pid in onScreenApps() {
      guard let a = fresh(pid), a.activationPolicy == .regular, pid != finder?.processIdentifier, !isSpaceClient(a), !a.isHidden else { continue }
      if a.hide() { asked.append((pid, a.localizedName ?? "pid \(pid)")) }
    }
    _ = waitFor(1.5) { asked.allSatisfy { fresh($0.pid)?.isHidden != false } }
    let hidden = asked.filter { fresh($0.pid)?.isHidden != false }.map { $0.name }
    let stayed = asked.filter { fresh($0.pid)?.isHidden == false }.map { $0.name }
    // The desktop takes the keyboard focus, as the Dock's Show Desktop gives it.
    _ = finder?.activate(options: [])
    var notes: [String] = []
    if !stayed.isEmpty { notes.append("macOS did not hide \(stayed.joined(separator: ", "))") }
    if let finder, !appWindows(finder.processIdentifier).isEmpty { notes.append("the Finder's own windows stay open") }
    var out: [String: Any] = ["changed": !hidden.isEmpty, "hidden": hidden]
    if !notes.isEmpty { out["detail"] = notes.joined(separator: "; ") }
    return out
  }

  // The app it is for: named, else the one in front.
  var app: NSRunningApplication?
  if named.isEmpty {
    app = fresh(try frontmost().app.pid)
  } else {
    app = deskRunning(named)
  }
  if action == "activate" && app == nil {
    // Not running: launched in front, which is what the person asked for.
    guard let url = appURL(named) else { throw AxFail("NOT_FOUND", "no app named \(named) in /Applications, /System/Applications or ~/Applications") }
    guard let a = try launchApp(url, name: named, activates: true) else { throw AxFail("FAILED", "\(named) could not be opened") }
    let pid = a.processIdentifier
    let front = waitFor(3) { fresh(pid)?.isActive == true }
    var out: [String: Any] = ["front": deskFront(a, named), "pid": Int(pid), "changed": true]
    if !front { out["detail"] = "it was launched, but macOS did not say it is in front yet" }
    return out
  }
  guard let app else { throw AxFail("NOT_FOUND", named.isEmpty ? "no app is in front" : "no running app named \(named)") }
  let pid = app.processIdentifier
  if pid == getpid() { throw AxFail("UNSUPPORTED", "not the desktop helper itself") }
  let name = app.localizedName ?? named
  var changed = true
  var detail: String?
  switch action {
  case "activate":
    if fresh(pid)?.isActive == true && fresh(pid)?.isHidden == false {
      changed = false
      break
    }
    if app.isHidden { _ = app.unhide() }
    // Activation is cooperative since macOS 14: an app in the background may be refused it. Asked first;
    // when it is not in front within a second, LaunchServices opens it in front, as `open -a` does.
    _ = app.activate(options: [.activateAllWindows])
    if waitFor(1, { fresh(pid)?.isActive == true }) { break }
    guard let url = app.bundleURL else { throw AxFail("FAILED", "macOS did not bring \(name) to the front, and it has no bundle to open") }
    _ = try launchApp(url, name: name, activates: true)
    if !waitFor(1.5, { fresh(pid)?.isActive == true }) { throw AxFail("FAILED", "macOS did not bring \(name) to the front (it refused the activation and the open)") }
    detail = "brought to the front by opening it again (the activation alone was refused)"
  case "hide", "unhide":
    let hide = action == "hide"
    if fresh(pid)?.isHidden == hide {
      changed = false
      break
    }
    _ = hide ? app.hide() : app.unhide()
    if !waitFor(1, { fresh(pid)?.isHidden == hide }) { throw AxFail("FAILED", "macOS did not \(action) \(name)") }
  case "minimize":
    let w = try deskWindow(pid)
    if axBool(w, kAXMinimizedAttribute) == true {
      changed = false
      break
    }
    if let f = axSetBool(w, kAXMinimizedAttribute, true) { throw f }
    if !waitFor(1, { axBool(w, kAXMinimizedAttribute) == true }) { throw AxFail("FAILED", "\(name)'s window did not minimise") }
  case "unminimize":
    let all = deskWindows(pid)
    if all.isEmpty { throw AxFail("NOT_FOUND", "\(name) has no window open") }
    let mini = all.filter { axBool($0, kAXMinimizedAttribute) == true }
    if mini.isEmpty {
      changed = false
      break
    }
    for w in mini { _ = axSetBool(w, kAXMinimizedAttribute, false) }
    if !waitFor(1, { mini.contains { axBool($0, kAXMinimizedAttribute) == false } }) { throw AxFail("FAILED", "\(name)'s windows did not come back") }
  case "fullscreen", "exit_fullscreen":
    let on = action == "fullscreen"
    let w = try deskWindow(pid)
    let attr = "AXFullScreen"
    if axBool(w, attr) == on {
      changed = false
      break
    }
    var settable: DarwinBoolean = false
    guard AXUIElementIsAttributeSettable(w, attr as CFString, &settable) == .success, settable.boolValue else {
      throw AxFail("UNSUPPORTED", "\(name)'s window cannot go full screen")
    }
    if let f = axSetBool(w, attr, on) { throw f }
    // The animation takes a moment.
    if !waitFor(2, { axBool(w, attr) == on }) { detail = "asked; macOS did not say it is \(on ? "in" : "out of") full screen yet" }
  case "place":
    let w = try deskWindow(pid)
    guard let frame = axFrame(w) else { throw AxFail("UNSUPPORTED", "\(name)'s window does not say where it is") }
    guard let r = placed(place ?? "", frame, visibleArea(frame)) else { throw AxFail("FAILED", "place needs left, right, top, bottom, maximize or center") }
    if sameFrame(frame, r) {
      changed = false
      break
    }
    if let f = axSetFrame(w, r) { throw f }
    let now = axFrame(w) ?? frame
    if sameFrame(now, frame) { throw AxFail("FAILED", "\(name)'s window did not move (it may not be resizable)") }
    if !sameFrame(now, r) { detail = "the app kept a size of its own: the window is \(Int(now.width))x\(Int(now.height)) at \(Int(now.minX)),\(Int(now.minY))" }
  case "close_window":
    let w = try deskWindow(pid)
    var b: CFTypeRef?
    guard AXUIElementCopyAttributeValue(w, kAXCloseButtonAttribute as CFString, &b) == .success, let b, CFGetTypeID(b) == AXUIElementGetTypeID() else {
      throw AxFail("UNSUPPORTED", "\(name)'s window has no close button")
    }
    if let f = axFail(AXUIElementPerformAction(b as! AXUIElement, kAXPressAction as CFString)) { throw f }
    detail = "the close button was pressed; an app with unsaved work shows a sheet asking first"
  case "quit":
    // Never forced: the app asks about unsaved work as it does for cmd+q.
    _ = app.terminate()
    if !waitFor(3, { fresh(pid) == nil || fresh(pid)?.isTerminated == true }) {
      changed = false
      detail = "\(name) did not quit within 3 s: it may be asking about unsaved work"
    }
  default:
    throw AxFail("UNSUPPORTED", "unknown desk action \(action)")
  }
  var out: [String: Any] = ["front": deskFront(app, named), "pid": Int(pid), "changed": changed]
  if let detail { out["detail"] = detail }
  return out
}

func axHandle(_ m: [String: Any]) {
  guard let id = m["id"] as? String else { return }
  do {
    // The app in front, opening an app, the window at a point and the app-level desk actions need no grant (the window list, LaunchServices).
    switch m["op"] as? String {
    case "front":
      event(["type": "ax", "id": id, "ok": true, "front": try axFront()])
      return
    case "open":
      if opts.viewOnly { throw AxFail("UNSUPPORTED", "view only: no app is opened (--view-only)") }
      var out = try axOpen(m["app"] as? String ?? "")
      out["type"] = "ax"
      out["id"] = id
      out["ok"] = true
      event(out)
      return
    case "at":
      event(["type": "ax", "id": id, "ok": true, "at": axAt(m)])
      return
    case "desk":
      // Each action says whether it needs the grant (the window actions do).
      var out = try axDesk(m)
      out["type"] = "ax"
      out["id"] = id
      out["ok"] = true
      event(out)
      return
    default: break
    }
    // Never a prompt from here: without the grant, the answer says so.
    guard axTrusted() else {
      throw AxFail("NO_PERMISSION", "Accessibility is not granted to \(identity == "helper" ? "AI Space Screen" : "bun")")
    }
    switch m["op"] as? String {
    case "snapshot":
      event(["type": "ax", "id": id, "ok": true, "snapshot": try axSnapshot(m)])
    case "act":
      var out = try axAct(m)
      out["type"] = "ax"
      out["id"] = id
      out["ok"] = true
      event(out)
    case "focused":
      let pid = (m["pid"] as? NSNumber)?.int32Value
      event(["type": "ax", "id": id, "ok": true, "focused": try axFocused(pid: pid.flatMap { $0 > 0 ? $0 : nil })])
    default:
      throw AxFail("UNSUPPORTED", "unknown op \(m["op"] as? String ?? "")")
    }
  } catch let f as AxFail {
    event(["type": "ax", "id": id, "ok": false, "code": f.code, "message": f.message])
  } catch {
    event(["type": "ax", "id": id, "ok": false, "code": "FAILED", "message": error.localizedDescription])
  }
}

// The person's own mouse and keyboard (docs/livedesk.md#interrupts-and-safety).

/// Stamped on every event the helper posts (CGEventSource user data), so the watch knows them.
let injectedMark: Int64 = 0x5350_4143_4544  // "SPACED"

/// A listen-only tap at the session level on its own thread and run loop; off until `watchInput`.
final class UserInputWatch {
  let lock = NSLock()
  var tap: CFMachPort?
  var on = false
  var last = 0.0

  /// Creates the tap, disabled, when this process may listen without a prompt; false when it cannot.
  func prepare() -> Bool {
    guard CGPreflightListenEventAccess() || AXIsProcessTrusted() else { return false }
    let types: [CGEventType] = [
      .mouseMoved, .leftMouseDown, .rightMouseDown, .otherMouseDown, .leftMouseDragged, .rightMouseDragged,
      .otherMouseDragged, .scrollWheel, .keyDown,
    ]
    let mask = types.reduce(CGEventMask(0)) { $0 | (CGEventMask(1) << CGEventMask($1.rawValue)) }
    guard
      let t = CGEvent.tapCreate(
        tap: .cgSessionEventTap, place: .tailAppendEventTap, options: .listenOnly, eventsOfInterest: mask,
        callback: { _, type, e, _ in
          userInputWatch.seen(type, e)
          return Unmanaged.passUnretained(e)
        }, userInfo: nil)
    else { return false }
    CGEvent.tapEnable(tap: t, enable: false)
    tap = t
    let thread = Thread {
      let src = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, t, 0)
      CFRunLoopAddSource(CFRunLoopGetCurrent(), src, .commonModes)
      CFRunLoopRun()
    }
    thread.name = "space.desktop.watch"
    thread.start()
    return true
  }

  func set(_ value: Bool) {
    lock.lock()
    on = value
    let t = tap
    lock.unlock()
    if let t { CGEvent.tapEnable(tap: t, enable: value) }
  }

  func seen(_ type: CGEventType, _ e: CGEvent) {
    lock.lock()
    let enabled = on
    let t = tap
    lock.unlock()
    if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
      if enabled, let t { CGEvent.tapEnable(tap: t, enable: true) }
      return
    }
    guard enabled else { return }
    // What the helper posted itself (the viewer's or the model's input) is not the person's.
    if e.getIntegerValueField(.eventSourceUserData) == injectedMark || e.getIntegerValueField(.eventSourceUnixProcessID) == Int64(getpid()) {
      return
    }
    let now = ProcessInfo.processInfo.systemUptime
    lock.lock()
    // At most 4 a second: one says the person is there, more say nothing new.
    let due = now - last >= 0.25
    if due { last = now }
    lock.unlock()
    if due { event(["type": "userInput", "kind": type == .keyDown ? "key" : "pointer"]) }
  }
}

let userInputWatch = UserInputWatch()

// MARK: - main

signal(SIGPIPE, SIG_IGN)
disclaimResponsibility()
let identity = responsibleIdentity()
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
  let points = CGDisplayBounds(CGMainDisplayID())
  printLine([
    "screen": CGPreflightScreenCaptureAccess(), "input": inputAllowed(), "displays": Int(count), "width": w, "height": h,
    "pixelWidth": w, "pixelHeight": h, "screenWidth": w, "screenHeight": h, "pointWidth": Int(points.width), "pointHeight": Int(points.height),
    "identity": identity, "bundle": Bundle.main.bundleIdentifier ?? NSNull(), "pid": Int(getpid()),
  ])
  exit(0)
}

if opts.listSources {
  if opts.testPattern {
    printLine(TestPattern.answer(fake: opts.fakeSources))
    exit(0)
  }
  sourcesAnswer { answer in
    printLine(answer)
    exit(0)
  }
  dispatchMain()
}

if opts.requestPermissions {
  // Each request lists this program's responsible process (the helper, "AI Space Screen", when it
  // disclaimed; else ai-space's `bun`) in System Settings and, the first time, shows macOS's prompt.
  // Only what is not granted yet is asked for.
  let screen = CGPreflightScreenCaptureAccess() || CGRequestScreenCaptureAccess()
  let input = inputAllowed() || CGRequestPostEventAccess()
  printLine(["screen": screen, "input": input, "identity": identity])
  exit(0)
}

// End with ai-space: when the parent goes away, so does the session.
let parent = getppid()
if parent == 1 { exit(0) }
let parentWatch = DispatchSource.makeProcessSource(identifier: parent, eventMask: .exit, queue: .main)
parentWatch.setEventHandler { finish(0) }
parentWatch.resume()

let grantee = identity == "helper" ? "AI Space Screen (the desktop helper)" : "ai-space (bun)"
if !opts.testPattern && !CGPreflightScreenCaptureAccess() {
  _ = CGRequestScreenCaptureAccess()
  finish(
    3,
    error:
      "permission: screen recording is not granted to \(grantee); allow it in System Settings → Privacy & Security → Screen & System Audio Recording, then restart ai-space."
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
    diag("no Accessibility permission for \(grantee): view only")
  }
}
if let inp = input {
  releaseInput = {
    inp.queue.sync {
      inp.releaseAll()
      for t in targetedInputs { t.input.releaseAll() }
    }
  }
}

// The first source: the one asked for when the test pattern has it, else the main display. The real
// screen's size is settled by ScreenSource once it has looked the target up.
var first = opts.target ?? .display(opts.testPattern ? 1 : CGMainDisplayID())
var firstReason: String?
var srcW = 0
var srcH = 0
if opts.testPattern {
  if TestPattern.size(first, fake: opts.fakeSources) == nil {
    firstReason = "no \(first.name)"
    first = .display(1)
  }
  (srcW, srcH) = TestPattern.size(first, fake: opts.fakeSources)!
} else {
  switch first {
  case .display(let id) where CGDisplayBounds(id).width > 0: (srcW, srcH) = displayPixels(id)
  default: (srcW, srcH) = mainDisplayPixels()
  }
}
let pipeline = Pipeline(
  sourceWidth: srcW, sourceHeight: srcH, maxWidth: opts.maxWidth, picturesMaxWidth: opts.picturesMaxWidth, fps: opts.fps,
  bitrateKbps: opts.bitrateKbps, mode: opts.mode, target: first)
if pipeline.encoder == nil { diag("no H.264 encoder: pictures only") }

func announce(_ reason: String?) {
  var ready: [String: Any] = [
    "type": "ready", "mode": pipeline.mode, "width": pipeline.width, "height": pipeline.height,
    "sourceWidth": pipeline.sourceWidth, "sourceHeight": pipeline.sourceHeight,
    "encoder": pipeline.encoder != nil ? "videotoolbox" : NSNull(), "modes": pipeline.modes, "input": input != nil || (opts.testPattern && opts.testInput),
    "source": opts.testPattern ? "test-pattern" : "screencapturekit", "identity": identity,
    "profile": pipeline.encoder?.profile ?? NSNull(),
    // The cursor's shape and position as events, for a viewer that draws it itself (`cursor`).
    "cursor": true,
    // Live Desk's commands (docs/desktop.md#live-desk-commands).
    "snap": true, "ax": axTrusted(), "watchInput": userInputWatch.prepare(),
    // Input posted to one app by pid (`post`), which moves no pointer: wherever input is.
    "targetedInput": input != nil || (opts.testPattern && opts.testInput),
    // System-level actions the person asks for (`ax` `desk`).
    "desk": deskOffered(),
  ]
  ready.merge(pipeline.target.json) { a, _ in a }
  if let reason { ready["sourceReason"] = reason }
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
      case "snap":
        snap(m)
      case "ax":
        axQueue.async { axHandle(m) }
      case "watchInput":
        userInputWatch.set(m["on"] as? Bool == true)
      case "post":
        if let inp = input {
          postTo(m, on: inp.queue)
        } else if opts.testPattern && opts.testInput {
          // Nothing is posted here: the tests see what would have gone, and the drawn cursor stays.
          var e: [String: Any] = ["type": "posted"]
          if let pid = m["pid"] as? NSNumber { e["pid"] = pid }
          if let i = m["input"] as? [String: Any] { e["input"] = i }
          event(e)
        }
      case "pointer", "wheel", "key", "text":
        if let inp = input {
          inp.queue.async { inp.handle(m) }
        } else if opts.testPattern && opts.testInput && type == "pointer" {
          noteInjected(m)
        }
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
  let tp = TestPattern(pipeline: pipeline, fake: opts.fakeSources)
  keep = tp
  pipeline.source = tp
  setTarget(first)
  pipeline.work.async {
    announce(firstReason)
    tp.start(fps: opts.fps)
  }
} else {
  let screen = ScreenSource(pipeline: pipeline, fps: opts.fps)
  keep = screen
  pipeline.source = screen
  screen.start(first) { reason in pipeline.work.async { announce(reason) } }
}

dispatchMain()
