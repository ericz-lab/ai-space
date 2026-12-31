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
/// A write to ai-space failed: nothing more is written, and the process is ending. Under `outLock`.
var outGone = false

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
  let ends = !outGone && !buf.withUnsafeBytes { writeAll(1, $0) }
  if ends { outGone = true }
  outLock.unlock()
  // The reader is gone (ai-space ended the session or died): let go of what is held and end. On a thread of
  // its own, since the caller may be on the input queue or hold a lock that `finish` waits for.
  if ends { Thread.detachNewThread { finish(0) } }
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
/// Live Desk's web trees: the accessibility switches it turned on in Chromium and Electron apps are turned off again.
var releaseAx: (() -> Void)?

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
  releaseAx?()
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
    stampNow(e)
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
      // `caps`: the state to set; a viewer that does not send it means each press as a toggle.
      let on = m["caps"] as? Bool ?? (down ? !capsLock : capsLock)
      if on != capsLock {
        capsLock = on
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
  queue.async {
    targetedInput(pid, queue).handle(inner)
    postedAt = ProcessInfo.processInfo.systemUptime
  }
}

/// When input by pid last went out (uptime): its events may count in the HID state's idle times.
var postedAt = 0.0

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

/// The bounds of the active displays, in global points.
func displayBounds() -> [CGRect] {
  var ids = [CGDirectDisplayID](repeating: 0, count: 16)
  var count: UInt32 = 0
  guard CGGetActiveDisplayList(16, &ids, &count) == .success else { return [CGDisplayBounds(CGMainDisplayID())] }
  return ids.prefix(Int(count)).map { CGDisplayBounds($0) }
}

/// A window above the apps' layer that spans a whole display: a system layer, transparent where it draws
/// nothing. What the window list reported on macOS 27 (2026-12-16) with the Finder in front: the Dock's
/// own window at layer 20 (kCGDockWindowLevel) over the whole display (the Dock draws its bar inside it),
/// Notification Center's at layer 21 the same; Live Desk's overlay comes out by its sharing state. The
/// menu bar (Window Server, layer 24) is only its strip and still covers it.
func isSystemLayer(_ layer: Int, _ r: CGRect, _ displays: [CGRect]) -> Bool {
  layer != 0 && displays.contains { r.minX <= $0.minX + 1 && r.minY <= $0.minY + 1 && r.maxX >= $0.maxX - 1 && r.maxY >= $0.maxY - 1 }
}

func listedWindows() -> [ListedWindow] {
  guard let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]]
  else { return [] }
  let me = getpid()
  let displays = displayBounds()
  var out: [ListedWindow] = []
  for w in list {
    guard let id = (w[kCGWindowNumber as String] as? NSNumber)?.uint32Value,
      let pid = (w[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value, pid != me,
      let b = w[kCGWindowBounds as String] as? NSDictionary, let r = CGRect(dictionaryRepresentation: b)
    else { continue }
    if let a = w[kCGWindowAlpha as String] as? NSNumber, a.doubleValue < 0.05 { continue }
    let layer = (w[kCGWindowLayer as String] as? NSNumber)?.intValue ?? 0
    // Below the apps (the desktop, the wallpaper) or a system layer over a whole display: not a window on top.
    if layer < 0 || isSystemLayer(layer, r, displays) { continue }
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

/// The Dock's bar at `p`, as a window: the Dock draws it inside its whole-display window (left out of
/// `listedWindows`), so the bar is where the screen's visible area (NSScreen's, the Dock and the menu bar
/// left out) is not, below the menu bar, while the Dock has a window on screen. Nil elsewhere.
func dockWindowAt(_ p: CGPoint) -> ListedWindow? {
  guard let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]] else { return nil }
  let dockLevel = Int(CGWindowLevelForKey(.dockWindow))
  for w in list where (w[kCGWindowLayer as String] as? NSNumber)?.intValue == dockLevel {
    guard let pid = (w[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value,
      fresh(pid)?.bundleIdentifier == "com.apple.dock",
      let id = (w[kCGWindowNumber as String] as? NSNumber)?.uint32Value,
      let b = w[kCGWindowBounds as String] as? NSDictionary, let r = CGRect(dictionaryRepresentation: b), r.contains(p)
    else { continue }
    let area = visibleArea(CGRect(x: p.x, y: p.y, width: 1, height: 1))
    if area.contains(p) || p.y < area.minY { return nil }
    return ListedWindow(id: id, pid: pid, owner: "Dock", title: nil, bounds: r, layer: dockLevel, sharing: 1)
  }
  return nil
}

/// The window on top at `p` (global points) as the person sees it: the first listed one there, or the
/// Dock's bar when it lies over that window.
func topWindowAt(_ p: CGPoint) -> ListedWindow? {
  let w = listedWindows().first { $0.bounds.contains(p) }
  if let w, w.layer >= Int(CGWindowLevelForKey(.dockWindow)) { return w }
  return dockWindowAt(p) ?? w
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
func snapReply(_ id: String, _ image: CGImage, extra: [String: Any] = [:]) {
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
  var e: [String: Any] = ["type": "snap", "id": id, "width": image.width, "height": image.height, "jpeg": o.base64EncodedString()]
  for (k, v) in extra { e[k] = v }
  event(e)
}

/// `snap`: one sharp JPEG of what is being captured, at most `maxWidth` wide, whatever the stream's mode,
/// pacing or hold. The real screen is grabbed anew at the source's own pixels (ScreenCaptureKit's
/// screenshot, macOS 14 and later); the test pattern, or an older macOS, gives the newest picture of the
/// stream (at most the stream's width).
func snap(_ m: [String: Any]) {
  guard let id = m["id"] as? String else { return }
  let maxWidth = min(max((m["maxWidth"] as? NSNumber)?.intValue ?? 1920, 64), 16384)
  if let wid = (m["window"] as? NSNumber)?.uint32Value, wid > 0 {
    if !opts.testPattern, #available(macOS 14.0, *) {
      windowSnap(id, wid, maxWidth)
    } else if opts.testPattern {
      // The test pattern has no windows of its own: the stream's picture stands for the window's.
      snapFromStream(id, maxWidth, extra: ["window": Int(wid)])
    } else {
      event(["type": "snap", "id": id, "error": "a window alone is pictured from macOS 14 on"])
    }
    return
  }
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
func snapFromStream(_ id: String, _ maxWidth: Int, extra: [String: Any] = [:]) {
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
      snapReply(id, scaledImage(image, maxWidth), extra: extra)
    }
  }
}

/// ScreenCaptureKit's list of windows, kept a moment: one picture of a window every 80 ms (the settle's
/// polls) must not ask for the whole list each time. Only `snapQueue` touches it.
var scWindows: (at: Double, list: [SCWindow])?

/// `snap` {window}: one window alone (`SCContentFilter(desktopIndependentWindow:)`), as its app draws it,
/// also when another app's window covers it or it is on another desktop: the task's window, not the
/// person's screen. Its size is the window's now (the window list), at most `maxWidth` wide; no cursor.
@available(macOS 14.0, *)
func windowSnap(_ id: String, _ wid: UInt32, _ maxWidth: Int) {
  func shoot(_ w: SCWindow) {
    let filter = SCContentFilter(desktopIndependentWindow: w)
    let cfg = SCStreamConfiguration()
    let size = (CGWindowListCopyWindowInfo([.optionIncludingWindow], wid) as? [[String: Any]])?.first
      .flatMap { ($0[kCGWindowBounds as String] as? NSDictionary).flatMap { CGRect(dictionaryRepresentation: $0) } }?.size ?? w.frame.size
    let scale = CGFloat(filter.pointPixelScale)
    let (sw, sh) = scaled(max(1, Int(size.width * scale)), max(1, Int(size.height * scale)), maxWidth)
    cfg.width = sw
    cfg.height = sh
    cfg.pixelFormat = kCVPixelFormatType_32BGRA
    cfg.colorSpaceName = CGColorSpace.sRGB
    cfg.showsCursor = false
    cfg.ignoreShadowsSingleWindow = true
    SCScreenshotManager.captureImage(contentFilter: filter, configuration: cfg) { image, error in
      snapQueue.async {
        guard let image else {
          event(["type": "snap", "id": id, "error": "the window could not be pictured: \(error?.localizedDescription ?? "unknown")"])
          return
        }
        snapReply(id, scaledImage(image, maxWidth), extra: ["window": Int(wid)])
      }
    }
  }
  snapQueue.async {
    if let c = scWindows, ProcessInfo.processInfo.systemUptime - c.at < 2, let w = c.list.first(where: { $0.windowID == wid }) { return shoot(w) }
    SCShareableContent.getExcludingDesktopWindows(false, onScreenWindowsOnly: false) { content, error in
      snapQueue.async {
        let list = content?.windows ?? []
        scWindows = (ProcessInfo.processInfo.systemUptime, list)
        guard let w = list.first(where: { $0.windowID == wid }) else {
          event(["type": "snap", "id": id, "error": error.map { "the windows could not be listed: \($0.localizedDescription)" } ?? "no window \(wid) (it was closed?)"])
          return
        }
        shoot(w)
      }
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
/// A whole snapshot takes at most about this long: then it answers what it has read, or TIMEOUT when that is nothing.
let axDeadline = 4.0
let axMaxDepth = 60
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
  /// The fake app it belongs to (for `focused` by pid).
  var pid: pid_t = 4242
  /// A web area of a Chromium app: its children are there only once the app was asked for its web tree (`axEnhance`).
  var webGated = false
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
    a.children = webGated && !fakeEnhanced.contains(pid) ? [] : kids.filter { !$0.dead }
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
      fakeFocusedPid = pid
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
var fakeFocusedPid: pid_t = 4242
/// The fake apps whose web tree was asked for (`axEnhance`), until `release`.
var fakeEnhanced = Set<pid_t>()

/// The fake apps: "Test App" (a window with the controls the tests need, and a menu bar), "Slow App"
/// (every element takes 0.4 s, so a snapshot runs past the deadline) and "Test Browser" (a Chromium
/// browser's bundle id, pid 4244: its window at 1000,100 800x700 holds a toolbar and a web area whose
/// content is there only once the web tree was asked for, as in Chrome).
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
  let showPosts = FakeAx(
    "AXLink", "Show 70 posts", frame: r(1100, 200, 300, 30), actions: [kAXPressAction, kAXShowMenuAction, "AXScrollToVisible"],
    kids: [FakeAx(kAXStaticTextRole, value: "Show 70 posts", frame: r(1150, 205, 200, 20), actions: [kAXShowMenuAction, "AXScrollToVisible"])])
  let web = FakeAx(
    "AXWebArea", "Home / X", frame: r(1000, 140, 800, 660), actions: [kAXShowMenuAction, "AXScrollToVisible"],
    kids: [
      showPosts,
      FakeAx(
        kAXGroupRole, frame: r(1000, 260, 800, 200), actions: [kAXShowMenuAction, "AXScrollToVisible"],
        kids: [
          FakeAx(kAXStaticTextRole, value: "The first post", frame: r(1010, 270, 500, 20), actions: [kAXShowMenuAction]),
          FakeAx(
            kAXButtonRole, "Like", frame: r(1010, 420, 40, 30), actions: [kAXPressAction, kAXShowMenuAction],
            kids: [FakeAx(kAXImageRole, frame: r(1015, 425, 30, 20), actions: [kAXShowMenuAction])]),
        ]),
      FakeAx(kAXTextFieldRole, "Post text", value: "", frame: r(1100, 500, 400, 40), actions: [kAXShowMenuAction], valueSettable: true, focusSettable: true),
      FakeAx(kAXButtonRole, "Disabled post", frame: r(1550, 500, 100, 30), actions: [kAXPressAction], enabled: false),
      FakeAx(
        kAXTextFieldRole, "Password", subrole: kAXSecureTextFieldSubrole, value: "hunter2", frame: r(1100, 560, 400, 30),
        actions: [kAXShowMenuAction], valueSettable: true, focusSettable: true),
      FakeAx(kAXGroupRole, "Canvas", frame: r(1100, 620, 400, 150), actions: [kAXShowMenuAction]),
      // Below the fold: outside the captured display, left out of an interactive snapshot.
      FakeAx("AXLink", "Far below", frame: r(1100, 1500, 300, 30), actions: [kAXPressAction]),
    ])
  web.webGated = true
  let browser = FakeAx(
    kAXWindowRole, "Home / X - Test Browser", frame: r(1000, 100, 800, 700),
    kids: [
      FakeAx(
        kAXToolbarRole, frame: r(1000, 100, 800, 40),
        kids: [
          FakeAx(kAXButtonRole, "Back", frame: r(1010, 110, 30, 20), actions: [kAXPressAction]),
          FakeAx(kAXTextFieldRole, "Address and search bar", value: "x.com", frame: r(1060, 110, 600, 20), valueSettable: true, focusSettable: true),
        ]),
      web,
    ])
  func own(_ n: FakeAx, _ pid: pid_t) {
    n.pid = pid
    for k in n.kids { own(k, pid) }
  }
  own(browser, 4244)
  return [
    FakeApp(name: "Test App", bundle: "dev.ai-space.test-app", pid: 4242, window: window, menuBar: menuBar),
    FakeApp(name: "Slow App", bundle: "dev.ai-space.slow-app", pid: 4243, window: slowWindow, menuBar: nil),
    FakeApp(name: "Test Browser", bundle: "com.google.Chrome", pid: 4244, window: browser, menuBar: nil),
  ]
}()

/// What a snapshot starts from: the app, its focused window and its menu bar.
struct AxTarget {
  let app: String
  /// Its process (none for a fake app without one).
  let pid: pid_t?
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
func axTarget(_ named: String?, window wid: UInt32? = nil) throws -> AxTarget {
  let want = named?.trimmingCharacters(in: .whitespaces).lowercased() ?? ""
  if opts.testPattern && opts.fakeAx {
    let app = want.isEmpty ? fakeApps[0] : fakeApps.first { $0.name.lowercased() == want || $0.bundle.lowercased() == want }
    guard let app else { throw AxFail("NOT_FOUND", "no running app named \(named ?? "")") }
    return AxTarget(app: app.name, pid: app.pid, bundle: app.bundle, window: app.window, windowTitle: app.window.name, menuBar: app.menuBar)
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
  // A Chromium or Electron app builds its web content's tree only when asked (axEnhance).
  axEnhance(pid)
  let app = RealAx(AXUIElementCreateApplication(pid))
  let running = NSRunningApplication(processIdentifier: pid)
  let name = running?.localizedName ?? (app.attribute(kAXTitleAttribute) as? String) ?? "pid \(pid)"
  func element(_ x: AnyObject?) -> RealAx? {
    guard let x, CFGetTypeID(x) == AXUIElementGetTypeID() else { return nil }
    return RealAx(x as! AXUIElement)
  }
  var window: RealAx?
  if let wid {
    // One window named (the task's), which need not be the app's focused one.
    guard let w = axWindowFor(pid, wid) else { throw AxFail("NOT_FOUND", "the app's accessibility does not list window \(wid) (it may be on another desktop or minimised, or closed)") }
    window = RealAx(w)
  } else {
    window =
      element(app.attribute(kAXFocusedWindowAttribute)) ?? element(app.attribute(kAXMainWindowAttribute))
      ?? (app.attribute(kAXWindowsAttribute) as? [AXUIElement])?.first.map { RealAx($0) }
  }
  let title = window.flatMap { clipText($0.attribute(kAXTitleAttribute) as? String) }
  return AxTarget(
    app: name, pid: pid, bundle: running?.bundleIdentifier, window: window, windowTitle: title, menuBar: element(app.attribute(kAXMenuBarAttribute)))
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
  /// A web area or inside one (AxWalker's web rules).
  var web = false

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

/// Actions every element of a web page offers in Chromium (and its show-menu and scroll-to are no reason
/// to list an element): inside a web area only another action makes a node one to act on.
let webBaseActions: Set<String> = ["scrollTo", "showMenu"]

/// Walks the tree depth first under the deadline and the node budget. Past the deadline the walk stops as
/// at the budget (`cut`, the containers left unread keep a ref for `root`); only a root that could not be
/// read at all answers TIMEOUT. Inside a web area (`AXWebArea`, a browser's or an Electron app's page) an
/// interactive walk skips what lies wholly outside the captured display (below the fold: a timeline is
/// thousands of nodes) and does not count Chromium's show-menu and scroll-to as actions.
final class AxWalker {
  let deadline: Double
  let interactive: Bool
  let maxNodes: Int
  let region: CGRect
  var count = 0
  var cut = false
  /// The deadline, not the budget, cut it.
  var late = false

  init(interactive: Bool, maxNodes: Int) {
    deadline = ProcessInfo.processInfo.systemUptime + axDeadline
    self.interactive = interactive
    self.maxNodes = maxNodes
    region = axRegion()
  }

  /// The node and what is kept below it; nil when the filter drops it. `force`: a root, always kept
  /// as itself.
  func build(_ s: AxSource, depth: Int, force: Bool = false, inWeb: Bool = false) throws -> AxBuilt? {
    if ProcessInfo.processInfo.systemUptime > deadline {
      if count == 0 { throw AxFail("TIMEOUT", "reading the accessibility tree took longer than \(Int(axDeadline)) s; pass root to read a part") }
      cut = true
      late = true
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
    let web = inWeb || a.role == "AXWebArea"
    // Below the fold of a page: nothing to act on where the screen shows it.
    if web && interactive && !force && a.role != "AXWebArea", let f = a.frame, f.width > 0 || f.height > 0, f.intersection(region).isNull {
      return nil
    }
    let b = AxBuilt(src: s, roleKey: a.roleKey, role: AxBuilt.wireRole(a))
    b.web = web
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
        if let k = try build(c, depth: depth + 1, inWeb: web) { b.children.append(k) }
      }
    }
    let ignored: Set<String> = web ? webBaseActions : ["scrollTo"]
    if interactive && !force && !b.actions.contains(where: { !ignored.contains($0) }) {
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
  /// A web area or inside one: a snapshot with it as `root` reads it with the web rules.
  var web = false
  /// The app's process, when the snapshot knew it (a `root` snapshot keeps its parent's).
  var pid: pid_t? = nil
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

func axJson(_ b: AxBuilt, _ sid: String, _ refs: inout [String: AxRef], _ n: inout Int, app: String, window: String?, pid: pid_t?) -> [String: Any] {
  var o: [String: Any] = ["role": b.role]
  if let name = b.name { o["name"] = name }
  if let value = b.value { o["value"] = value }
  if (!b.actions.isEmpty || b.refAlways), let src = b.src {
    n += 1
    let ref = "@\(sid):e\(n)"
    o["ref"] = ref
    refs[ref] = AxRef(src: src, roleKey: b.roleKey, actions: b.actions, secure: b.secure, numeric: b.numeric, app: app, window: window, web: b.web, pid: pid)
    if !b.actions.isEmpty { o["actions"] = b.actions }
    // A page's element: a press goes to its centre by the click ladder (AXPress fires only a click there).
    if b.web && !b.actions.isEmpty && b.role != "webarea" { o["web"] = true }
  }
  if let box = b.box { o["box"] = box }
  if b.focused { o["focused"] = true }
  if !b.enabled { o["enabled"] = false }
  if !b.children.isEmpty { o["children"] = b.children.map { axJson($0, sid, &refs, &n, app: app, window: window, pid: pid) } }
  return o
}

/// `ax` `snapshot`: the app's node, its focused window's tree, and its menu bar as one node with a ref
/// (pass it as `root` to read the menus); or, with `root`, the tree below that ref.
func axSnapshot(_ m: [String: Any]) throws -> [String: Any] {
  let interactive = m["interactive"] as? Bool ?? true
  let maxNodes = min(max((m["maxNodes"] as? NSNumber)?.intValue ?? 400, 1), 5000)
  // Made once the app is known: the wait for a web tree (axEnhance) does not count against the deadline.
  var walker = AxWalker(interactive: interactive, maxNodes: maxNodes)
  let tree: AxBuilt
  let app: String
  let window: String?
  var pid: pid_t? = nil
  if let root = m["root"] as? String, !root.isEmpty {
    guard let entry = axLookup(root) else { throw AxFail("STALE_REF", "\(root) is not a ref of the last four snapshots") }
    guard (try? entry.src.liveRole()) == entry.roleKey else { throw AxFail("STALE_REF", "\(root) is gone or changed") }
    // A part of a page (a ref below a web area) is still a page: read with the web rules.
    guard let b = try walker.build(entry.src, depth: 0, force: true, inWeb: entry.web) else { throw AxFail("STALE_REF", "\(root) is gone") }
    b.refAlways = true
    (tree, app, window, pid) = (b, entry.app, entry.window, entry.pid)
  } else {
    let t = try axTarget(m["app"] as? String, window: (m["window"] as? NSNumber)?.uint32Value)
    if opts.testPattern, let pid = t.pid { axEnhance(pid) }
    walker = AxWalker(interactive: interactive, maxNodes: maxNodes)
    let top = AxBuilt(src: nil, roleKey: "AXApplication/", role: "application")
    top.name = t.app
    if let w = t.window, let b = try walker.build(w, depth: 1, force: true) { top.children.append(b) }
    if let mb = t.menuBar, let key = try? mb.liveRole() {
      let node = AxBuilt(src: mb, roleKey: key, role: "menubar")
      node.refAlways = true
      top.children.append(node)
    }
    (tree, app, window, pid) = (top, t.app, t.windowTitle, t.pid)
  }
  axSeq += 1
  let sid = "s\(axSeq)"
  var refs: [String: AxRef] = [:]
  var n = 0
  let json = axJson(tree, sid, &refs, &n, app: app, window: window, pid: pid)
  axSnapshots.append((sid, refs))
  if axSnapshots.count > 4 { axSnapshots.removeFirst(axSnapshots.count - 4) }
  var snap: [String: Any] = ["id": sid, "app": app, "complete": !walker.cut, "refCount": n, "tree": json]
  if let window { snap["window"] = window }
  if let pid, pid > 0 { snap["pid"] = Int(pid) }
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
    if let pid, pid != fakeFocusedPid { return NSNull() }
    guard let f = fakeFocused, !f.dead else { return NSNull() }
    (role, subrole, name) = (f.role, f.subrole, f.name)
  } else if let pid {
    // One app's own focused element (Live Desk types into it in the background), not the system's: a
    // field in a page is in the tree only once a Chromium or Electron app was asked for it.
    axEnhance(pid)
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

// Web content in the tree, and a click by accessibility (docs/livedesk.md#two-pointers).

/// Chromium browsers by bundle id (a prefix: Chrome's beta and canary channels too). Their web content
/// has no accessibility tree until an assistive app asks for one with `AXEnhancedUserInterface` (what
/// VoiceOver sets); Chrome does not honour `AXManualAccessibility` (chrome_browser_application_mac.mm).
let chromiumBundles = [
  "com.google.chrome", "org.chromium.", "com.microsoft.edgemac", "com.brave.browser", "com.vivaldi.vivaldi",
  "company.thebrowser.browser", "com.operasoftware.opera",
]

/// Which switch asks an app for its web tree: Chromium browsers `AXEnhancedUserInterface`; Electron apps
/// (an `Electron Framework` in the bundle) `AXManualAccessibility`, which Electron added because the
/// other one upsets window managers; nil for every other app (its tree is there anyway).
func webTreeSwitch(_ pid: pid_t) -> String? {
  guard let app = fresh(pid) else { return nil }
  let bundle = app.bundleIdentifier?.lowercased() ?? ""
  if chromiumBundles.contains(where: { bundle.hasPrefix($0) }) { return "AXEnhancedUserInterface" }
  if let url = app.bundleURL,
    FileManager.default.fileExists(atPath: url.appendingPathComponent("Contents/Frameworks/Electron Framework.framework").path)
  {
    return "AXManualAccessibility"
  }
  return nil
}

/// The switches turned on, per pid (an empty list: looked at, nothing to turn on), so each is turned on
/// once and off again at `release` or the helper's end. A switch that was already on (VoiceOver running)
/// is left as it was and not turned off.
final class AxWebTrees {
  let lock = NSLock()
  var on: [pid_t: [String]] = [:]

  func seen(_ pid: pid_t) -> Bool {
    lock.lock()
    defer { lock.unlock() }
    return on[pid] != nil
  }

  func note(_ pid: pid_t, _ switches: [String]) {
    lock.lock()
    on[pid] = switches
    lock.unlock()
  }

  /// Turns every switch off again; how many apps had one.
  func release() -> Int {
    lock.lock()
    let all = on
    on = [:]
    lock.unlock()
    var n = 0
    for (pid, switches) in all where !switches.isEmpty {
      n += 1
      // The app may be gone: a dead pid answers at once.
      let app = AXUIElementCreateApplication(pid)
      AXUIElementSetMessagingTimeout(app, 0.5)
      for s in switches { AXUIElementSetAttributeValue(app, s as CFString, kCFBooleanFalse) }
    }
    return n
  }

  /// The switch turned on for this app, if one is (for `desk place`, which turns it off around a move).
  func switchOn(_ pid: pid_t) -> String? {
    lock.lock()
    defer { lock.unlock() }
    return on[pid]?.first
  }
}
let axWebTrees = AxWebTrees()

/// Chrome waits two seconds for its switch to settle before it builds the tree; a little more to read it.
let axWebWait = 2.5

/// Whether the app's focused (or first) window holds a web area that has content now: a bounded walk.
func webTreeReady(_ pid: pid_t) -> Bool {
  let app = RealAx(AXUIElementCreateApplication(pid))
  guard let w = (app.attribute(kAXFocusedWindowAttribute) ?? (app.attribute(kAXWindowsAttribute) as? [AXUIElement])?.first),
    CFGetTypeID(w) == AXUIElementGetTypeID()
  else { return false }
  var queue: [(AXUIElement, Int)] = [(w as! AXUIElement, 0)]
  var seen = 0
  while !queue.isEmpty && seen < 300 {
    let (el, depth) = queue.removeFirst()
    seen += 1
    let e = RealAx(el)
    let kids = e.attribute(kAXChildrenAttribute) as? [AXUIElement] ?? []
    if e.attribute(kAXRoleAttribute) as? String == "AXWebArea" { return !kids.isEmpty }
    if depth < 12 { queue.append(contentsOf: kids.map { ($0, depth + 1) }) }
  }
  return false
}

/// Asks a Chromium or Electron app for its web content's tree, once per pid while the helper runs: sets
/// its switch on the app's element and waits up to `axWebWait` for a web area with content. Every other
/// app is only noted. Needs the grant (an untrusted call would make macOS prompt): without it, nothing.
func axEnhance(_ pid: pid_t) {
  if opts.testPattern {
    // The fake apps by the same rule: only a Chromium bundle id has a switch.
    if opts.fakeAx, let b = fakeApps.first(where: { $0.pid == pid })?.bundle.lowercased(), chromiumBundles.contains(where: { b.hasPrefix($0) }) {
      fakeEnhanced.insert(pid)
    }
    return
  }
  guard pid > 0, pid != getpid(), axTrusted(), !axWebTrees.seen(pid) else { return }
  guard let attr = webTreeSwitch(pid) else {
    axWebTrees.note(pid, [])
    return
  }
  let app = AXUIElementCreateApplication(pid)
  AXUIElementSetMessagingTimeout(app, axMessagingTimeout)
  if axBool(app, attr) == true {
    // Already on (VoiceOver, or another assistive app): not ours to turn off.
    axWebTrees.note(pid, [])
    return
  }
  let e = AXUIElementSetAttributeValue(app, attr as CFString, kCFBooleanTrue)
  // An older Electron answered an error although it took the value (electron/electron#38102): kept either way.
  axWebTrees.note(pid, [attr])
  if e == .apiDisabled { return }
  let until = ProcessInfo.processInfo.systemUptime + axWebWait
  while !webTreeReady(pid) && ProcessInfo.processInfo.systemUptime < until { usleep(250_000) }
}

/// How far up from the element hit `press_at` looks for one to press.
let axPressLevels = 6

/// Containers that are never what a click means: the walk up stops at them.
let axPressStop: Set<String> = [
  kAXApplicationRole, kAXWindowRole, "AXWebArea", kAXScrollAreaRole, kAXSplitGroupRole, kAXSheetRole, kAXDrawerRole,
  kAXMenuBarRole, kAXLayoutAreaRole, kAXBrowserRole,
]
/// Where a click means putting the caret in: `AXFocused` instead of a press.
let axTextRoles: Set<String> = [kAXTextFieldRole, kAXTextAreaRole, kAXComboBoxRole, "AXSearchField"]

/// The element at a point of the fake apps, deepest first (their frames stand in for the hit test).
func fakeChain(_ pid: pid_t, _ p: CGPoint) -> [AxSource] {
  guard let app = fakeApps.first(where: { $0.pid == pid }) else { return [] }
  // A node without a frame is gone through when something below it holds the point.
  func path(_ n: FakeAx) -> [AxSource]? {
    guard let a = try? n.read() else { return nil }
    if let f = a.frame, !f.contains(p) { return nil }
    for k in a.children.reversed() {
      if let k = k as? FakeAx, let below = path(k) { return below + [n] }
    }
    return a.frame == nil ? nil : [n]
  }
  return path(app.window) ?? []
}

/// How far up `realChain` reads, to find a web area around the element hit.
let axChainMax = 40

/// The element of app `pid` at `p` (global points), then its ancestors up to `axChainMax`, deepest first.
func realChain(_ pid: pid_t, _ p: CGPoint) throws -> [AxSource] {
  let app = AXUIElementCreateApplication(pid)
  AXUIElementSetMessagingTimeout(app, axMessagingTimeout)
  var hit: AXUIElement?
  let e = AXUIElementCopyElementAtPosition(app, Float(p.x), Float(p.y), &hit)
  if e == .noValue || e == .attributeUnsupported || e == .invalidUIElement { return [] }
  if let f = axFail(e) { throw f }
  guard let hit else { return [] }
  var owner: pid_t = 0
  // The hit test of an app's element stays within that app; checked all the same.
  guard AXUIElementGetPid(hit, &owner) == .success, owner == pid else { return [] }
  var chain: [AxSource] = [RealAx(hit)]
  var el = hit
  // Up to the window: whether the element is inside a web area decides how it is clicked (axPressAt).
  while chain.count < axChainMax {
    var v: CFTypeRef?
    guard AXUIElementCopyAttributeValue(el, kAXParentAttribute as CFString, &v) == .success, let v, CFGetTypeID(v) == AXUIElementGetTypeID() else { break }
    el = v as! AXUIElement
    AXUIElementSetMessagingTimeout(el, axMessagingTimeout)
    chain.append(RealAx(el))
  }
  return chain
}

/// A few words for an element: its role and its name (or a text's value), never a secure field's value.
func pressedJson(_ a: AxAttrs, _ action: String, _ region: CGRect) -> [String: Any] {
  var out: [String: Any] = ["role": AxBuilt.wireRole(a), "action": action]
  if let n = a.name ?? (a.secure ? nil : a.value) { out["name"] = String(n.prefix(80)) }
  if let b = axBox(a.frame, region) { out["box"] = b }
  return out
}

/// `ax` `press_at` {x, y, pid}: a click by accessibility, with no event at all. The element of app `pid`
/// at that point of the captured display (fractions; `AXUIElementCopyElementAtPosition` on the app's own
/// element), or the nearest of its ancestors that still contains the point, up to `axPressLevels` and not
/// past a window, a web area or a scroll area: `AXPress` when it offers it, `AXFocused` for a text field,
/// `AXPick` for a menu item. A Chromium or Electron app is asked for its web tree first (`axEnhance`).
/// Inside a web area nothing is performed: the element is answered with `action: "locate"` and `web: true`,
/// for the click to go to its centre by the event rungs (docs/livedesk.md#two-pointers, the ladder).
/// Answers `{pressed: {role, name?, action, box?, hit?, web?}}`; NOT_FOUND with what was hit when nothing
/// there can be pressed (a canvas, a game, a custom view), FAILED for a disabled control.
func axPressAt(_ m: [String: Any]) throws -> [String: Any] {
  if opts.viewOnly { throw AxFail("UNSUPPORTED", "view only: actions are off (--view-only)") }
  guard let pid = (m["pid"] as? NSNumber)?.int32Value, pid > 0, pid != getpid() else { throw AxFail("NOT_FOUND", "which app? (pid)") }
  let region = axRegion()
  let fx = min(max((m["x"] as? NSNumber)?.doubleValue ?? 0, 0), 1)
  let fy = min(max((m["y"] as? NSNumber)?.doubleValue ?? 0, 0), 1)
  let p = CGPoint(x: region.minX + fx * region.width, y: region.minY + fy * region.height)
  axEnhance(pid)
  let chain = opts.testPattern ? (opts.fakeAx ? fakeChain(pid, p) : []) : try realChain(pid, p)
  guard let first = chain.first, let hit = try? first.read() else { throw AxFail("NOT_FOUND", "no element of that app is at that point") }
  let what = { (a: AxAttrs) in "\(AxBuilt.wireRole(a))\((a.name ?? a.value).map { " \"\(String($0.prefix(60)))\"" } ?? "")" }
  // Web content (OPENDIVE's finding: Chromium answers AXPress on a page's button with success and runs no
  // click handler): nothing is pressed there, the element is only located, for the event rungs to click.
  let inWeb = chain.contains { ((try? $0.liveRole()) ?? "").hasPrefix("AXWebArea/") }
  for (i, s) in chain.prefix(axPressLevels).enumerated() {
    guard let a = i == 0 ? hit : try? s.read() else { break }
    if axPressStop.contains(a.role) { break }
    // An ancestor that no longer holds the point is another part of the screen.
    if i > 0, let f = a.frame, f.width > 0, f.height > 0, !f.contains(p) { break }
    var action: String?
    var fail: AxFail?
    if inWeb {
      let ignored = webBaseActions.union(["setValue"])
      let text = axTextRoles.contains(a.role) && a.actions.contains("focus")
      guard text || a.actions.contains(where: { !ignored.contains($0) }) else { continue }
      if a.enabled == false { throw AxFail("FAILED", "the \(what(a)) there is disabled: nothing was clicked") }
      var out = pressedJson(a, "locate", region)
      out["web"] = true
      if i > 0 { out["hit"] = what(hit) }
      return ["pressed": out]
    }
    if a.actions.contains("press") {
      if a.enabled == false { throw AxFail("FAILED", "the \(what(a)) there is disabled: nothing was pressed") }
      action = "press"
      fail = s.perform(kAXPressAction)
    } else if axTextRoles.contains(a.role) && a.actions.contains("focus") {
      action = "focus"
      fail = s.set(kAXFocusedAttribute, kCFBooleanTrue)
    } else if a.role == kAXMenuItemRole && a.actions.contains("select") {
      action = "pick"
      fail = s.perform(kAXPickAction)
    }
    guard let action else { continue }
    if let fail {
      // The press may have happened (a modal sheet it opened keeps the app busy).
      if fail.code == "TIMEOUT" { throw AxFail("TIMEOUT", "the app did not answer in time (the press may still have happened)") }
      throw fail
    }
    var out = pressedJson(a, action, region)
    if i > 0 { out["hit"] = what(hit) }
    return ["pressed": out]
  }
  throw AxFail("NOT_FOUND", "nothing there can be pressed by accessibility: the point is on \(what(hit))")
}

// Finding an element by its name near a point (`ax` `find_named`, docs/desktop.md#live-desk-commands):
// the model says what it means to click, and the click goes to that element's centre, not to where the
// model's eye put it (freefall's and Rikinshah's rule).

/// How far from the given point a named element may lie, in points: the model's eye is off by a little, not by a screen.
let axNamedReach: CGFloat = 240
/// The most elements `find_named` reads.
let axNamedMaxNodes = 4000

/// A name as compared: compatibility forms folded (full-width letters and punctuation, an ellipsis
/// character as three dots), lower case, white space folded, quotes and apostrophes left out wherever they
/// are (a model writes "What's happening?" where the page has "What’s happening?"), and a trailing ellipsis,
/// dot or colon left out.
func axNorm(_ s: String) -> String {
  let quotes = CharacterSet(charactersIn: "\"'`\u{201C}\u{201D}\u{201E}\u{2018}\u{2019}\u{201A}\u{2032}\u{00B4}\u{300C}\u{300D}\u{300E}\u{300F}")
  let folded = s.precomposedStringWithCompatibilityMapping.lowercased()
  let bare = String(String.UnicodeScalarView(folded.unicodeScalars.filter { !quotes.contains($0) }))
  return bare.split(whereSeparator: { $0.isWhitespace }).joined(separator: " ")
    .trimmingCharacters(in: CharacterSet(charactersIn: ".:\u{2026} "))
}

/// The distance from `p` to the nearest point of `f` (0 inside it).
func axDistance(_ p: CGPoint, _ f: CGRect) -> CGFloat {
  let dx = max(f.minX - p.x, 0, p.x - f.maxX)
  let dy = max(f.minY - p.y, 0, p.y - f.maxY)
  return (dx * dx + dy * dy).squareRoot()
}

/// A point as the model's grid (0 to 1000 of the captured display).
func axGrid(_ p: CGPoint, _ region: CGRect) -> String {
  "\(Int(((p.x - region.minX) / region.width * 1000).rounded())) \(Int(((p.y - region.minY) / region.height * 1000).rounded()))"
}

/// What is at `p` of app `pid`, in a few words (`button "Save"`), for a refusal; nil when nothing is.
func axWhatAt(_ pid: pid_t, _ p: CGPoint) -> String? {
  let chain = opts.testPattern ? (opts.fakeAx ? fakeChain(pid, p) : []) : ((try? realChain(pid, p)) ?? [])
  guard let a = try? chain.first?.read() else { return nil }
  return "\(AxBuilt.wireRole(a))\((a.name ?? (a.secure ? nil : a.value)).map { " \"\(String($0.prefix(60)))\"" } ?? "")"
}

/// The app's accessibility windows less those spanning a whole display that the window list leaves out (a
/// system layer, or no capture shows it): Live Desk's overlay in the AI Space client is one, and on 2026-12-17
/// a click named "画笔" on the client's Whiteboard was sent to Live Desk's own caption at the screen's foot.
func axSeenWindows(_ pid: pid_t, _ all: [RealAx]) -> [RealAx] {
  let displays = displayBounds()
  let listed = listedWindows().filter { $0.pid == pid }.map(\.bounds)
  let near = { (a: CGRect, b: CGRect) in abs(a.minX - b.minX) < 2 && abs(a.minY - b.minY) < 2 && abs(a.width - b.width) < 2 && abs(a.height - b.height) < 2 }
  return all.filter { w in
    guard let f = try? w.read().frame else { return true }
    let whole = displays.contains { f.minX <= $0.minX + 1 && f.minY <= $0.minY + 1 && f.maxX >= $0.maxX - 1 && f.maxY >= $0.maxY - 1 }
    return !whole || listed.contains { near($0, f) }
  }
}

/// `ax` `find_named` {pid, x, y, name}: the visible element of app `pid` whose name is `name` (exactly,
/// else one that contains it), the web area of a browser or an Electron app included, nearest to the
/// point (fractions of the captured display); one that can be acted on wins over a text with the same
/// words. Answers `{found: {role, name, box, web?, distance}}` (distance in points); NOT_FOUND, naming
/// what is at the point and where a far match is, when none lies within `axNamedReach`.
func axFindNamed(_ m: [String: Any]) throws -> [String: Any] {
  guard let pid = (m["pid"] as? NSNumber)?.int32Value, pid > 0, pid != getpid() else { throw AxFail("NOT_FOUND", "which app? (pid)") }
  let want = axNorm(m["name"] as? String ?? "")
  guard !want.isEmpty else { throw AxFail("NOT_FOUND", "which name?") }
  let region = axRegion()
  let fx = min(max((m["x"] as? NSNumber)?.doubleValue ?? 0, 0), 1)
  let fy = min(max((m["y"] as? NSNumber)?.doubleValue ?? 0, 0), 1)
  let p = CGPoint(x: region.minX + fx * region.width, y: region.minY + fy * region.height)
  axEnhance(pid)
  var roots: [AxSource] = []
  if opts.testPattern {
    if opts.fakeAx, let app = fakeApps.first(where: { $0.pid == pid }) { roots = [app.window] }
  } else {
    let app = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(app, axMessagingTimeout)
    var v: CFTypeRef?
    if AXUIElementCopyAttributeValue(app, kAXWindowsAttribute as CFString, &v) == .success, let ws = v as? [AXUIElement] {
      let all = axSeenWindows(pid, ws.prefix(8).map { RealAx($0) })
      // The window under the point first: the one the model looked at.
      let under = all.filter { (try? $0.read().frame?.contains(p)) == true }
      roots = under.isEmpty ? Array(all.prefix(3)) : under
    }
  }
  guard !roots.isEmpty else {
    throw AxFail("NOT_FOUND", opts.testPattern ? "the app has no window to look in" : offScreenWhy(pid).map { "nothing was looked for: \($0)" } ?? "the app has no window open to look in")
  }
  let best = axBestNamed(roots, want, p, region)
  let said = m["name"] as? String ?? ""
  guard let b = best, b.distance <= axNamedReach else {
    let at = axWhatAt(pid, p).map { "the point is on \($0)" } ?? "nothing of the app is at the point"
    var msg = "no element named \"\(String(said.prefix(80)))\" near there; \(at)"
    if let far = best, let f = far.attrs.frame { msg += "; one named so is elsewhere, at \(axGrid(CGPoint(x: f.midX, y: f.midY), region))" }
    throw AxFail("NOT_FOUND", msg)
  }
  var out = pressedJson(b.attrs, "locate", region)
  out.removeValue(forKey: "action")
  if b.web { out["web"] = true }
  out["distance"] = Int(b.distance.rounded())
  return ["found": out]
}

/// `ax` `editable_near` {pid, x, y}: the text field or editor (a text role, a page's editable area included: Chrome
/// lists a contenteditable as a text area) of app `pid` that holds the point, else the nearest one within
/// `axNamedReach`, never a password field. For a click before typing that the model put on a label or a
/// placeholder next to the editor (docs/livedesk.md#typing-text). Answers `{found: {role, name?, box, web?,
/// distance}}`; NOT_FOUND when none is near.
func axEditableNear(_ m: [String: Any]) throws -> [String: Any] {
  guard let pid = (m["pid"] as? NSNumber)?.int32Value, pid > 0, pid != getpid() else { throw AxFail("NOT_FOUND", "which app? (pid)") }
  if opts.testPattern { throw AxFail("NOT_FOUND", "no text field near there") }
  let region = axRegion()
  let fx = min(max((m["x"] as? NSNumber)?.doubleValue ?? 0, 0), 1)
  let fy = min(max((m["y"] as? NSNumber)?.doubleValue ?? 0, 0), 1)
  let p = CGPoint(x: region.minX + fx * region.width, y: region.minY + fy * region.height)
  axEnhance(pid)
  let app = AXUIElementCreateApplication(pid)
  AXUIElementSetMessagingTimeout(app, axMessagingTimeout)
  var v: CFTypeRef?
  guard AXUIElementCopyAttributeValue(app, kAXWindowsAttribute as CFString, &v) == .success, let ws = v as? [AXUIElement], !ws.isEmpty else {
    throw AxFail("NOT_FOUND", "the app has no window open to look in")
  }
  let all = axSeenWindows(pid, ws.prefix(8).map { RealAx($0) })
  let under = all.filter { (try? $0.read().frame?.contains(p)) == true }
  var queue: [(AxSource, Int, Bool)] = (under.isEmpty ? Array(all.prefix(3)) : under).map { ($0, 0, false) }
  let deadline = ProcessInfo.processInfo.systemUptime + axDeadline
  var head = 0
  var best: (d: CGFloat, a: AxAttrs, web: Bool)?
  while head < queue.count, head < axNamedMaxNodes, ProcessInfo.processInfo.systemUptime < deadline {
    let (s, depth, inWeb) = queue[head]
    head += 1
    guard let a = try? s.read() else { continue }
    let web = inWeb || a.role == "AXWebArea"
    if web, a.role != "AXWebArea", let f = a.frame, f.width > 0 || f.height > 0, f.intersection(region).isNull { continue }
    if axTextRoles.contains(a.role), !a.secure, let f = a.frame, f.width > 0, f.height > 0, !f.intersection(region).isNull {
      let d = axDistance(p, f)
      // Inside two (an editor in an editor): the smaller one, the one the point means.
      if best == nil || d < best!.d || (d == 0 && best!.d == 0 && f.width * f.height < (best!.a.frame?.width ?? 0) * (best!.a.frame?.height ?? 0)) { best = (d, a, web) }
      continue
    }
    if depth < axMaxDepth { for c in a.children { queue.append((c, depth + 1, web)) } }
  }
  guard let b = best, b.d <= axNamedReach else { throw AxFail("NOT_FOUND", "no text field near there") }
  var out = pressedJson(b.a, "locate", region)
  out.removeValue(forKey: "action")
  if b.web { out["web"] = true }
  out["distance"] = Int(b.d.rounded())
  return ["found": out]
}

/// The element named `want` (normalised, `axNorm`) in the trees below `roots` that `area` (global points:
/// the captured display, or one window) shows, nearest to `p`: an exact name wins over one that contains
/// it, one that can be acted on over a text with the same words. `chain` is the element, then its
/// ancestors up to the root, deepest first (the walk keeps the way down). Nil when none has that name.
struct AxNamed {
  let tier: Int
  let acts: Bool
  let distance: CGFloat
  let attrs: AxAttrs
  let web: Bool
  let chain: [AxSource]
}

func axBestNamed(_ roots: [AxSource], _ want: String, _ p: CGPoint, _ area: CGRect) -> AxNamed? {
  let deadline = ProcessInfo.processInfo.systemUptime + axDeadline
  // (element, depth, inside a web area, the index of its parent in `queue`)
  var queue: [(AxSource, Int, Bool, Int)] = roots.map { ($0, 0, false, -1) }
  var read = 0
  var best: (tier: Int, acts: Bool, d: CGFloat, a: AxAttrs, web: Bool, at: Int)?
  var head = 0
  while head < queue.count, read < axNamedMaxNodes, ProcessInfo.processInfo.systemUptime < deadline {
    let (s, depth, inWeb, _) = queue[head]
    let me = head
    head += 1
    guard let a = try? s.read() else { continue }
    read += 1
    let web = inWeb || a.role == "AXWebArea"
    // Below the fold of a page: not what the picture shows.
    if web, a.role != "AXWebArea", let f = a.frame, f.width > 0 || f.height > 0, f.intersection(area).isNull { continue }
    if let n = a.name ?? (a.secure ? nil : a.value), let f = a.frame, f.width > 0, f.height > 0, !f.intersection(area).isNull {
      let have = axNorm(n)
      let tier = have == want ? 2 : have.contains(want) ? 1 : 0
      if tier > 0 {
        let ignored: Set<String> = web ? webBaseActions : ["scrollTo"]
        let acts = a.actions.contains(where: { !ignored.contains($0) })
        let d = axDistance(p, f)
        let better: Bool = {
          guard let b = best else { return true }
          if tier != b.tier { return tier > b.tier }
          if acts != b.acts { return acts }
          return d < b.d
        }()
        if better { best = (tier, acts, d, a, web, me) }
      }
    }
    if depth < axMaxDepth { for c in a.children { queue.append((c, depth + 1, web, me)) } }
  }
  guard let b = best else { return nil }
  var chain: [AxSource] = []
  var i = b.at
  while i >= 0 {
    chain.append(queue[i].0)
    i = queue[i].3
  }
  return AxNamed(tier: b.tier, acts: b.acts, distance: b.d, attrs: b.a, web: b.web, chain: chain)
}

// Windows as targets (docs/livedesk.md#windows-as-targets): a task is about one window of an app, which may
// be covered by the person's own app, on another desktop or minimised. Its windows are listed whether the
// screen shows them or not, it is pictured alone (ScreenCaptureKit captures a covered window), and it is
// acted on by accessibility where no pointer input can reach it: nothing is raised or activated.

/// `_AXUIElementGetWindow` (HIServices, private but stable for a decade: yabai and Hammerspoon use it): an
/// accessibility window's window-server id. Looked up at run time; nil when it is not there, and windows
/// are then matched by title and frame.
let axGetWindowFn: (@convention(c) (AXUIElement, UnsafeMutablePointer<UInt32>) -> AXError)? = {
  guard let p = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "_AXUIElementGetWindow") else { return nil }
  return unsafeBitCast(p, to: (@convention(c) (AXUIElement, UnsafeMutablePointer<UInt32>) -> AXError).self)
}()

func axWindowId(_ el: AXUIElement) -> UInt32? {
  guard let f = axGetWindowFn else { return nil }
  var id: UInt32 = 0
  return f(el, &id) == .success && id != 0 ? id : nil
}

/// One of an app's windows as the window server lists it, on this desktop or another, minimised too.
struct AppWindowEntry {
  let id: UInt32
  let title: String?
  let bounds: CGRect
  let onScreen: Bool
}

/// The app's ordinary windows, front to back (as `allAppWindows` counts them: titled ones only when any
/// has a title, at least 100 x 100 points, not nearly transparent).
func appWindowEntries(_ pid: pid_t) -> [AppWindowEntry] {
  guard let list = CGWindowListCopyWindowInfo([.excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else { return [] }
  var out: [AppWindowEntry] = []
  for w in list {
    guard (w[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value == pid, (w[kCGWindowLayer as String] as? NSNumber)?.intValue == 0,
      let id = (w[kCGWindowNumber as String] as? NSNumber)?.uint32Value,
      let b = w[kCGWindowBounds as String] as? NSDictionary, let r = CGRect(dictionaryRepresentation: b), r.width >= 100, r.height >= 100
    else { continue }
    if let a = w[kCGWindowAlpha as String] as? NSNumber, a.doubleValue < 0.05 { continue }
    out.append(
      AppWindowEntry(
        id: id, title: clipText(w[kCGWindowName as String] as? String), bounds: r,
        onScreen: (w[kCGWindowIsOnscreen as String] as? NSNumber)?.boolValue == true))
  }
  if out.contains(where: { $0.title != nil }) { out.removeAll { $0.title == nil } }
  return out
}

/// One window of app `pid` by id, on this desktop or not; nil when it is not that app's.
func appWindowEntry(_ pid: pid_t, _ id: UInt32) -> AppWindowEntry? {
  guard let list = CGWindowListCopyWindowInfo([.optionIncludingWindow], id) as? [[String: Any]], let w = list.first,
    (w[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value == pid,
    let b = w[kCGWindowBounds as String] as? NSDictionary, let r = CGRect(dictionaryRepresentation: b)
  else { return nil }
  return AppWindowEntry(
    id: id, title: clipText(w[kCGWindowName as String] as? String), bounds: r, onScreen: (w[kCGWindowIsOnscreen as String] as? NSNumber)?.boolValue == true)
}

/// How much of the window the screen shows (0 to 1): of 36 points spread over it, those where it is the
/// window on top (`listed`: `listedWindows()`, front to back).
func shownShare(_ e: AppWindowEntry, _ listed: [ListedWindow]) -> Double {
  guard e.onScreen else { return 0 }
  var hit = 0
  for i in 0..<6 {
    for j in 0..<6 {
      let p = CGPoint(x: e.bounds.minX + e.bounds.width * (Double(i) + 0.5) / 6, y: e.bounds.minY + e.bounds.height * (Double(j) + 0.5) / 6)
      if listed.first(where: { $0.bounds.contains(p) })?.id == e.id { hit += 1 }
    }
  }
  return (Double(hit) / 36 * 100).rounded() / 100
}

/// The app's accessibility window for a window-server id: by `_AXUIElementGetWindow`, else the one with the
/// same title and frame. Nil when accessibility does not list it (some apps list only the windows of the
/// current desktop, and a minimised one may be missing).
func axWindowFor(_ pid: pid_t, _ id: UInt32) -> AXUIElement? {
  let ws = deskWindows(pid)
  if let w = ws.first(where: { axWindowId($0) == id }) { return w }
  if let w = remoteWindow(pid, id) { return w }
  guard axGetWindowFn == nil || ws.allSatisfy({ axWindowId($0) == nil }), let e = appWindowEntry(pid, id) else { return nil }
  return ws.first { w in
    guard let f = axFrame(w) else { return false }
    let t = clipText(RealAx(w).attribute(kAXTitleAttribute) as? String)
    return t == e.title && abs(f.minX - e.bounds.minX) < 2 && abs(f.minY - e.bounds.minY) < 2 && abs(f.width - e.bounds.width) < 2
  }
}

/// `_AXUIElementCreateWithRemoteToken` (HIServices, private): an element of another process made from its
/// remote token (the pid, 0, 0x636f636f, the element's id). AXWindows lists only the windows of the current
/// desktop (Chrome, 2026-12-16), so a window on another desktop is found the way alt-tab-macos finds them:
/// the ids below `remoteWindowIds` tried one by one for a window whose window-server id is the one asked.
let axRemoteTokenFn: (@convention(c) (CFData) -> Unmanaged<AXUIElement>?)? = {
  guard let p = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "_AXUIElementCreateWithRemoteToken") else { return nil }
  return unsafeBitCast(p, to: (@convention(c) (CFData) -> Unmanaged<AXUIElement>?).self)
}()
let remoteWindowIds: UInt64 = 60_000
/// Windows found by remote token, per pid and window id, and when each app's ids were last tried (only `axQueue` touches them).
var remoteWindows: [pid_t: [UInt32: AXUIElement]] = [:]
var remoteScanned: [pid_t: Double] = [:]

func remoteWindow(_ pid: pid_t, _ wid: UInt32) -> AXUIElement? {
  if let w = remoteWindows[pid]?[wid] {
    var role: CFTypeRef?
    if AXUIElementCopyAttributeValue(w, kAXRoleAttribute as CFString, &role) == .success { return w }
    remoteWindows[pid]?[wid] = nil
  }
  guard let make = axRemoteTokenFn, axGetWindowFn != nil else { return nil }
  // A window no id led to stays unfound for a while: one scan costs up to 2 s.
  let now = ProcessInfo.processInfo.systemUptime
  if let at = remoteScanned[pid], now - at < 10 { return nil }
  remoteScanned[pid] = now
  var token = Data(count: 20)
  withUnsafeBytes(of: pid) { token.replaceSubrange(0..<4, with: $0) }
  withUnsafeBytes(of: Int32(0)) { token.replaceSubrange(4..<8, with: $0) }
  withUnsafeBytes(of: Int32(0x636f_636f)) { token.replaceSubrange(8..<12, with: $0) }
  let until = ProcessInfo.processInfo.systemUptime + 2
  for n in 0..<remoteWindowIds where ProcessInfo.processInfo.systemUptime < until {
    withUnsafeBytes(of: n) { token.replaceSubrange(12..<20, with: $0) }
    guard let el = make(token as CFData)?.takeRetainedValue() else { continue }
    AXUIElementSetMessagingTimeout(el, 0.2)
    var sub: CFTypeRef?
    guard AXUIElementCopyAttributeValue(el, kAXSubroleAttribute as CFString, &sub) == .success,
      let s = sub as? String, s == kAXStandardWindowSubrole || s == kAXDialogSubrole, let id = axWindowId(el)
    else { continue }
    AXUIElementSetMessagingTimeout(el, axMessagingTimeout)
    remoteWindows[pid, default: [:]][id] = el
  }
  return remoteWindows[pid]?[wid]
}

/// A browser window's tabs, when its accessibility tree has a tab group: their names and which one shows.
func axTabs(_ w: AXUIElement) -> [[String: Any]]? {
  var queue: [(AXUIElement, Int)] = [(w, 0)]
  var seen = 0
  while !queue.isEmpty && seen < 300 {
    let (el, depth) = queue.removeFirst()
    seen += 1
    let e = RealAx(el)
    if e.attribute(kAXRoleAttribute) as? String == kAXTabGroupRole {
      let kids = (e.attribute(kAXTabsAttribute) as? [AXUIElement]) ?? (e.attribute(kAXChildrenAttribute) as? [AXUIElement]) ?? []
      let tabs: [[String: Any]] = kids.prefix(60).compactMap { k in
        let t = RealAx(k)
        let role = t.attribute(kAXRoleAttribute) as? String
        guard role == kAXRadioButtonRole || role == "AXTab" else { return nil }
        let name = clipText(t.attribute(kAXTitleAttribute) as? String) ?? clipText(t.attribute(kAXDescriptionAttribute) as? String) ?? ""
        return ["name": String(name.prefix(120)), "selected": (t.attribute(kAXValueAttribute) as? NSNumber)?.boolValue == true]
      }
      if !tabs.isEmpty { return tabs }
    }
    if depth < 6 { queue += ((e.attribute(kAXChildrenAttribute) as? [AXUIElement]) ?? []).map { ($0, depth + 1) } }
  }
  return nil
}

/// [x, y, w, h] of a frame as fractions of `region`, unclipped (a window may lie partly or wholly outside it).
func fracFrame(_ f: CGRect, _ region: CGRect) -> [Double] {
  let r = { (v: Double) in (v * 10000).rounded() / 10000 }
  guard region.width > 0, region.height > 0 else { return [0, 0, 0, 0] }
  return [r((f.minX - region.minX) / region.width), r((f.minY - region.minY) / region.height), r(f.width / region.width), r(f.height / region.height)]
}

/// The fake apps' windows (`--fake-ax`): ids 1 to 3; Slow App's lies under Test App's (half shown).
func fakeWindowEntries(_ pid: pid_t) -> [(entry: AppWindowEntry, shown: Double, window: FakeAx)] {
  fakeApps.enumerated().compactMap { i, app in
    guard app.pid == pid, let f = try? app.window.read().frame else { return nil }
    return (AppWindowEntry(id: UInt32(i + 1), title: app.window.name, bounds: f, onScreen: true), i == 1 ? 0.5 : 1, app.window)
  }
}

/// `ax` `windows` {pid, tabs?}: the app's windows, on this desktop or another, minimised ones too: `{windows:
/// [{id, title?, frame, onScreen, shown, ax, minimized?, main?, tabs?}]}`, front to back; `frame` as
/// fractions of the captured display, `shown` how much of it the screen shows, `ax` whether accessibility
/// lists it (its tree can be read and acted on), `tabs` a browser window's tabs (with `tabs: true`).
func axAppWindows(_ m: [String: Any]) throws -> [String: Any] {
  guard let pid = (m["pid"] as? NSNumber)?.int32Value, pid > 0, pid != getpid() else { throw AxFail("NOT_FOUND", "which app? (pid)") }
  let region = axRegion()
  if opts.testPattern {
    let ws: [[String: Any]] = (opts.fakeAx ? fakeWindowEntries(pid) : []).map { w in
      var o: [String: Any] = ["id": Int(w.entry.id), "frame": fracFrame(w.entry.bounds, region), "onScreen": true, "shown": w.shown, "ax": true]
      if let t = w.entry.title { o["title"] = t }
      if w.entry.id == 3 && m["tabs"] as? Bool == true { o["tabs"] = [["name": "Home / X", "selected": true], ["name": "Inbox", "selected": false]] }
      return o
    }
    return ["windows": ws]
  }
  let listed = listedWindows()
  let trusted = axTrusted()
  var byId: [UInt32: AXUIElement] = [:]
  var main: UInt32?
  if trusted {
    for w in deskWindows(pid) { if let id = axWindowId(w) { byId[id] = w } }
    let app = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(app, axMessagingTimeout)
    var v: CFTypeRef?
    if AXUIElementCopyAttributeValue(app, kAXMainWindowAttribute as CFString, &v) == .success, let v, CFGetTypeID(v) == AXUIElementGetTypeID() {
      main = axWindowId(v as! AXUIElement)
    }
  }
  var out: [[String: Any]] = []
  for e in appWindowEntries(pid).prefix(40) {
    var o: [String: Any] = ["id": Int(e.id), "frame": fracFrame(e.bounds, region), "onScreen": e.onScreen, "shown": shownShare(e, listed)]
    if let t = e.title { o["title"] = t }
    let w = byId[e.id] ?? (trusted ? (axGetWindowFn == nil ? axWindowFor(pid, e.id) : remoteWindow(pid, e.id)) : nil)
    o["ax"] = w != nil
    if let w {
      if axBool(w, kAXMinimizedAttribute) == true { o["minimized"] = true }
      if m["tabs"] as? Bool == true, let tabs = axTabs(w) { o["tabs"] = tabs }
    }
    if main == e.id { o["main"] = true }
    out.append(o)
  }
  return ["windows": out]
}

/// The window an op names (`window`) of app `pid`: its tree's root and its frame (global points).
func axWindowRoot(_ m: [String: Any], _ pid: pid_t) throws -> (root: AxSource, frame: CGRect, id: UInt32) {
  guard let wid = (m["window"] as? NSNumber)?.uint32Value, wid > 0 else { throw AxFail("NOT_FOUND", "which window? (window)") }
  if opts.testPattern {
    guard opts.fakeAx, let w = fakeWindowEntries(pid).first(where: { $0.entry.id == wid }) else { throw AxFail("NOT_FOUND", "no window \(wid) of that app") }
    return (w.window, w.entry.bounds, wid)
  }
  guard let e = appWindowEntry(pid, wid) else { throw AxFail("NOT_FOUND", "no window \(wid) of that app (it was closed?)") }
  guard let w = axWindowFor(pid, wid) else {
    throw AxFail(
      "UNSUPPORTED",
      "the app's accessibility does not list that window (\(e.onScreen ? "it is on this desktop" : "it is on another desktop or minimised")), so it cannot be acted on in the background")
  }
  return (RealAx(w), e.bounds, wid)
}

/// What the window holds, in one number: its title and up to `limit` nodes' role, name, value and enabled
/// state, breadth first. A browser does not draw a window that is not in front (Chrome, measured 2026-12-16:
/// its picture keeps the last drawn frame), so the covered rung tells what its action changed from this, read
/// before and after (`tree` in its answers).
func windowDigest(_ root: AxSource, limit: Int = 600) -> Int {
  var h = Hasher()
  var queue: [AxSource] = [root]
  var n = 0
  let deadline = ProcessInfo.processInfo.systemUptime + 0.6
  while !queue.isEmpty, n < limit, ProcessInfo.processInfo.systemUptime < deadline {
    let s = queue.removeFirst()
    n += 1
    guard let a = try? s.read() else { continue }
    h.combine(a.role)
    h.combine(a.name)
    h.combine(a.value)
    h.combine(a.enabled)
    queue.append(contentsOf: a.children)
  }
  if let r = root as? RealAx { h.combine(r.attribute(kAXTitleAttribute) as? String) }
  return h.finalize()
}

/// Whether the window's tree changed after an action, read again for up to `wait` s (a page answers a moment later).
func treeChanged(_ root: AxSource, from before: Int, wait: Double = 0.5) -> Bool {
  let until = ProcessInfo.processInfo.systemUptime + wait
  repeat {
    Thread.sleep(forTimeInterval: 0.08)
    if windowDigest(root) != before { return true }
  } while ProcessInfo.processInfo.systemUptime < until
  return false
}

/// The point `x`, `y` of a message as fractions of `frame` (a window's), in global points.
func pointIn(_ frame: CGRect, _ m: [String: Any]) -> CGPoint {
  let fx = min(max((m["x"] as? NSNumber)?.doubleValue ?? 0.5, 0), 1)
  let fy = min(max((m["y"] as? NSNumber)?.doubleValue ?? 0.5, 0), 1)
  return CGPoint(x: frame.minX + fx * frame.width, y: frame.minY + fy * frame.height)
}

/// The element of app `pid` at `p`, deepest first, when it lies in window `wid`: the app's own hit test may
/// answer from another of its windows above that one there (the person's other browser window).
/// The app's hit test is asked first; where it answers from another window (or a window on another desktop,
/// which no hit test reaches), the window's own tree is walked down to the deepest element holding the point.
func chainIn(_ pid: pid_t, _ wid: UInt32, _ root: AxSource, _ p: CGPoint) throws -> [AxSource] {
  if opts.testPattern { return opts.fakeAx ? fakeChain(pid, p) : [] }
  let chain = try realChain(pid, p)
  let window = chain.compactMap { $0 as? RealAx }.first { $0.attribute(kAXRoleAttribute) as? String == kAXWindowRole }
  if let window, axWindowId(window.el) == wid { return chain }
  return axPathAt(root, p)
}

/// The deepest element below `root` whose frame holds `p`, then its ancestors up to `root`, deepest first:
/// every child holding the point is gone into (a browser keeps empty groups over its page), the deepest
/// path wins, a later sibling over an earlier one (it draws on top).
func axPathAt(_ root: AxSource, _ p: CGPoint) -> [AxSource] {
  let deadline = ProcessInfo.processInfo.systemUptime + axDeadline
  var best: [AxSource] = []
  var budget = 3000
  func go(_ s: AxSource, _ path: [AxSource]) {
    guard budget > 0, path.count < axMaxDepth, ProcessInfo.processInfo.systemUptime < deadline, let a = try? s.read() else { return }
    budget -= 1
    if path.count >= best.count { best = path }
    for c in a.children {
      guard let f = (try? c.read())?.frame, f.width > 0, f.height > 0, f.contains(p) else { continue }
      go(c, path + [c])
    }
  }
  go(root, [root])
  return best.count > 1 ? best.reversed() : []
}

/// The last field `press_in` focused, per app and window: `type_in` types there when the app's own focus
/// (the person's, in the app's key window) is elsewhere. Only `axQueue` touches it.
var axLastFocus: [pid_t: (window: UInt32, src: AxSource)] = [:]

/// Presses (or focuses, picks, opens the menu of) the first element of `chain` that takes it, up to
/// `axPressLevels`, web content included: in a covered window no pointer input reaches the page, and
/// Chromium's AXPress runs the page's pointerdown and click handlers (measured 2026-12-16). `count` 2
/// presses twice; `menu` shows the element's menu.
func pressChain(_ chain: [AxSource], _ p: CGPoint?, _ frame: CGRect, count: Int, menu: Bool, pid: pid_t, wid: UInt32) throws -> [String: Any] {
  guard let first = chain.first, let hit = try? first.read() else { throw AxFail("NOT_FOUND", "no element of that window is there") }
  let what = { (a: AxAttrs) in "\(AxBuilt.wireRole(a))\((a.name ?? (a.secure ? nil : a.value)).map { " \"\(String($0.prefix(60)))\"" } ?? "")" }
  let inWeb = chain.contains { ((try? $0.liveRole()) ?? "").hasPrefix("AXWebArea/") }
  for (i, s) in chain.prefix(axPressLevels).enumerated() {
    guard let a = i == 0 ? hit : try? s.read() else { break }
    if axPressStop.contains(a.role) { break }
    if i > 0, let p, let f = a.frame, f.width > 0, f.height > 0, !f.contains(p) { break }
    var action: String?
    var fail: AxFail?
    if menu {
      guard a.actions.contains("showMenu") else { continue }
      action = "menu"
      fail = s.perform(kAXShowMenuAction)
    } else if axTextRoles.contains(a.role) && a.actions.contains("focus") {
      action = "focus"
      fail = s.set(kAXFocusedAttribute, kCFBooleanTrue)
      if fail == nil { axLastFocus[pid] = (wid, s) }
    } else if a.actions.contains("press") {
      if a.enabled == false { throw AxFail("FAILED", "the \(what(a)) there is disabled: nothing was pressed") }
      action = "press"
      for n in 0..<count {
        if n > 0 { usleep(80_000) }
        fail = s.perform(kAXPressAction)
        if fail != nil { break }
      }
    } else if a.role == kAXMenuItemRole && a.actions.contains("select") {
      action = "pick"
      fail = s.perform(kAXPickAction)
    }
    guard let action else { continue }
    if let fail {
      if fail.code == "TIMEOUT" { throw AxFail("TIMEOUT", "the app did not answer in time (the press may still have happened)") }
      throw fail
    }
    var out = pressedJson(a, action, frame)
    if inWeb { out["web"] = true }
    if i > 0 { out["hit"] = what(hit) }
    if action == "press" && count > 1 { out["count"] = count }
    return ["pressed": out]
  }
  throw AxFail("NOT_FOUND", "nothing there can be pressed by accessibility: it is \(what(hit))")
}

/// `ax` `press_in` {pid, window, x, y, name?, count?, menu?}: a click on one window of the app by
/// accessibility, wherever the window is (covered, another desktop) and without raising it: the element
/// named `name` nearest to the point (fractions of the WINDOW), else the element at the point when it lies
/// in that window; pressed, a text field focused, a menu item picked (web content too). Answers `{pressed:
/// {role, name?, action: press | focus | pick | menu, box?, hit?, web?, count?}}`, `box` as fractions of
/// the window.
func axPressIn(_ m: [String: Any]) throws -> [String: Any] {
  if opts.viewOnly { throw AxFail("UNSUPPORTED", "view only: actions are off (--view-only)") }
  guard let pid = (m["pid"] as? NSNumber)?.int32Value, pid > 0, pid != getpid() else { throw AxFail("NOT_FOUND", "which app? (pid)") }
  let (root, frame, wid) = try axWindowRoot(m, pid)
  let p = pointIn(frame, m)
  axEnhance(pid)
  let count = min(max((m["count"] as? NSNumber)?.intValue ?? 1, 1), 2)
  let menu = m["menu"] as? Bool == true
  if let said = m["name"] as? String, !axNorm(said).isEmpty {
    guard let b = axBestNamed([root], axNorm(said), p, frame), b.distance <= axNamedReach else {
      var msg = "no element named \"\(String(said.prefix(80)))\" near there in that window"
      if let far = axBestNamed([root], axNorm(said), p, frame), let f = far.attrs.frame {
        msg += "; one named so is elsewhere in it, at \(axGrid(CGPoint(x: f.midX, y: f.midY), frame)) of the window"
      }
      throw AxFail("NOT_FOUND", msg)
    }
    let before = windowDigest(root)
    return withTree(try pressChain(b.chain, nil, frame, count: count, menu: menu, pid: pid, wid: wid), root, before)
  }
  let chain = try chainIn(pid, wid, root, p)
  guard !chain.isEmpty else {
    throw AxFail("NOT_FOUND", "at that point accessibility answers from another window of the app, or from nothing: name what to click (click x y \"name\")")
  }
  let before = windowDigest(root)
  return withTree(try pressChain(chain, p, frame, count: count, menu: menu, pid: pid, wid: wid), root, before)
}

/// `pressed` with `tree`: whether the window's tree changed after it (`windowDigest`).
func withTree(_ answer: [String: Any], _ root: AxSource, _ before: Int) -> [String: Any] {
  guard var p = answer["pressed"] as? [String: Any] else { return answer }
  if !opts.testPattern { p["tree"] = treeChanged(root, from: before) }
  return ["pressed": p]
}

/// `ax` `type_in` {pid, window, text}: text into the field focused in that window, by accessibility (no key
/// event, no window brought forward): the app's focused element when it lies in that window, else the field
/// `press_in` focused there last. The selection is replaced (`AXSelectedText`, as typing does), else the
/// text is added at the end of the value. Never into a secure field. Answers `{typed: {how, role,
/// readBack: {length, equals}}}`: `equals`, the field now ends with the text.
func axTypeIn(_ m: [String: Any]) throws -> [String: Any] {
  if opts.viewOnly { throw AxFail("UNSUPPORTED", "view only: actions are off (--view-only)") }
  guard let pid = (m["pid"] as? NSNumber)?.int32Value, pid > 0, pid != getpid() else { throw AxFail("NOT_FOUND", "which app? (pid)") }
  guard let text = m["text"] as? String, !text.isEmpty else { throw AxFail("FAILED", "type_in needs text") }
  let (_, _, wid) = try axWindowRoot(m, pid)
  var field: AxSource?
  if opts.testPattern {
    if let last = axLastFocus[pid], last.window == wid { field = last.src }
  } else {
    let app = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(app, axMessagingTimeout)
    var v: CFTypeRef?
    if AXUIElementCopyAttributeValue(app, kAXFocusedUIElementAttribute as CFString, &v) == .success, let v, CFGetTypeID(v) == AXUIElementGetTypeID() {
      let el = RealAx(v as! AXUIElement)
      if let w = el.attribute(kAXWindowAttribute), CFGetTypeID(w) == AXUIElementGetTypeID(), axWindowId(w as! AXUIElement) == wid { field = el }
    }
    if field == nil, let last = axLastFocus[pid], last.window == wid, (try? last.src.liveRole()) != nil { field = last.src }
  }
  guard let field else { throw AxFail("NOT_FOUND", "no field is focused in that window: click the field first (click x y \"its name\")") }
  let a = try field.read()
  if a.secure { throw AxFail("UNSUPPORTED", "the focused field is a password field: nothing was typed") }
  // A text role only: a browser lists setValue on every group, and a value set on one types nothing (measured
  // on 2026-12-16: AXValue written onto the Draft.js editor's wrapper group, the page unchanged).
  guard axTextRoles.contains(a.role) || (a.actions.contains("setValue") && a.role != "AXGroup" && a.role != "AXWebArea") else {
    throw AxFail("UNSUPPORTED", "the focused element (\(AxBuilt.wireRole(a))) takes no text by accessibility")
  }
  let before = field.valueNow() ?? ""
  var how = "selectedText"
  if field.set(kAXSelectedTextAttribute, text as NSString) != nil || (field.valueNow() ?? "") == before {
    how = "value"
    if let f = field.set(kAXValueAttribute, (before + text) as NSString) { throw f }
  }
  // A browser applies the value in its page a moment later: read back for up to 0.4 s.
  var now = field.valueNow() ?? ""
  let until = ProcessInfo.processInfo.systemUptime + 0.4
  while !now.hasSuffix(text), ProcessInfo.processInfo.systemUptime < until {
    Thread.sleep(forTimeInterval: 0.05)
    now = field.valueNow() ?? ""
  }
  return ["typed": ["how": how, "role": AxBuilt.wireRole(a), "readBack": ["length": now.utf16.count, "equals": now.hasSuffix(text)]]]
}

// ───────────── typing text (docs/livedesk.md#typing-text) ─────────────

/// Splits text into pieces of at most `max` UTF-16 units, never inside a character (a CGEvent carries at most
/// 20 units of text: more is cut off without an error).
func textChunks(_ s: String, max: Int) -> [[UniChar]] {
  var out: [[UniChar]] = []
  var cur: [UniChar] = []
  for ch in s {
    let u = Array(String(ch).utf16)
    if !cur.isEmpty && cur.count + u.count > max {
      out.append(cur)
      cur = []
    }
    cur.append(contentsOf: u)
  }
  if !cur.isEmpty { out.append(cur) }
  return out
}

/// The text of app `pid`'s focused element (its `AXValue`), its role, and where its selection is; nil when no
/// element of the app has the focus or it has no text value. A page's field needs the app's web tree on
/// (`axEnhance`). Never a password field's value.
func focusedText(_ pid: pid_t) -> (role: String, value: String?, secure: Bool, selection: NSRange?, el: RealAx)? {
  axEnhance(pid)
  let app = AXUIElementCreateApplication(pid)
  AXUIElementSetMessagingTimeout(app, axMessagingTimeout)
  var v: CFTypeRef?
  guard AXUIElementCopyAttributeValue(app, kAXFocusedUIElementAttribute as CFString, &v) == .success, let v, CFGetTypeID(v) == AXUIElementGetTypeID() else { return nil }
  let el = RealAx(v as! AXUIElement)
  let role = el.attribute(kAXRoleAttribute) as? String ?? "AXUnknown"
  let sub = el.attribute(kAXSubroleAttribute) as? String
  let secure = role == "AXSecureTextField" || sub == kAXSecureTextFieldSubrole
  var sel: NSRange?
  if let r = el.attribute(kAXSelectedTextRangeAttribute), CFGetTypeID(r) == AXValueGetTypeID() {
    var range = CFRange()
    if AXValueGetValue(r as! AXValue, .cfRange, &range) { sel = NSRange(location: range.location, length: range.length) }
  }
  return (role, secure ? nil : el.valueNow(), secure, sel, el)
}

/// `ax` `read_focused` {pid}: what the app's focused field holds now (`focusedText`), for the read-back after
/// typing. Answers `{focused: {role, text?, length?, selection?}}`, `focused` NSNull when nothing is focused.
func axReadFocused(_ m: [String: Any]) throws -> [String: Any] {
  guard let pid = (m["pid"] as? NSNumber)?.int32Value, pid > 0, pid != getpid() else { throw AxFail("NOT_FOUND", "which app? (pid)") }
  if opts.testPattern { return ["focused": NSNull()] }
  guard let f = focusedText(pid) else { return ["focused": NSNull()] }
  var out: [String: Any] = ["role": f.role]
  if f.secure { out["secure"] = true }
  if let t = f.value {
    out["text"] = String(t.prefix(4000))
    out["length"] = t.count
  }
  if let s = f.selection { out["selection"] = [s.location, s.length] }
  return ["focused": out]
}

/// The pasteboard's items, every type's data, to be put back exactly.
func pasteboardSnapshot(_ pb: NSPasteboard) -> [[(NSPasteboard.PasteboardType, Data)]] {
  (pb.pasteboardItems ?? []).map { item in item.types.compactMap { t in item.data(forType: t).map { (t, $0) } } }
}

func pasteboardRestore(_ pb: NSPasteboard, _ items: [[(NSPasteboard.PasteboardType, Data)]]) {
  pb.clearContents()
  let objs = items.compactMap { entries -> NSPasteboardItem? in
    if entries.isEmpty { return nil }
    let it = NSPasteboardItem()
    for (t, d) in entries { it.setData(d, forType: t) }
    return it
  }
  if !objs.isEmpty { pb.writeObjects(objs) }
}

/// The app's own menu item of the ⌘`char` shortcut (Edit ▸ Paste for V, Select All for A, found by the shortcut
/// whatever the menu's language), or nil. Chrome takes ⌘V and ⌘A from its menu's key equivalents: posted to its
/// pid they reach the page as keys and do nothing (measured 2026-12-16 on the rig: keydown Meta, keydown v, no
/// paste event; the person's ⌘A and delete left X's compose box as it was).
func cmdMenuItem(_ pid: pid_t, _ char: String) -> AXUIElement? {
  let app = AXUIElementCreateApplication(pid)
  AXUIElementSetMessagingTimeout(app, axMessagingTimeout)
  func kids(_ e: AXUIElement) -> [AXUIElement] {
    var v: CFTypeRef?
    guard AXUIElementCopyAttributeValue(e, kAXChildrenAttribute as CFString, &v) == .success, let a = v as? [AXUIElement] else { return [] }
    return a
  }
  func str(_ e: AXUIElement, _ k: String) -> String? {
    var v: CFTypeRef?
    return AXUIElementCopyAttributeValue(e, k as CFString, &v) == .success ? v as? String : nil
  }
  func num(_ e: AXUIElement, _ k: String) -> Int? {
    var v: CFTypeRef?
    return AXUIElementCopyAttributeValue(e, k as CFString, &v) == .success ? (v as? NSNumber)?.intValue : nil
  }
  var bar: CFTypeRef?
  guard AXUIElementCopyAttributeValue(app, kAXMenuBarAttribute as CFString, &bar) == .success, let bar, CFGetTypeID(bar) == AXUIElementGetTypeID() else { return nil }
  // Menu bar ▸ menu bar item ▸ menu ▸ items: ⌘V with no other modifier (0) is Paste.
  for top in kids(bar as! AXUIElement) {
    for menu in kids(top) {
      for item in kids(menu) where str(item, kAXMenuItemCmdCharAttribute)?.uppercased() == char && (num(item, kAXMenuItemCmdModifiersAttribute) ?? -1) == 0 {
        return item
      }
    }
  }
  return nil
}

/// A field's text that reads as empty: nothing but white space, line ends, no-break and zero-width spaces (an empty
/// Draft.js editor reads "\n" by accessibility).
func typedNormEmpty(_ s: String) -> Bool {
  s.unicodeScalars.allSatisfy { CharacterSet.whitespacesAndNewlines.contains($0) || [0x00A0, 0x202F, 0x200B, 0x200C, 0x200D, 0xFEFF].contains($0.value) }
}

/// How the text of `type_text` went in.
enum TypeHow: String { case chunks, paste, ax }

/// `ax` `type_text` {pid, window?, text, how, road?, chunk?, gapMs?, vk?, upText?}: text into app `pid`'s focused
/// field, then read back. `how`: `chunks`, key events carrying the text in pieces of `chunk` UTF-16 units (at
/// most 20), `gapMs` apart, on virtual key `vk` (the key-up carrying the text too when `upText`); `paste`, the
/// text on the pasteboard, ⌘V, the person's pasteboard put back exactly once the field shows the text (or after
/// 2 s), unless something else wrote to it meanwhile; `ax`, the field's `AXSelectedText` set (the selection is
/// replaced, at the caret it is inserted). `road`: `private` (SkyLight, to that window without raising it) or
/// `event` (CGEvent by pid). `clear`: the field's text selected (⌘A) and deleted by that road first (text may
/// then be empty). Answers `{typed: {how, road, ms, before, after, role, restored?, landed?, cleared?}}`: the
/// field's text before and after (`after` read until it holds the text or 1.5 s passed); a clear that left
/// text answers at once with `cleared` false and nothing typed.
func axTypeText(_ m: [String: Any]) throws -> [String: Any] {
  if opts.viewOnly { throw AxFail("UNSUPPORTED", "view only: actions are off (--view-only)") }
  guard let pid = (m["pid"] as? NSNumber)?.int32Value, pid > 0, pid != getpid() else { throw AxFail("NOT_FOUND", "which app? (pid)") }
  let clear = m["clear"] as? Bool ?? false
  guard let text = m["text"] as? String, !text.isEmpty || clear, text.count <= 4000 else { throw AxFail("FAILED", "type_text needs a text of at most 4000 characters") }
  guard let how = TypeHow(rawValue: m["how"] as? String ?? "") else { throw AxFail("UNSUPPORTED", "how is chunks, paste or ax") }
  let road = m["road"] as? String ?? "private"
  if opts.testPattern { return ["typed": ["how": how.rawValue, "road": road, "ms": 0, "before": "", "after": text, "role": "AXTextArea"]] }
  guard let f0 = focusedText(pid) else { throw AxFail("NOT_FOUND", "no field of that app has the focus: click the field first") }
  if f0.secure { throw AxFail("UNSUPPORTED", "the focused field is a password field: nothing was typed") }
  let before = f0.value ?? ""
  let start = ProcessInfo.processInfo.systemUptime
  var out: [String: Any] = ["how": how.rawValue, "road": road, "role": f0.role]
  var win: ListedWindow?
  if let wid = (m["window"] as? NSNumber)?.uint32Value, wid > 0, let e = appWindowEntry(pid, wid) {
    win = ListedWindow(id: wid, pid: pid, owner: nil, title: e.title, bounds: e.bounds, layer: 0, sharing: 1)
  } else {
    win = appWindows(pid).first
  }
  // The app in front: no focus records (see `privateInput`), its window is active already.
  let inFront = NSWorkspace.shared.frontmostApplication?.processIdentifier == pid
  // Key events by the road asked: the private one (focus records around them, each key authenticated) or by pid.
  func keys(_ body: (_ post: (CGEvent) -> Void) throws -> Void) throws {
    if road == "private" {
      guard case .success(let sl) = SkyLight.loaded else { throw AxFail("UNSUPPORTED", "the private route is not on this system") }
      let psn = inFront ? nil : win.flatMap { sl.psn(of: $0.id) }
      let focused = win.flatMap { w in psn.map { sl.focusRecord($0, w.id, activated: true) } } ?? false
      defer { if focused, let psn, let win { _ = sl.focusRecord(psn, win.id, activated: false) } }
      try body { e in
        sl.setIntField(e, 40, Int64(pid))
        if let win { sl.setIntField(e, 51, Int64(win.id)) }
        stampNow(e)
        _ = sl.authenticate(e, pid)
        sl.postToPid(pid, e)
      }
      privateAt = ProcessInfo.processInfo.systemUptime
    } else {
      try body { e in
        stampNow(e)
        e.setIntegerValueField(.eventTargetUnixProcessID, value: Int64(pid))
        e.postToPid(pid)
      }
      postedAt = ProcessInfo.processInfo.systemUptime
    }
  }
  let source = CGEventSource(stateID: .privateState)
  source?.userData = injectedMark
  // `clear`: everything in the field selected (⌘A) and deleted first, by the same road; read until it is empty.
  if clear && typedNormEmpty(before) {
    // An empty editor that reads as a line end (Draft.js reads "\n" when empty): nothing to delete.
    out["cleared"] = true
    out["selectAll"] = "none"
  } else if clear {
    // The whole text selected on the field itself (`AXSelectedTextRange`): no menu, no key, so the page keeps its
    // focus (on the rig of 2026-12-16 the menu's Select All on Draft.js was followed by a blur, and the delete then
    // removed one character). Else Select All from the app's menu (as ⌘A reaches it), else ⌘A as keys; then delete.
    // `select` (ax, menu, keys) forces one way, for the rig.
    let want = m["select"] as? String
    var by = ""
    let t0 = ProcessInfo.processInfo.systemUptime
    if want == nil || want == "ax" {
      let n = (before as NSString).length
      var range = CFRange(location: 0, length: n)
      if let v = AXValueCreate(.cfRange, &range), f0.el.set(kAXSelectedTextRangeAttribute, v) == nil {
        let until = ProcessInfo.processInfo.systemUptime + 0.3
        repeat {
          if let s = focusedText(pid)?.selection, s.location == 0, s.length >= n { by = "ax"; break }
          usleep(30_000)
        } while ProcessInfo.processInfo.systemUptime < until
      }
    }
    if by.isEmpty && want != "keys", want == nil || want == "menu" || want == "ax",
       cmdMenuItem(pid, "A").map({ AXUIElementPerformAction($0, kAXPressAction as CFString) == .success }) ?? false {
      by = "menu"
    }
    let menuAll = by == "ax" || by == "menu"
    out["selectAll"] = menuAll ? by : "keys"
    out["selectMs"] = Int(((ProcessInfo.processInfo.systemUptime - t0) * 1000).rounded())
    try keys { post in
      let cmd = CGEventFlags(rawValue: 0x100 | CGEventFlags.maskCommand.rawValue | 0x0008)
      let plain = CGEventFlags(rawValue: 0x100)
      if !menuAll {
        for (kc, down, flags, mod) in [(CGKeyCode(0x37), true, cmd, true), (CGKeyCode(0x00), true, cmd, false), (CGKeyCode(0x00), false, cmd, false), (CGKeyCode(0x37), false, plain, true)] {
          guard let e = CGEvent(keyboardEventSource: source, virtualKey: kc, keyDown: down) else { continue }
          if mod { e.type = .flagsChanged }
          e.flags = flags
          post(e)
          usleep(8_000)
        }
      }
      usleep(60_000)
      for down in [true, false] {
        guard let e = CGEvent(keyboardEventSource: source, virtualKey: 0x33, keyDown: down) else { continue }
        e.flags = plain
        post(e)
        usleep(8_000)
      }
    }
    var now = focusedText(pid)?.value ?? ""
    let until = ProcessInfo.processInfo.systemUptime + 1.0
    while !typedNormEmpty(now), ProcessInfo.processInfo.systemUptime < until {
      usleep(50_000)
      now = focusedText(pid)?.value ?? ""
    }
    out["cleared"] = typedNormEmpty(now)
    out["clearMs"] = Int(((ProcessInfo.processInfo.systemUptime - t0) * 1000).rounded())
    if !typedNormEmpty(now) || text.isEmpty {
      out["ms"] = Int(((ProcessInfo.processInfo.systemUptime - start) * 1000).rounded())
      out["before"] = String(before.prefix(4000))
      out["after"] = String(now.prefix(4000))
      return ["typed": out]
    }
  }
  if clear && text.isEmpty && out["after"] == nil {
    out["ms"] = Int(((ProcessInfo.processInfo.systemUptime - start) * 1000).rounded())
    out["before"] = String(before.prefix(4000))
    out["after"] = String((focusedText(pid)?.value ?? "").prefix(4000))
    return ["typed": out]
  }
  let base = clear ? "" : before
  switch how {
  case .chunks:
    let size = min(max((m["chunk"] as? NSNumber)?.intValue ?? 20, 1), 20)
    let gap = UInt32(min(max((m["gapMs"] as? NSNumber)?.intValue ?? 15, 0), 200)) * 1000
    let vk = CGKeyCode(min(max((m["vk"] as? NSNumber)?.intValue ?? 0, 0), 0x7f))
    let upText = m["upText"] as? Bool ?? false
    try keys { post in
      for (i, c) in textChunks(text, max: size).enumerated() {
        if i > 0 && gap > 0 { usleep(gap) }
        for down in [true, false] {
          guard let e = CGEvent(keyboardEventSource: source, virtualKey: vk, keyDown: down) else { throw AxFail("FAILED", "a key event could not be made") }
          if down || upText { c.withUnsafeBufferPointer { e.keyboardSetUnicodeString(stringLength: c.count, unicodeString: $0.baseAddress) } }
          e.flags = CGEventFlags(rawValue: 0x100)
          post(e)
        }
      }
    }
  case .paste:
    let pb = NSPasteboard.general
    let saved = pasteboardSnapshot(pb)
    pb.clearContents()
    let item = NSPasteboardItem()
    item.setString(text, forType: .string)
    // nspasteboard.org: clipboard managers leave transient and concealed content out of their history.
    for t in ["org.nspasteboard.TransientType", "org.nspasteboard.ConcealedType", "org.nspasteboard.AutoGeneratedType"] { item.setData(Data(), forType: NSPasteboard.PasteboardType(t)) }
    guard pb.writeObjects([item]) else {
      pasteboardRestore(pb, saved)
      throw AxFail("FAILED", "the text could not be put on the pasteboard; nothing was typed")
    }
    let ours = pb.changeCount
    // The app's Paste menu item first (as a person's ⌘V reaches it), else ⌘V as keys by the road asked.
    if let item = cmdMenuItem(pid, "V"), AXUIElementPerformAction(item, kAXPressAction as CFString) == .success {
      out["by"] = "menu"
    } else {
      out["by"] = "keys"
      try keys { post in
      let cmd = CGEventFlags(rawValue: 0x100 | CGEventFlags.maskCommand.rawValue | 0x0008)
      for (kc, down, flags) in [(CGKeyCode(0x37), true, cmd), (CGKeyCode(0x09), true, cmd), (CGKeyCode(0x09), false, cmd), (CGKeyCode(0x37), false, CGEventFlags(rawValue: 0x100))] {
        guard let e = CGEvent(keyboardEventSource: source, virtualKey: kc, keyDown: down) else { continue }
        if kc == 0x37 { e.type = .flagsChanged }
        e.flags = flags
        post(e)
        usleep(8_000)
      }
    }
    }
    // The person's pasteboard back once the field shows the text: a restore before the app read it would paste theirs.
    let until = ProcessInfo.processInfo.systemUptime + 2.0
    var landed = false
    while ProcessInfo.processInfo.systemUptime < until {
      usleep(50_000)
      if let now = focusedText(pid)?.value, now != base, now.contains(text) { landed = true; break }
    }
    usleep(150_000)
    var restored = false
    if pb.changeCount == ours {
      pasteboardRestore(pb, saved)
      restored = true
    }
    out["restored"] = restored
    out["landed"] = landed
  case .ax:
    if let fail = f0.el.set(kAXSelectedTextAttribute, text as NSString) { throw fail }
  }
  // Read back: the field until it holds the text, at most 1.5 s.
  var after = focusedText(pid)?.value ?? ""
  let until = ProcessInfo.processInfo.systemUptime + 1.5
  while !after.contains(text), ProcessInfo.processInfo.systemUptime < until {
    usleep(60_000)
    after = focusedText(pid)?.value ?? ""
  }
  out["ms"] = Int(((ProcessInfo.processInfo.systemUptime - start) * 1000).rounded())
  out["before"] = String(before.prefix(4000))
  out["after"] = String(after.prefix(4000))
  return ["typed": out]
}

/// The raw accessibility action names of an element (`AxAttrs.actions` has Live Desk's names).
func rawActions(_ el: AXUIElement) -> [String] {
  var acts: CFArray?
  AXUIElementCopyActionNames(el, &acts)
  return acts as? [String] ?? []
}

/// `ax` `scroll_in` {pid, window, x, y, dy, dx?}: a scroll in one window by accessibility (the covered-window
/// rung, docs/livedesk.md#windows-as-targets), point (fractions of the window) and amount like a wheel's
/// (`dy` > 0 down). Tried in turn, from the element at the point up to the window: a scroll area's own
/// page action (`AXScrollDownByPage`, listed only by native scroll areas), its scroll bar's `AXValue`, then
/// (web pages, which list neither) `AXScrollToVisible` on the first element beyond the visible part of the
/// nearest container that has one. A region with nothing further that way cannot be scrolled like this.
func axScrollIn(_ m: [String: Any]) throws -> [String: Any] {
  if opts.viewOnly { throw AxFail("UNSUPPORTED", "view only: actions are off (--view-only)") }
  guard let pid = (m["pid"] as? NSNumber)?.int32Value, pid > 0, pid != getpid() else { throw AxFail("NOT_FOUND", "which app? (pid)") }
  let dy = (m["dy"] as? NSNumber)?.doubleValue ?? 0
  let dx = (m["dx"] as? NSNumber)?.doubleValue ?? 0
  guard dy != 0 || dx != 0 else { throw AxFail("FAILED", "scroll_in needs dy or dx") }
  let vertical = abs(dy) >= abs(dx)
  let forward = vertical ? dy > 0 : dx > 0
  let (root, frame, wid) = try axWindowRoot(m, pid)
  let p = pointIn(frame, m)
  if opts.testPattern {
    guard opts.fakeAx, !fakeChain(pid, p).isEmpty else { throw AxFail("NOT_FOUND", "nothing at that point of the window") }
    return ["scrolled": ["how": "reveal", "role": "group"]]
  }
  axEnhance(pid)
  let chain = try chainIn(pid, wid, root, p)
  guard !chain.isEmpty else { throw AxFail("NOT_FOUND", "accessibility shows nothing at that point of the window") }
  let reals = chain.compactMap { $0 as? RealAx }
  // 1, 2: a native scroll area.
  for r in reals {
    let role = r.attribute(kAXRoleAttribute) as? String
    guard role == kAXScrollAreaRole else { continue }
    let act = vertical ? (forward ? "AXScrollDownByPage" : "AXScrollUpByPage") : (forward ? "AXScrollRightByPage" : "AXScrollLeftByPage")
    if rawActions(r.el).contains(act), AXUIElementPerformAction(r.el, act as CFString) == .success {
      return ["scrolled": ["how": "page", "role": "scrollarea"]]
    }
    let barAttr = vertical ? kAXVerticalScrollBarAttribute : kAXHorizontalScrollBarAttribute
    if let b = r.attribute(barAttr), CFGetTypeID(b) == AXUIElementGetTypeID() {
      let bar = RealAx(b as! AXUIElement)
      if bar.settable(kAXValueAttribute), let v = (bar.attribute(kAXValueAttribute) as? NSNumber)?.doubleValue {
        // A wheel's 100 points ≈ a tenth of the bar; at least a step either way.
        let step = max(0.05, min(1, abs(vertical ? dy : dx) / 1000))
        let next = max(0, min(1, v + (forward ? step : -step)))
        if next != v, AXUIElementSetAttributeValue(bar.el, kAXValueAttribute as CFString, NSNumber(value: next)) == .success {
          return ["scrolled": ["how": "bar", "role": "scrollarea", "from": v, "to": next]]
        }
      }
    }
  }
  // 3: bring into view what lies beyond the visible part of the nearest container that has something there.
  let deadline = ProcessInfo.processInfo.systemUptime + axDeadline
  for (level, s) in chain.enumerated() {
    guard let box = (try? s.read())?.frame, box.width > 1, box.height > 1 else { continue }
    var best: (src: AxSource, edge: CGFloat)?
    var queue: [AxSource] = [s]
    var seen = 0
    while !queue.isEmpty, seen < 1500, ProcessInfo.processInfo.systemUptime < deadline {
      let cur = queue.removeFirst()
      seen += 1
      guard let a = try? cur.read() else { continue }
      if cur !== s, let f = a.frame, f.width > 0, f.height > 0 {
        let beyond: CGFloat? = vertical
          ? (forward ? (f.minY >= box.maxY - 1 && f.maxX > box.minX && f.minX < box.maxX ? f.minY : nil) : (f.maxY <= box.minY + 1 && f.maxX > box.minX && f.minX < box.maxX ? -f.maxY : nil))
          : (forward ? (f.minX >= box.maxX - 1 && f.maxY > box.minY && f.minY < box.maxY ? f.minX : nil) : (f.maxX <= box.minX + 1 && f.maxY > box.minY && f.minY < box.maxY ? -f.maxX : nil))
        if let e = beyond, best == nil || e < best!.edge { best = (cur, e) }
      }
      queue.append(contentsOf: a.children)
    }
    guard let target = best?.src, let el = (target as? RealAx)?.el else {
      // Past the window's page there is nothing more to try.
      if (s as? RealAx)?.attribute(kAXRoleAttribute) as? String == "AXWebArea" || level > 12 { break }
      continue
    }
    let before = (try? target.read())?.frame
    guard AXUIElementPerformAction(el, "AXScrollToVisible" as CFString) == .success else { continue }
    Thread.sleep(forTimeInterval: 0.15)
    let after = (try? target.read())?.frame
    let moved = before != nil && after != nil && before != after
    let t = try? target.read()
    return ["scrolled": ["how": "reveal", "role": t.map { AxBuilt.wireRole($0) } ?? "element", "moved": moved] as [String: Any]]
  }
  throw AxFail("UNSUPPORTED", "that region cannot be scrolled by accessibility while its window is not in front: it lists no scroll action and nothing beyond its visible part to bring into view. Scrolling it needs the window in front (ask the person to show it).")
}

// The click delivery ladder's own rungs (docs/livedesk.md#two-pointers): `ax` `click` {pid, x, y, road}.
// The accessibility rung is `press_at`, the plain event rung is `post`; these are the two after them.

/// The private route can be compiled out here; Live Desk's own switch is SPACE_LIVEDESK_PRIVATE_INPUT.
let privateInputBuilt = true

/// SkyLight's private functions the private rung uses, looked up at run time (no link-time dependency):
/// a macOS update may remove or change any of them, and a missing one turns the rung off (UNSUPPORTED).
/// The recipe is cua-driver's (github.com/trycua/cua, libs/cua-driver/rust/crates/platform-macos/src/input/
/// skylight.rs and mouse.rs `chromium_click_route_plan`), the focus records yabai's
/// (`window_manager_focus_window_without_raise`).
final class SkyLight {
  typealias PostToPid = @convention(c) (pid_t, CGEvent) -> Void
  typealias SetIntField = @convention(c) (CGEvent, UInt32, Int64) -> Void
  typealias SetWindowLocation = @convention(c) (CGEvent, CGPoint) -> Void
  typealias PostRecord = @convention(c) (UnsafeRawPointer, UnsafePointer<UInt8>) -> Int32
  typealias MainConnection = @convention(c) () -> UInt32
  typealias WindowOwner = @convention(c) (UInt32, UInt32, UnsafeMutablePointer<UInt32>) -> Int32
  typealias ConnectionPSN = @convention(c) (UInt32, UnsafeMutableRawPointer) -> Int32
  typealias SetAuth = @convention(c) (UnsafeMutableRawPointer, UnsafeMutableRawPointer) -> Void
  typealias AuthFactory = @convention(c) (UnsafeMutableRawPointer, OpaquePointer, UnsafeMutableRawPointer, Int32, UInt32) -> UnsafeMutableRawPointer?

  let postToPid: PostToPid
  let setIntField: SetIntField
  let setWindowLocation: SetWindowLocation
  /// The focus records are optional: without them the click still goes.
  let postRecord: PostRecord?
  let mainConnection: MainConnection?
  let windowOwner: WindowOwner?
  let connectionPSN: ConnectionPSN?
  /// Keys only (cua-driver's skylight.rs): since macOS 14 the window server lets a synthetic key reach a
  /// Chromium app only with an `SLSEventAuthenticationMessage` attached (`SLEventSetAuthenticationMessage`,
  /// made by `+messageWithEventRecord:pid:version:`, which macOS 15 added). Optional: keys go without it.
  let setAuth: SetAuth?
  let authFactory: AuthFactory?

  /// The functions, or the names of the ones missing.
  static let loaded: Result<SkyLight, AxFail> = {
    _ = dlopen("/System/Library/PrivateFrameworks/SkyLight.framework/SkyLight", RTLD_LAZY | RTLD_GLOBAL)
    let any = UnsafeMutableRawPointer(bitPattern: -2)  // RTLD_DEFAULT
    var missing: [String] = []
    func sym<T>(_ name: String, _: T.Type, required: Bool = true) -> T? {
      guard let p = dlsym(any, name) else {
        if required { missing.append(name) }
        return nil
      }
      return unsafeBitCast(p, to: T.self)
    }
    let post = sym("SLEventPostToPid", PostToPid.self)
    let field = sym("SLEventSetIntegerValueField", SetIntField.self)
    let loc = sym("CGEventSetWindowLocation", SetWindowLocation.self)
    guard let post, let field, let loc else {
      return .failure(AxFail("UNSUPPORTED", "the private input route is not on this macOS (missing \(missing.joined(separator: ", ")))"))
    }
    return .success(
      SkyLight(
        postToPid: post, setIntField: field, setWindowLocation: loc, postRecord: sym("SLPSPostEventRecordTo", PostRecord.self, required: false),
        mainConnection: sym("SLSMainConnectionID", MainConnection.self, required: false),
        windowOwner: sym("SLSGetWindowOwner", WindowOwner.self, required: false),
        connectionPSN: sym("SLSGetConnectionPSN", ConnectionPSN.self, required: false),
        setAuth: sym("SLEventSetAuthenticationMessage", SetAuth.self, required: false),
        authFactory: sym("objc_msgSend", AuthFactory.self, required: false)))
  }()

  init(
    postToPid: @escaping PostToPid, setIntField: @escaping SetIntField, setWindowLocation: @escaping SetWindowLocation,
    postRecord: PostRecord?, mainConnection: MainConnection?, windowOwner: WindowOwner?, connectionPSN: ConnectionPSN?,
    setAuth: SetAuth?, authFactory: AuthFactory?
  ) {
    self.setAuth = setAuth
    self.authFactory = authFactory
    self.postToPid = postToPid
    self.setIntField = setIntField
    self.setWindowLocation = setWindowLocation
    self.postRecord = postRecord
    self.mainConnection = mainConnection
    self.windowOwner = windowOwner
    self.connectionPSN = connectionPSN
  }

  /// The process serial number of the process that owns window `wid` (8 bytes), nil when it cannot be told.
  func psn(of wid: UInt32) -> [UInt8]? {
    guard let mainConnection, let windowOwner, let connectionPSN else { return nil }
    var owner: UInt32 = 0
    guard windowOwner(mainConnection(), wid, &owner) == 0, owner != 0 else { return nil }
    var psn = [UInt8](repeating: 0, count: 8)
    guard psn.withUnsafeMutableBytes({ connectionPSN(owner, $0.baseAddress!) }) == 0 else { return nil }
    return psn
  }

  /// AppKit's application-activated (true) or -deactivated record for window `wid`, posted to its process
  /// only: the app's AppKit counts itself active (or not) while the window server's front app, the window
  /// order and the person's key focus stay as they are. 248 bytes: [0x04] = 0xf8, [0x08] = 0x0d
  /// (NSEventTypeAppKitDefined), the window id little-endian at 0x3c, the subtype at 0x8a (1 activated, 2 deactivated).
  func focusRecord(_ psn: [UInt8], _ wid: UInt32, activated: Bool) -> Bool {
    guard let postRecord else { return false }
    var r = [UInt8](repeating: 0, count: 0xF8)
    r[0x04] = 0xF8
    r[0x08] = 0x0D
    withUnsafeBytes(of: wid.littleEndian) { for (i, b) in $0.enumerated() { r[0x3C + i] = b } }
    r[0x8A] = activated ? 0x01 : 0x02
    return psn.withUnsafeBytes { p in r.withUnsafeBufferPointer { postRecord(p.baseAddress!, $0.baseAddress!) } } == 0
  }

  /// Attaches the authentication message to a key event for `pid`; false when it cannot be made here.
  /// The event's record pointer is read from the CGEvent object as cua-driver does (offset 24, else 32 or 16).
  func authenticate(_ e: CGEvent, _ pid: pid_t) -> Bool {
    let sel = NSSelectorFromString("messageWithEventRecord:pid:version:")
    guard let setAuth, let authFactory, let cls = NSClassFromString("SLSEventAuthenticationMessage"), (cls as AnyObject).responds(to: sel) else { return false }
    let ep = Unmanaged.passUnretained(e).toOpaque()
    guard let record = [24, 32, 16].lazy.compactMap({ ep.load(fromByteOffset: $0, as: UnsafeMutableRawPointer?.self) }).first else { return false }
    let me = Unmanaged.passUnretained(cls as AnyObject).toOpaque()
    guard let msg = authFactory(me, unsafeBitCast(sel, to: OpaquePointer.self), record, pid, 0) else { return false }
    setAuth(ep, msg)
    return true
  }
}

/// What one `ax` `click` carries (docs/livedesk.md#the-click-ladder): a click (left or right, one or two),
/// a move (hover), a scroll, a drag, a path (one stroke through many points, `stepUs` between its moves),
/// or keys (chords; text comes as one chord a character).
enum RoadInput {
  case click(CGPoint, button: CGMouseButton, count: Int)
  case move(CGPoint)
  case scroll(CGPoint, dx: Int32, dy: Int32)
  case drag(CGPoint, CGPoint)
  case path([CGPoint], stepUs: UInt32)
  case keys([(code: String, key: String, mods: [String])])

  /// The point the window must be at; none for keys.
  var at: CGPoint? {
    switch self {
    case .click(let p, _, _), .move(let p), .scroll(let p, _, _), .drag(let p, _): return p
    case .path(let ps, _): return ps.first
    case .keys: return nil
    }
  }

  var kind: String {
    switch self {
    case .click: return "click"
    case .move: return "move"
    case .scroll: return "scroll"
    case .drag: return "drag"
    case .path: return "path"
    case .keys: return "keys"
    }
  }

  /// The message's `input` (absent: a left click at x, y, as before), its points on the captured display.
  static func of(_ m: [String: Any], _ region: CGRect) throws -> RoadInput {
    func pt(_ xk: String, _ yk: String, _ from: [String: Any]) -> CGPoint {
      let fx = min(max((from[xk] as? NSNumber)?.doubleValue ?? 0, 0), 1)
      let fy = min(max((from[yk] as? NSNumber)?.doubleValue ?? 0, 0), 1)
      return CGPoint(x: region.minX + min(fx * region.width, region.width - 1), y: region.minY + min(fy * region.height, region.height - 1))
    }
    let p = pt("x", "y", m)
    guard let i = m["input"] as? [String: Any] else { return .click(p, button: .left, count: 1) }
    let n = { (k: String) in (i[k] as? NSNumber)?.doubleValue ?? 0 }
    switch i["kind"] as? String {
    case "click":
      return .click(p, button: i["button"] as? String == "right" ? .right : .left, count: min(max(Int(n("count")), 1), 2))
    case "move": return .move(p)
    case "scroll":
      return .scroll(p, dx: Int32(max(-5000, min(5000, n("dx"))).rounded()), dy: Int32(max(-5000, min(5000, n("dy"))).rounded()))
    case "drag": return .drag(p, pt("x2", "y2", i))
    case "path":
      // The moves as the Server spaced them (tools/computer.ts `pathTrack`): [[x, y]] fractions, the first one the press.
      let ps = (i["points"] as? [[NSNumber]] ?? []).prefix(1000).compactMap { q -> CGPoint? in
        guard q.count == 2 else { return nil }
        return pt("x", "y", ["x": q[0], "y": q[1]])
      }
      guard ps.count >= 2 else { throw AxFail("UNSUPPORTED", "a path needs two points or more") }
      return .path(ps, stepUs: UInt32(min(max(n("stepMs"), 0), 50) * 1000))
    case "keys":
      let raw = (i["keys"] as? [[String: Any]] ?? []).prefix(2000)
      return .keys(raw.map { (String(($0["code"] as? String ?? "").prefix(32)), String(($0["key"] as? String ?? "").prefix(8)), ($0["mods"] as? [String] ?? []).prefix(4).map { String($0) }) })
    default: throw AxFail("UNSUPPORTED", "unknown input \(i["kind"] as? String ?? "")")
    }
  }
}

/// The private rung (docs/livedesk.md#the-click-ladder): input posted to `pid` through SkyLight's
/// `SLEventPostToPid`, which takes the system's activity path that the public `CGEvent.postToPid` skips
/// (Chromium's renderer drops what comes by the public one), framed by the focus-without-raise records.
/// No pointer moves, no window comes forward. The recipes are cua-driver's (mouse.rs
/// `chromium_click_route_plan`, `right_click_at_xy_inner`, `scroll_wheel_at_xy`; keyboard.rs): a move to the
/// point first (it primes the window's hit test); a left click's decoy press and release at (-1, -1)
/// outside every window (Chromium drops it, but its user-activation gate counts it) 100 ms before the
/// pair at the point (a double click: two pairs, click states 1 and 2, 80 ms apart); a right click
/// without the decoy, button number 1; every mouse event carries the window in fields 51, 91 and 92, the
/// pid in 40, one gesture id in 58 and the window-local point; keys carry the authentication message.
final class PrivateRoad {
  let sl: SkyLight
  let pid: pid_t
  let win: ListedWindow?
  let source: CGEventSource?
  let group = Int64(DispatchTime.now().uptimeNanoseconds & 0x7fff_ffff)
  var number: Int64 = 1

  init(_ sl: SkyLight, _ pid: pid_t, _ win: ListedWindow?) {
    self.sl = sl
    self.pid = pid
    self.win = win
    source = CGEventSource(stateID: .hidSystemState)
    source?.userData = injectedMark
  }

  func stamp(_ e: CGEvent, _ at: CGPoint?) {
    sl.setIntField(e, 40, Int64(pid))  // the target pid Chromium checks
    if let win {
      sl.setIntField(e, 51, Int64(win.id))  // the window number
      sl.setIntField(e, 91, Int64(win.id))  // kCGMouseEventWindowUnderMousePointer
      sl.setIntField(e, 92, Int64(win.id))  // …ThatCanHandleThisEvent
      sl.setWindowLocation(e, at.map { CGPoint(x: $0.x - win.bounds.minX, y: $0.y - win.bounds.minY) } ?? CGPoint(x: -1, y: -1))
    }
  }

  /// One mouse event; `at` nil is the decoy point (-1, -1).
  func mouse(_ type: CGEventType, _ at: CGPoint?, _ button: CGMouseButton = .left, clickState: Int64 = 0, subtype: Int64 = 3, pauseUs: UInt32 = 0) throws {
    guard let e = CGEvent(mouseEventSource: source, mouseType: type, mouseCursorPosition: at ?? CGPoint(x: -1, y: -1), mouseButton: button) else {
      throw AxFail("FAILED", "a mouse event could not be made")
    }
    sl.setIntField(e, 0, number)
    number += 1
    sl.setIntField(e, 1, clickState)
    sl.setIntField(e, 3, Int64(button.rawValue))  // 0 left, 1 right: Chromium reads the button from here
    sl.setIntField(e, 7, subtype)  // 3: the subtype a real click carries; 0 for moves of a drag
    sl.setIntField(e, 58, group)  // one gesture
    stamp(e, at)
    stampNow(e)
    sl.postToPid(pid, e)
    if pauseUs > 0 { usleep(pauseUs) }
  }

  func run(_ input: RoadInput) throws {
    switch input {
    case .click(let p, let button, let count):
      try mouse(.mouseMoved, p, pauseUs: 15_000)
      if button == .right {
        try mouse(.rightMouseDown, p, .right, clickState: 1, pauseUs: 1_000)
        try mouse(.rightMouseUp, p, .right, clickState: 1)
        return
      }
      try mouse(.leftMouseDown, nil, clickState: 1, pauseUs: 1_000)
      try mouse(.leftMouseUp, nil, clickState: 1, pauseUs: 100_000)
      for i in 1...count {
        try mouse(.leftMouseDown, p, clickState: Int64(i), pauseUs: 1_000)
        try mouse(.leftMouseUp, p, clickState: Int64(i), pauseUs: i < count ? 80_000 : 0)
      }
    case .move(let p):
      try mouse(.mouseMoved, p)
    case .scroll(let p, let dx, let dy):
      try mouse(.mouseMoved, p, subtype: 0, pauseUs: 15_000)
      // In steps of at most 120 pixels, as a wheel's notches come; the browser's dy > 0 scrolls down, a wheel's value > 0 up.
      let steps = max(1, Int((Double(max(abs(dx), abs(dy))) / 120).rounded(.up)))
      for i in 0..<steps {
        let sy = Int32((Double(dy) * Double(i + 1) / Double(steps)).rounded()) - Int32((Double(dy) * Double(i) / Double(steps)).rounded())
        let sx = Int32((Double(dx) * Double(i + 1) / Double(steps)).rounded()) - Int32((Double(dx) * Double(i) / Double(steps)).rounded())
        guard let e = CGEvent(scrollWheelEvent2Source: source, units: .pixel, wheelCount: 2, wheel1: -sy, wheel2: -sx, wheel3: 0) else {
          throw AxFail("FAILED", "a wheel event could not be made")
        }
        e.location = p
        stamp(e, p)
        stampNow(e)
        sl.postToPid(pid, e)
        usleep(16_000)
      }
    case .drag(let a, let b):
      try mouse(.mouseMoved, a, pauseUs: 15_000)
      try mouse(.leftMouseDown, nil, clickState: 1, pauseUs: 1_000)
      try mouse(.leftMouseUp, nil, clickState: 1, pauseUs: 100_000)
      try mouse(.leftMouseDown, a, clickState: 1, pauseUs: 50_000)
      for i in 1...8 {
        let k = CGFloat(i) / 8
        try mouse(.leftMouseDragged, CGPoint(x: a.x + (b.x - a.x) * k, y: a.y + (b.y - a.y) * k), clickState: 1, pauseUs: 16_000)
      }
      try mouse(.leftMouseUp, b, clickState: 1)
    case .path(let ps, let stepUs):
      // As a drag (the decoy first, without which Chrome took no mousedown), through every point.
      let a = ps[0]
      try mouse(.mouseMoved, a, pauseUs: 15_000)
      try mouse(.leftMouseDown, nil, clickState: 1, pauseUs: 1_000)
      try mouse(.leftMouseUp, nil, clickState: 1, pauseUs: 100_000)
      try mouse(.leftMouseDown, a, clickState: 1, pauseUs: 40_000)
      // Paced by the clock, not by sleeps alone: making and posting an event costs about 2 ms of its own.
      let t0 = DispatchTime.now().uptimeNanoseconds
      for (k, p) in ps.dropFirst().enumerated() {
        try mouse(.leftMouseDragged, p, clickState: 1)
        sleepUntil(t0 + UInt64(k + 1) * UInt64(stepUs) * 1000)
      }
      usleep(30_000)
      try mouse(.leftMouseUp, ps[ps.count - 1], clickState: 1)
    case .keys(let chords):
      for c in chords {
        var flags = CGEventFlags(rawValue: 0x100)
        for m in c.mods { if let (f, d) = modifierKeys[m] { flags.insert(f); flags.insert(CGEventFlags(rawValue: d)) } }
        if fnKeys.contains(c.code) { flags.insert(.maskSecondaryFn) }
        if arrowKeys.contains(c.code) { flags.formUnion([.maskSecondaryFn, .maskNumericPad]) }
        let kc = keycodes[c.code]
        if kc == nil && c.key.count != 1 { continue }
        for down in [true, false] {
          guard let e = CGEvent(keyboardEventSource: source, virtualKey: kc ?? 0, keyDown: down) else { throw AxFail("FAILED", "a key event could not be made") }
          if kc == nil {
            // A character with no key here (another script's): its text on key code 0, as typed text goes.
            let units = Array(c.key.utf16)
            units.withUnsafeBufferPointer { e.keyboardSetUnicodeString(stringLength: units.count, unicodeString: $0.baseAddress) }
          }
          e.flags = flags
          stampNow(e)
          _ = sl.authenticate(e, pid)
          sl.postToPid(pid, e)
          usleep(8_000)
        }
      }
    }
  }
}

/// Every event the helper makes carries the time it is sent. `CGEvent(...)` leaves its timestamp at 0, which
/// the window server does not fill in on the private route (`SLEventPostToPid`) nor on `postToPid`: Chrome
/// then dates the click to the Mac's start, before the page's time origin (the page sees `timeStamp` 0), and
/// a click that makes a soft navigation (X's Post: a URL change by the History API, then new content painted)
/// trips the renderer's check in Blink's SoftNavigationHeuristics that the interaction came after the
/// document's start: the tab crashed (Chrome 158 and 159, 2026-12-16, docs/livedesk.md#the-crash-on-x).
/// CGEventTimestamp is nanoseconds of the uptime clock (NSEvent's `timestamp` reads it back as seconds).
func stampNow(_ e: CGEvent) {
  e.timestamp = clock_gettime_nsec_np(CLOCK_UPTIME_RAW)
}

/// Sleeps until `deadline` (nanoseconds of `DispatchTime.now().uptimeNanoseconds`); at once when it passed.
func sleepUntil(_ deadline: UInt64) {
  let now = DispatchTime.now().uptimeNanoseconds
  if deadline > now { usleep(UInt32(min((deadline - now) / 1000, 1_000_000))) }
}

/// When the private rung last posted (uptime): its events may count in the HID state's idle times.
var privateAt = 0.0

func privateInput(_ pid: pid_t, _ input: RoadInput, _ win: ListedWindow?, focus: Bool = true) throws -> [String: Any] {
  let sl: SkyLight
  switch SkyLight.loaded {
  case .success(let s): sl = s
  case .failure(let f): throw f
  }
  var out: [String: Any] = ["rung": "private"]
  if let win { out["window"] = Int(win.id) }
  if case .keys = input { out["auth"] = sl.setAuth != nil && NSClassFromString("SLSEventAuthenticationMessage") != nil }
  if opts.testPattern {
    // Nothing is posted here: the tests see what would have gone.
    out["focus"] = focus && sl.postRecord != nil && win != nil
    return out
  }
  let start = ProcessInfo.processInfo.systemUptime
  // No focus records to the app in front: its window is active already, and the deactivated record after the
  // input blurs its page, so the text typed next arrives at a blurred page (measured 2026-12-16 on the rig: a
  // click on Draft.js's placeholder, then focus, blur, and the first character of the text put last, as on X).
  let inFront = NSWorkspace.shared.frontmostApplication?.processIdentifier == pid
  let psn = focus && !inFront ? win.flatMap { sl.psn(of: $0.id) } : nil
  let focused = win.flatMap { w in psn.map { sl.focusRecord($0, w.id, activated: true) } } ?? false
  defer { if focused, let psn, let win { _ = sl.focusRecord(psn, win.id, activated: false) } }
  if inFront { out["inFront"] = true }
  try PrivateRoad(sl, pid, win).run(input)
  privateAt = ProcessInfo.processInfo.systemUptime
  out["focus"] = focused
  out["ms"] = Int(((ProcessInfo.processInfo.systemUptime - start) * 1000).rounded())
  return out
}

/// How long the person's pointer and keys must have rested before the pointer is borrowed.
let borrowIdle = 0.6
/// When the last borrowed input ended (uptime), so its own events do not count as the person's.
var borrowedAt = 0.0

/// Why the person counts as busy now, nil when they are not: their pointer or keys moved within `borrowIdle`
/// (the HID state, and the input watch's last sighting when it is on; the helper's own last borrowed input
/// does not count), or a mouse button or a modifier key is down. The borrow rung and the brief front ask it.
func personBusy() -> String? {
  let now = ProcessInfo.processInfo.systemUptime
  let types: [CGEventType] = [.mouseMoved, .leftMouseDown, .rightMouseDown, .otherMouseDown, .leftMouseDragged, .scrollWheel, .keyDown, .flagsChanged]
  let idle = types.map { CGEventSource.secondsSinceLastEventType(.hidSystemState, eventType: $0) }.min() ?? 0
  // Our own last borrowed input is the latest event when nothing came after it.
  let ours = borrowedAt > 0 && idle + 0.05 >= now - borrowedAt
  let person = userInputWatch.lastPerson > 0 ? now - userInputWatch.lastPerson : Double.infinity
  if (!ours && idle < borrowIdle) || person < borrowIdle { return "the person is using the pointer or the keyboard right now" }
  let down = [CGMouseButton.left, .right, .center].contains { CGEventSource.buttonState(.hidSystemState, button: $0) }
  let mods: CGEventFlags = [.maskCommand, .maskShift, .maskControl, .maskAlternate]
  if down || !CGEventSource.flagsState(.hidSystemState).intersection(mods).isEmpty { return "a mouse button or a modifier key is held down" }
  return nil
}

/// The app whose window is on top at `p` as the borrow rung sees it, and the app in front.
func borrowTop(_ p: CGPoint, _ region: CGRect) -> (top: (pid: pid_t, app: String)?, front: pid_t?) {
  if opts.testPattern {
    let at = axAt(["x": (p.x - region.minX) / region.width, "y": (p.y - region.minY) / region.height]) as? [String: Any]
    let top = (at?["pid"] as? Int).map { (pid: pid_t($0), app: at?["app"] as? String ?? "") }
    return (top, top?.pid)
  }
  let top = topWindowAt(p).map { (pid: $0.pid, app: fresh($0.pid)?.localizedName ?? $0.owner ?? "pid \($0.pid)") }
  return (top, windowListFront()?.pid)
}

/// The borrow rung: the real pointer, for one click, scroll or drag, while the person is not using it.
/// Only when their pointer and keys have rested `borrowIdle` and no button or modifier is down, and only
/// onto the app in front whose window is on top at the point (and at a drag's end): input there brings
/// nothing forward; else `desk activate` first, never a silent raise. The pointer is put back where it
/// was unless the person moved it meanwhile. The events carry `injectedMark`, so the watch of the
/// person's input skips them. Keys are never borrowed (the keyboard focus is the person's), nor a hover
/// (the pointer would have to stay).
func borrowInput(_ pid: pid_t, _ input: RoadInput, _ region: CGRect) throws -> [String: Any] {
  switch input {
  case .keys: throw AxFail("UNSUPPORTED", "keys cannot be borrowed: the keyboard focus is the person's")
  case .move: throw AxFail("UNSUPPORTED", "a hover cannot be borrowed: the pointer would have to stay there")
  default: break
  }
  var points = [input.at!]
  if case .drag(_, let b) = input { points.append(b) }
  // A path: its last point and up to 15 more along it (each costs a window list).
  if case .path(let ps, _) = input {
    let every = max(1, ps.count / 15)
    points = stride(from: 0, to: ps.count, by: every).map { ps[$0] } + [ps[ps.count - 1]]
  }
  for p in points {
    let (top, front) = borrowTop(p, region)
    guard let top, top.pid == pid else {
      let there = top.map { "\($0.app)'s window is on top there" } ?? "no window is there"
      throw AxFail("COVERED", "the pointer was not borrowed: \(there); bring the app forward first (desk activate), input would not reach it")
    }
    guard front == pid else {
      throw AxFail("COVERED", "the pointer was not borrowed: the app is not in front, and a click would bring it forward; desk activate it first")
    }
  }
  var out: [String: Any] = ["rung": "borrow"]
  if opts.testPattern {
    out["restored"] = true
    out["ms"] = 0
    return out
  }
  if let busy = personBusy() { throw AxFail("BUSY", "\(busy), so the pointer was not borrowed") }
  let start = ProcessInfo.processInfo.systemUptime
  let saved = CGEvent(source: nil)?.location
  let source = CGEventSource(stateID: .privateState)
  source?.userData = injectedMark
  func post(_ type: CGEventType, _ p: CGPoint, _ button: CGMouseButton = .left, state: Int64 = 1, pauseUs: UInt32 = 0) throws {
    guard let e = CGEvent(mouseEventSource: source, mouseType: type, mouseCursorPosition: p, mouseButton: button) else {
      throw AxFail("FAILED", "a mouse event could not be made")
    }
    e.setIntegerValueField(.mouseEventClickState, value: state)
    stampNow(e)
    e.post(tap: .cghidEventTap)
    if pauseUs > 0 { usleep(pauseUs) }
  }
  var last = input.at!
  switch input {
  case .click(let p, let button, let count):
    let (dn, up): (CGEventType, CGEventType) = button == .right ? (.rightMouseDown, .rightMouseUp) : (.leftMouseDown, .leftMouseUp)
    for i in 1...count {
      try post(dn, p, button, state: Int64(i), pauseUs: 12_000)
      try post(up, p, button, state: Int64(i), pauseUs: i < count ? 60_000 : 0)
    }
  case .scroll(let p, let dx, let dy):
    // The wheel scrolls where the pointer is: there for the wheel, then back.
    CGWarpMouseCursorPosition(p)
    let steps = max(1, Int((Double(max(abs(dx), abs(dy))) / 120).rounded(.up)))
    for i in 0..<steps {
      let sy = Int32((Double(dy) * Double(i + 1) / Double(steps)).rounded()) - Int32((Double(dy) * Double(i) / Double(steps)).rounded())
      let sx = Int32((Double(dx) * Double(i + 1) / Double(steps)).rounded()) - Int32((Double(dx) * Double(i) / Double(steps)).rounded())
      guard let e = CGEvent(scrollWheelEvent2Source: source, units: .pixel, wheelCount: 2, wheel1: -sy, wheel2: -sx, wheel3: 0) else {
        throw AxFail("FAILED", "a wheel event could not be made")
      }
      e.location = p
      stampNow(e)
      e.post(tap: .cghidEventTap)
      usleep(8_000)
    }
  case .drag(let a, let b):
    try post(.leftMouseDown, a, pauseUs: 40_000)
    for i in 1...8 {
      let k = CGFloat(i) / 8
      try post(.leftMouseDragged, CGPoint(x: a.x + (b.x - a.x) * k, y: a.y + (b.y - a.y) * k), pauseUs: 12_000)
    }
    try post(.leftMouseUp, b)
    last = b
  case .path(let ps, let stepUs):
    try post(.leftMouseDown, ps[0], pauseUs: 40_000)
    let t0 = DispatchTime.now().uptimeNanoseconds
    for (k, p) in ps.dropFirst().enumerated() {
      try post(.leftMouseDragged, p)
      sleepUntil(t0 + UInt64(k + 1) * UInt64(stepUs) * 1000)
    }
    usleep(30_000)
    try post(.leftMouseUp, ps[ps.count - 1])
    last = ps[ps.count - 1]
  default: break
  }
  usleep(8_000)
  var restored = false
  if let saved, let at = CGEvent(source: nil)?.location, abs(at.x - last.x) < 1, abs(at.y - last.y) < 1 {
    CGWarpMouseCursorPosition(saved)
    CGAssociateMouseAndMouseCursorPosition(1)
    restored = true
  }
  borrowedAt = ProcessInfo.processInfo.systemUptime
  out["restored"] = restored
  out["ms"] = Int(((borrowedAt - start) * 1000).rounded())
  return out
}

/// `ax` `click` {pid, x, y, road: "private" | "borrow", input?}: one input at a point (fractions of the
/// captured display) onto app `pid`'s window there, by that road: a left click without `input`, else
/// `input` {kind: click (button, count) | move | scroll (dx, dy) | drag (x2, y2) | path (points: [[x, y]],
/// stepMs) | keys (keys: [{code,
/// key, mods}])}. Answers `{clicked: {rung, window?, focus?, restored?, ms?}}`; whether it took the helper
/// cannot know (the session's screen check says). UNSUPPORTED: the road is off, not on this system, or
/// cannot carry that input; COVERED: the window is not on top there (borrow) or not there at all; BUSY:
/// the person is using the pointer (borrow).
func axClick(_ m: [String: Any]) throws -> [String: Any] {
  if opts.viewOnly { throw AxFail("UNSUPPORTED", "view only: no input (--view-only)") }
  guard input != nil || (opts.testPattern && opts.testInput) else { throw AxFail("UNSUPPORTED", "input is not allowed to this helper") }
  guard let pid = (m["pid"] as? NSNumber)?.int32Value, pid > 0, pid != getpid() else { throw AxFail("NOT_FOUND", "which app? (pid)") }
  let region = axRegion()
  let what = try RoadInput.of(m, region)
  switch m["road"] as? String {
  case "private":
    guard privateInputBuilt else { throw AxFail("UNSUPPORTED", "the private input route is compiled out of this helper") }
    var win: ListedWindow?
    if let wid = (m["window"] as? NSNumber)?.uint32Value, wid > 0 {
      // One window named (the task's): the input carries it, whatever lies over it or which of the app's windows is key.
      if opts.testPattern {
        guard let w = fakeWindowEntries(pid).first(where: { $0.entry.id == wid }) else { throw AxFail("NOT_FOUND", "no window \(wid) of that app") }
        win = ListedWindow(id: wid, pid: pid, owner: nil, title: w.entry.title, bounds: w.entry.bounds, layer: 0, sharing: 1)
      } else {
        guard let e = appWindowEntry(pid, wid) else { throw AxFail("NOT_FOUND", "no window \(wid) of that app (it was closed?)") }
        win = ListedWindow(id: wid, pid: pid, owner: nil, title: e.title, bounds: e.bounds, layer: 0, sharing: 1)
      }
    } else if opts.testPattern {
      let fx = (m["x"] as? NSNumber)?.doubleValue ?? 0
      let fy = (m["y"] as? NSNumber)?.doubleValue ?? 0
      let at = axAt(["x": fx, "y": fy]) as? [String: Any]
      win = (at?["pid"] as? Int) == Int(pid) ? ListedWindow(id: UInt32(at?["window"] as? Int ?? 0), pid: pid, owner: nil, title: nil, bounds: region, layer: 0, sharing: 1) : nil
    } else if let p = what.at {
      win = listedWindows().first { $0.pid == pid && $0.layer == 0 && $0.bounds.contains(p) }
    } else {
      // Keys go to the app's front window on screen.
      win = appWindows(pid).first
    }
    if win == nil, what.at != nil {
      let why = opts.testPattern ? nil : offScreenWhy(pid)
      throw AxFail("COVERED", why.map { "the app has no window here: \($0)" } ?? "the app has no window at that point")
    }
    // A wheel to one window named (one not in front): no focus records, whose "deactivated" half would leave
    // the app counting itself inactive while the person works in another of its windows.
    var named = false
    if let wid = (m["window"] as? NSNumber)?.uint32Value, wid > 0 { named = true }
    var wheel = false
    if case .scroll = what { wheel = true }
    return ["clicked": try privateInput(pid, what, win, focus: !(named && wheel))]
  case "borrow":
    return ["clicked": try borrowInput(pid, what, region)]
  default:
    throw AxFail("UNSUPPORTED", "unknown road \(m["road"] as? String ?? "")")
  }
}

// The brief front (docs/livedesk.md#brief-front): a window that is not in front is brought forward for the
// few lines the covered road cannot do (keys, a page's scroll, a drag), and what was in front is put back.
// The person chose this on 2026-12-16 ("直接短暂切前台"): without asking each time, but never while they type.

/// One window held in front: what was in front before it, and when it came (uptimes).
final class FrontHold {
  let token: String
  let pid: pid_t
  let wid: UInt32
  let prevPid: pid_t?
  let prevWid: UInt32?
  let prevName: String
  let asked: Double
  var shown = 0.0
  /// The window was on another desktop (Space): raising it switched desktops.
  let otherDesktop: Bool
  var answer: [String: Any]?
  init(token: String, pid: pid_t, wid: UInt32, prevPid: pid_t?, prevWid: UInt32?, prevName: String, asked: Double, otherDesktop: Bool) {
    self.token = token
    self.pid = pid
    self.wid = wid
    self.prevPid = prevPid
    self.prevWid = prevWid
    self.prevName = prevName
    self.asked = asked
    self.otherDesktop = otherDesktop
  }
}

/// The holds not put back yet, and the last answers of those put back (only `axQueue` touches them).
var frontHolds: [String: FrontHold] = [:]
var frontSeq = 0
/// A hold no `front_end` came for is put back after this long (the Server went away mid-step).
let frontHoldMax = 6.0

func uptimeMs(since t: Double) -> Int { Int(((ProcessInfo.processInfo.systemUptime - t) * 1000).rounded()) }

/// The window is the one the person sees in front: its app is the window list's front app and, at each point
/// (global points), the window on top is that window; with no point, it is its app's topmost window.
func windowInFront(_ pid: pid_t, _ wid: UInt32, _ points: [CGPoint]) -> Bool {
  guard windowListFront()?.pid == pid else { return false }
  if points.isEmpty { return appWindows(pid).first?.id == wid }
  return points.allSatisfy { topWindowAt($0)?.id == wid }
}

/// `ok` for `seconds` at most, and still so 40 ms later (a desktop switch passes through states that flip).
func waitSteady(_ seconds: Double, _ ok: () -> Bool) -> Bool {
  waitForFast(seconds) {
    guard ok() else { return false }
    usleep(40_000)
    return ok()
  }
}

/// `waitFor`, polling every 15 ms: the brief front counts its milliseconds.
func waitForFast(_ seconds: Double, _ ok: () -> Bool) -> Bool {
  let until = ProcessInfo.processInfo.systemUptime + seconds
  while true {
    if ok() { return true }
    if ProcessInfo.processInfo.systemUptime >= until { return false }
    usleep(15_000)
  }
}

/// Raises one window and brings its app forward, fastest way first, until `shown` holds: the window made
/// its app's main one and raised (AXMain, AXRaise); on this desktop the window server's front-process call
/// with that window (the app switcher's, no desktop switch); else, or when that showed nothing,
/// LaunchServices opening the app in front (switches to the window's desktop), then
/// `NSRunningApplication.activate`. The way that showed it, or nil.
func raiseForFront(_ pid: pid_t, _ wid: UInt32, otherDesktop: Bool, _ shown: () -> Bool) -> String? {
  let ax = axTrusted() ? axWindowFor(pid, wid) : nil
  func raiseAx() {
    guard let ax else { return }
    _ = axSetBool(ax, kAXMainAttribute, true)
    _ = AXUIElementPerformAction(ax, kAXRaiseAction as CFString)
  }
  raiseAx()
  if !otherDesktop, frontProcess(wid) != nil, waitSteady(0.7, shown) { return "the window server's front-process call" }
  if let app = fresh(pid), let url = app.bundleURL {
    _ = try? launchApp(url, name: app.localizedName ?? "pid \(pid)", activates: true)
    // The app came forward with its main window: the one asked for, raised again in case another one came.
    if waitSteady(otherDesktop ? 3 : 1.5, { windowListFront()?.pid == pid }) {
      if shown() { return "LaunchServices" }
      raiseAx()
      if waitSteady(0.6, shown) { return "LaunchServices, then AXRaise" }
    }
  }
  _ = fresh(pid)?.activate(options: [])
  raiseAx()
  if waitSteady(1.2, shown) { return "NSRunningApplication.activate" }
  return nil
}

/// Puts back what was in front before the hold, unless the person changed things meanwhile: then it is left
/// as they put it. The answer: `restored`, how long the window was in front (`frontMs`: from when it showed
/// to when the app before it showed again), `backMs`, and why not.
func frontRestore(_ h: FrontHold, auto: Bool) -> [String: Any] {
  if let a = h.answer { return a }
  let t0 = ProcessInfo.processInfo.systemUptime
  var out: [String: Any] = ["raiseMs": Int(((h.shown - h.asked) * 1000).rounded())]
  if auto { out["auto"] = true }
  func done(_ restored: Bool, _ why: String?, _ how: String? = nil) -> [String: Any] {
    out["restored"] = restored
    if let why { out["why"] = why }
    if let how { out["how"] = how }
    out["backMs"] = uptimeMs(since: t0)
    out["frontMs"] = uptimeMs(since: h.shown)
    out["heldMs"] = Int(((t0 - h.shown) * 1000).rounded())
    h.answer = out
    return out
  }
  // The person's own presses since the window came: the watch when it is on, else the HID state's (unless
  // the last event there was the helper's own).
  let now = t0
  var pressed = userInputWatch.lastPress > h.asked
  var kind = pressed ? userInputWatch.lastPressKind : ""
  if !userInputWatch.on {
    // A modifier alone is a key to a page (its keydown): measured 2026-12-16, a page counted one during a hold.
    let types: [CGEventType] = [.leftMouseDown, .rightMouseDown, .otherMouseDown, .scrollWheel, .keyDown, .flagsChanged]
    let idle = types.map { CGEventSource.secondsSinceLastEventType(.hidSystemState, eventType: $0) }.min() ?? .infinity
    let ours = max(privateAt, postedAt, borrowedAt)
    if idle < now - h.asked && !(ours > h.asked && idle + 0.05 >= now - ours) { pressed = true; kind = "the keyboard or the mouse" }
  }
  if pressed { return done(false, "the person used \(kind) while the window was in front, so it was left as they have it") }
  let front = windowListFront()?.pid
  if let front, front != h.pid, front != h.prevPid {
    return done(false, "\(fresh(front)?.localizedName ?? "another app") came in front meanwhile, so nothing was put back")
  }
  guard let prev = h.prevPid else { return done(true, "no app was in front before") }
  // Back means the app is in front and its window is on top again, over the window that was brought
  // forward: measured 2026-12-16, Telegram was the active app again ~1 s before its window was over Chrome's.
  let back = { () -> Bool in
    guard windowListFront()?.pid == prev else { return false }
    let listed = listedWindows().filter { $0.layer == 0 }
    guard let pw = h.prevWid else { return listed.first?.pid == prev }
    guard appWindows(prev).first?.id == pw else { return false }
    guard let mine = listed.firstIndex(where: { $0.id == pw }) else { return false }
    let theirs = listed.firstIndex { $0.id == h.wid }
    return theirs == nil || mine < theirs!
  }
  if back() { return done(true, nil) }
  let ax = (axTrusted() && h.prevWid != nil) ? axWindowFor(prev, h.prevWid!) : nil
  if let ax {
    if prev == h.pid { _ = axSetBool(ax, kAXMainAttribute, true) }
    _ = AXUIElementPerformAction(ax, kAXRaiseAction as CFString)
  }
  if prev == h.pid {
    if waitSteady(0.6, back) { return done(true, nil, "AXRaise") }
  } else {
    if !h.otherDesktop, let pw = h.prevWid, frontProcess(pw) != nil {
      if waitSteady(0.7, back) { return done(true, nil, "the window server's front-process call") }
      // In front but not yet on top: raise its window again once the app has taken the activation.
      if let ax { _ = AXUIElementPerformAction(ax, kAXRaiseAction as CFString) }
      if waitSteady(0.8, back) { return done(true, nil, "the window server's front-process call, then AXRaise") }
    }
    if let app = fresh(prev), let url = app.bundleURL {
      let asked = ProcessInfo.processInfo.systemUptime
      _ = try? launchApp(url, name: app.localizedName ?? "pid \(prev)", activates: true)
      let answered = uptimeMs(since: asked)
      if waitSteady(h.otherDesktop ? 3 : 1.5, back) { return done(true, nil, "LaunchServices (answered in \(answered) ms)") }
    }
    _ = fresh(prev)?.activate(options: [])
    if waitSteady(1.2, back) { return done(true, nil, "NSRunningApplication.activate") }
  }
  return done(false, "macOS did not put \(h.prevName) back in front: \(frontWords())")
}

/// `ax` `front_begin` {pid, window, points?: [[x, y]] (fractions of the captured display), waitMs?}: waits up
/// to `waitMs` (default 5 s) for the person to be idle (`personBusy`), remembers the app and window in front,
/// raises the window and waits until the window server shows it on top at the points. Answers `{front:
/// {token, raiseMs, how, waitedMs, prev, prevPid?, desktop}}`; BUSY when the person did not stop in time
/// (nothing was raised), FAILED when it did not come (what was in front is put back first).
func frontBegin(_ m: [String: Any]) throws -> [String: Any] {
  if opts.viewOnly { throw AxFail("UNSUPPORTED", "view only: nothing is brought forward (--view-only)") }
  guard input != nil || (opts.testPattern && opts.testInput) else { throw AxFail("UNSUPPORTED", "input is not allowed to this helper") }
  guard let pid = (m["pid"] as? NSNumber)?.int32Value, pid > 0, pid != getpid() else { throw AxFail("NOT_FOUND", "which app? (pid)") }
  guard let wid = (m["window"] as? NSNumber)?.uint32Value, wid > 0 else { throw AxFail("NOT_FOUND", "which window?") }
  let region = axRegion()
  let points = (m["points"] as? [[NSNumber]] ?? []).prefix(8).compactMap { p -> CGPoint? in
    guard p.count == 2 else { return nil }
    let fx = min(max(p[0].doubleValue, 0), 1)
    let fy = min(max(p[1].doubleValue, 0), 1)
    return CGPoint(x: region.minX + min(fx * region.width, region.width - 1), y: region.minY + min(fy * region.height, region.height - 1))
  }
  frontSeq += 1
  let token = "f\(frontSeq)"
  if opts.testPattern {
    let prev = fakeDesk.front
    let h = FrontHold(token: token, pid: pid, wid: wid, prevPid: prev, prevWid: nil, prevName: fakeApps.first { $0.pid == prev }?.name ?? "", asked: ProcessInfo.processInfo.systemUptime, otherDesktop: false)
    h.shown = h.asked
    fakeDesk.front = pid
    frontHolds[token] = h
    return ["front": ["token": token, "raiseMs": 0, "how": "test pattern", "waitedMs": 0, "prev": h.prevName, "prevPid": Int(prev), "desktop": false]]
  }
  guard let entry = appWindowEntry(pid, wid) else { throw AxFail("NOT_FOUND", "no window \(wid) of that app (it was closed?)") }
  // A quiet moment first: a key the person types must never land in the window brought forward.
  let waitS = min(max((m["waitMs"] as? NSNumber)?.doubleValue ?? 5000, 0), 10_000) / 1000
  let w0 = ProcessInfo.processInfo.systemUptime
  var busy = personBusy()
  while busy != nil, ProcessInfo.processInfo.systemUptime - w0 < waitS {
    usleep(50_000)
    busy = personBusy()
  }
  if let busy { throw AxFail("BUSY", "\(busy) and did not stop for \(String(format: "%.1f", waitS)) s, so nothing was brought forward") }
  let waited = uptimeMs(since: w0)
  let shown = { windowInFront(pid, wid, points) }
  if shown() { return ["front": ["token": "", "raiseMs": 0, "how": "already in front", "waitedMs": waited, "prev": "", "desktop": false]] }
  let prev = windowListFront()
  let prevPid = prev?.pid
  let prevWid = prevPid.flatMap { p in appWindows(p).first?.id }
  let h = FrontHold(
    token: token, pid: pid, wid: wid, prevPid: prevPid, prevWid: prevWid, prevName: prev?.name ?? "", asked: ProcessInfo.processInfo.systemUptime,
    otherDesktop: !entry.onScreen)
  guard let how = raiseForFront(pid, wid, otherDesktop: h.otherDesktop, shown) else {
    h.shown = ProcessInfo.processInfo.systemUptime
    let back = frontRestore(h, auto: false)
    throw AxFail("FAILED", "macOS did not bring the window forward in \(uptimeMs(since: h.asked)) ms (\(frontWords()))\(back["restored"] as? Bool == true ? "; \(h.prevName) is in front again" : "")")
  }
  h.shown = ProcessInfo.processInfo.systemUptime
  frontHolds[token] = h
  // Never left in front: a hold no front_end came for goes back by itself.
  DispatchQueue.global().asyncAfter(deadline: .now() + frontHoldMax) {
    axQueue.async {
      if let h = frontHolds[token], h.answer == nil { _ = frontRestore(h, auto: true) }
    }
  }
  var out: [String: Any] = ["token": token, "raiseMs": Int(((h.shown - h.asked) * 1000).rounded()), "how": how, "waitedMs": waited, "prev": h.prevName, "desktop": h.otherDesktop]
  if let prevPid { out["prevPid"] = Int(prevPid) }
  return ["front": out]
}

/// `ax` `front_end` {token}: puts back what was in front before `front_begin` (`frontRestore`); answers
/// `{back: {restored, frontMs, raiseMs, backMs, heldMs, why?, auto?}}`.
func frontEnd(_ m: [String: Any]) throws -> [String: Any] {
  let token = m["token"] as? String ?? ""
  guard let h = frontHolds[token] else { throw AxFail("NOT_FOUND", "no window is held in front under \(token)") }
  frontHolds[token] = nil
  if opts.testPattern {
    if let p = h.prevPid { fakeDesk.front = p }
    return ["back": ["restored": true, "frontMs": 0, "raiseMs": 0, "backMs": 0, "heldMs": 0]]
  }
  return ["back": frontRestore(h, auto: false)]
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

/// The one running app whose name holds `name` as whole words ("Chrome" is Google Chrome: the model said so
/// on 2026-12-16), asked only when no app has that very name, running or installed. Nil when none or several.
func runningAppByWord(_ name: String) -> NSRunningApplication? {
  let want = " \(name.lowercased().trimmingCharacters(in: .whitespaces)) "
  guard want.count > 3 else { return nil }
  let found = NSWorkspace.shared.runningApplications.filter {
    $0.activationPolicy == .regular && " \($0.localizedName?.lowercased() ?? "") ".contains(want)
  }
  return Set(found.compactMap { $0.localizedName }).count == 1 ? found.first : nil
}

/// The app's ordinary windows on screen, front to back.
func appWindows(_ pid: pid_t) -> [ListedWindow] { listedWindows().filter { $0.pid == pid && $0.layer == 0 } }

/// All of the app's windows, on this desktop (Space) or not, and how many of them are on screen. The
/// window list, not accessibility: AXWindows lists only the windows of the current Space, so an app whose
/// windows are on another desktop (the person's front app in a full-screen Space) looked windowless
/// (2026-12-16). Chrome draws one window as several (its toolbar, its page), untitled but for one, so when
/// any window of the app has a title (Screen Recording gives titles) only titled ones count; at least
/// 100 x 100 points, not nearly transparent.
func allAppWindows(_ pid: pid_t) -> (count: Int, onScreen: Int) {
  guard let list = CGWindowListCopyWindowInfo([.excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else { return (0, 0) }
  var ws: [(titled: Bool, on: Bool)] = []
  for w in list {
    guard (w[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value == pid, (w[kCGWindowLayer as String] as? NSNumber)?.intValue == 0,
      let b = w[kCGWindowBounds as String] as? NSDictionary, let r = CGRect(dictionaryRepresentation: b), r.width >= 100, r.height >= 100
    else { continue }
    if let a = w[kCGWindowAlpha as String] as? NSNumber, a.doubleValue < 0.05 { continue }
    ws.append((clipText(w[kCGWindowName as String] as? String) != nil, (w[kCGWindowIsOnscreen as String] as? NSNumber)?.boolValue == true))
  }
  if ws.contains(where: { $0.titled }) { ws.removeAll { !$0.titled } }
  return (ws.count, ws.filter { $0.on }.count)
}

/// Why an app with windows has none to act on here, in words for the model; nil when it has some on screen or none at all.
func offScreenWhy(_ pid: pid_t) -> String? {
  let (count, on) = allAppWindows(pid)
  if fresh(pid)?.isHidden == true { return "the app is hidden; desk unhide or desk activate it first" }
  guard count > 0, on == 0 else { return nil }
  return "its \(count == 1 ? "window is" : "\(count) windows are") on another desktop (Space) or minimised, none on this screen; desk activate it first"
}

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
    return ["front": front, "pid": Int(app.pid), "launched": false, "windows": 1, "onScreen": 1]
  }
  var app = runningApp(name)
  var launched = false
  if app == nil {
    if let url = appURL(name) {
      app = try launchApp(url, name: name, activates: false)
      launched = true
    } else {
      guard let a = runningAppByWord(name) else { throw AxFail("NOT_FOUND", "no app named \(name) in /Applications, /System/Applications or ~/Applications") }
      app = a
    }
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
  // `windows`: all of them, on this desktop or another; `onScreen`: those the screen shows now.
  let all = allAppWindows(app.processIdentifier)
  var out: [String: Any] = [
    "front": front, "pid": Int(app.processIdentifier), "launched": launched, "windows": all.count, "onScreen": all.onScreen,
  ]
  if fresh(app.processIdentifier)?.isHidden == true { out["hidden"] = true }
  return out
}

/// `ax` `at` {x, y}: the topmost window at that point of the captured display (fractions), any layer,
/// any app's: `{window, pid, app, title?}`, or NSNull when none is there.
func axAt(_ m: [String: Any]) -> Any {
  let region = axRegion()
  let fx = min(max((m["x"] as? NSNumber)?.doubleValue ?? 0, 0), 1)
  let fy = min(max((m["y"] as? NSNumber)?.doubleValue ?? 0, 0), 1)
  let p = CGPoint(x: region.minX + fx * region.width, y: region.minY + fy * region.height)
  if opts.testPattern && opts.fakeAx {
    // Test App's window, and Test Browser's beside it (Slow App's lies under Test App's and is never on top).
    guard let (i, app) = [0, 2].map({ ($0, fakeApps[$0]) }).first(where: { (try? $0.1.window.read().frame?.contains(p)) == true })
    else { return NSNull() }
    var out: [String: Any] = ["window": i + 1, "pid": Int(app.pid), "app": app.name]
    if let t = app.window.name { out["title"] = t }
    return out
  }
  guard let w = topWindowAt(p) else { return NSNull() }
  var out: [String: Any] = [
    "window": Int(w.id), "pid": Int(w.pid),
    "app": NSRunningApplication(processIdentifier: w.pid)?.localizedName ?? w.owner ?? "pid \(w.pid)",
    "layer": w.layer,
  ]
  if let t = w.title { out["title"] = t }
  if let b = NSRunningApplication(processIdentifier: w.pid)?.bundleIdentifier { out["bundle"] = b }
  // A Chromium browser or an Electron app (its framework in the bundle, whatever its id): its page is web content.
  if webTreeSwitch(w.pid) != nil { out["web"] = true }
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

/// Hidden as read back: LaunchServices says so, or none of its windows is on screen any more (what the
/// person sees, from the window server, needing no grant).
func hiddenNow(_ pid: pid_t) -> Bool { fresh(pid)?.isHidden == true || appWindows(pid).isEmpty }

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
  if name.contains("."), let a = NSRunningApplication.runningApplications(withBundleIdentifier: name).first(where: { !$0.isTerminated && $0.activationPolicy != .prohibited }) {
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

/// The window a `desk` action names (`window`, a window-server id), else `deskWindow`'s.
func deskWindowNamed(_ pid: pid_t, _ wid: UInt32?) throws -> AXUIElement {
  guard let wid else { return try deskWindow(pid) }
  guard let w = axWindowFor(pid, wid) else { throw AxFail("NOT_FOUND", "the app's accessibility does not list window \(wid) (closed, or on another desktop)") }
  return w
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

// `desk activate` (docs/livedesk.md#two-pointers, "by request"). What counts is what the person sees, never
// LaunchServices' word alone: on 2026-12-16 it called Chrome active while the person's full-screen app filled
// the screen and Chrome's windows were on another desktop (Space), and `activate` answered "already so".

/// The app of the topmost ordinary window on the screen now: layer 0 (full-screen windows too), at least
/// 32 x 32 points, not nearly transparent, not this helper's or a background-only process's. Whatever its
/// sharing state: a content-protected window the person looks at is still in front.
func topWindowOwner() -> pid_t? {
  guard let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else { return nil }
  let me = getpid()
  for w in list {
    guard (w[kCGWindowLayer as String] as? NSNumber)?.intValue == 0, let pid = (w[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value, pid != me
    else { continue }
    if let a = w[kCGWindowAlpha as String] as? NSNumber, a.doubleValue < 0.05 { continue }
    guard let b = w[kCGWindowBounds as String] as? NSDictionary, let r = CGRect(dictionaryRepresentation: b), r.width >= 32, r.height >= 32 else { continue }
    if fresh(pid)?.activationPolicy == .prohibited { continue }
    return pid
  }
  return nil
}

/// In front as the person sees it: not hidden, and the topmost ordinary window on the screen is one of its
/// own. An app with no window at all can only be the active one (its menu bar).
func shownInFront(_ pid: pid_t) -> Bool {
  guard let a = fresh(pid), !a.isTerminated, !a.isHidden else { return false }
  if allAppWindows(pid).count == 0 { return a.isActive }
  return topWindowOwner() == pid
}

/// `shownInFront` for `seconds` at most, and still so 250 ms later: an un-minimised window of another desktop
/// was listed in front for a moment and never shown (2026-12-16), and a desktop switch passes through such states.
func waitShown(_ pid: pid_t, _ seconds: Double) -> Bool {
  waitFor(seconds) {
    guard shownInFront(pid) else { return false }
    usleep(250_000)
    return shownInFront(pid)
  }
}

/// What is in front now, in words for the model.
func frontWords() -> String {
  guard let pid = topWindowOwner() else { return "no app's window is on the screen" }
  return "\(fresh(pid)?.localizedName ?? "pid \(pid)")'s window is in front"
}

/// The window to bring forward: the app's topmost one on the screen, else its first titled ordinary window
/// anywhere (another desktop), else its first ordinary one (the window list is front to back).
func appWindowId(_ pid: pid_t) -> UInt32? {
  guard let list = CGWindowListCopyWindowInfo([.excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else { return nil }
  var titled: UInt32?
  var any: UInt32?
  for w in list {
    guard (w[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value == pid, (w[kCGWindowLayer as String] as? NSNumber)?.intValue == 0,
      let id = (w[kCGWindowNumber as String] as? NSNumber)?.uint32Value,
      let b = w[kCGWindowBounds as String] as? NSDictionary, let r = CGRect(dictionaryRepresentation: b), r.width >= 100, r.height >= 100
    else { continue }
    if (w[kCGWindowIsOnscreen as String] as? NSNumber)?.boolValue == true { return id }
    if titled == nil, clipText(w[kCGWindowName as String] as? String) != nil { titled = id }
    if any == nil { any = id }
  }
  return titled ?? any
}

/// SkyLight's `_SLPSSetFrontProcessWithOptions(psn, wid, mode)`: what the app switcher (cmd+tab) and yabai
/// use to bring a process and one of its windows to the front (from another app's full-screen desktop it
/// did not switch desktops on 2026-12-16). Private, looked up at run time; nil when it is not there or the
/// private route is compiled out.
let slSetFront: (@convention(c) (UnsafeRawPointer, UInt32, UInt32) -> Int32)? = {
  guard privateInputBuilt else { return nil }
  _ = dlopen("/System/Library/PrivateFrameworks/SkyLight.framework/SkyLight", RTLD_LAZY | RTLD_GLOBAL)
  guard let p = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "_SLPSSetFrontProcessWithOptions") else { return nil }
  return unsafeBitCast(p, to: (@convention(c) (UnsafeRawPointer, UInt32, UInt32) -> Int32).self)
}()

/// The window server's front-process call for window `wid` (kCPSUserGenerated, 0x200), then the window made
/// key (yabai's `window_manager_make_key_window`: two 248-byte records, types 1 and 2, 0x10 at 0x3a, the
/// window id at 0x3c, 0xff over 0x20 to 0x30). The call's answer, or nil when it cannot be made here.
func frontProcess(_ wid: UInt32) -> Int32? {
  guard let slSetFront, case .success(let sl) = SkyLight.loaded, let psn = sl.psn(of: wid) else { return nil }
  let r = psn.withUnsafeBytes { slSetFront($0.baseAddress!, wid, 0x200) }
  if let post = sl.postRecord {
    for type: UInt8 in [0x01, 0x02] {
      var rec = [UInt8](repeating: 0, count: 0xF8)
      rec[0x04] = 0xF8
      rec[0x08] = type
      rec[0x3A] = 0x10
      for i in 0x20..<0x30 { rec[i] = 0xFF }
      withUnsafeBytes(of: wid.littleEndian) { for (i, b) in $0.enumerated() { rec[0x3C + i] = b } }
      _ = psn.withUnsafeBytes { p in rec.withUnsafeBufferPointer { post(p.baseAddress!, $0.baseAddress!) } }
    }
  }
  return r
}

/// Brings the app to the front of what the person sees and reads it back from the window server
/// (`shownInFront`), trying one way after another until one shows: shown again when hidden, a window back
/// when all of them on this desktop are minimised; LaunchServices opening it in front, as `open -a` does
/// (switches to the app's desktop); `NSRunningApplication.activate`; the window server's front-process call
/// with its window; and the
/// accessibility `AXFrontmost` with its window raised. `changed` false: it was in front already. Throws
/// FAILED, naming what is in front instead, when none of them showed it.
func activateApp(_ app: NSRunningApplication, name: String) throws -> (changed: Bool, detail: String?) {
  let pid = app.processIdentifier
  if waitShown(pid, 0) { return (false, nil) }
  let t0 = ProcessInfo.processInfo.systemUptime
  let ms = { Int((ProcessInfo.processInfo.systemUptime - t0) * 1000) }
  var tried: [String] = []
  let shown = { (how: String) in (true, "\(how); its window was in front after \(ms()) ms\(tried.count > 1 ? " (tried: \(tried.joined(separator: ", ")))" : "")") }
  if fresh(pid)?.isHidden == true {
    tried.append("unhide")
    _ = app.unhide()
    _ = waitFor(1) { fresh(pid)?.isHidden == false }
  }
  if allAppWindows(pid).onScreen == 0, axTrusted() {
    let ws = deskWindows(pid)
    if !ws.isEmpty, ws.allSatisfy({ axBool($0, kAXMinimizedAttribute) == true }) {
      tried.append("unminimise")
      _ = axSetBool(ws[0], kAXMinimizedAttribute, false)
    }
  }
  if !tried.isEmpty, waitShown(pid, 0.8) { return shown(tried.last == "unhide" ? "shown again (it was hidden)" : "its window came back (it was minimised)") }
  // Measured on macOS 27.0 (2026-12-16), from another app's full-screen desktop: LaunchServices opening the
  // running app in front (what `open -a` and a Dock click do) switched desktops each time it was asked;
  // NSRunningApplication.activate did from the AI Space client's desktop (1.1 to 1.3 s) but not within 2 s
  // from the Claude app's (cooperative activation since macOS 14); the window server's front-process call
  // did not switch desktops within 3 s, but brought Chrome forward on its own desktop.
  if let url = app.bundleURL {
    tried.append("LaunchServices open")
    let asked = ms()
    _ = try? launchApp(url, name: name, activates: true)
    tried[tried.count - 1] = "LaunchServices open (answered in \(ms() - asked) ms)"
    if waitShown(pid, 2.5) { return shown("brought to the front by LaunchServices (as open -a does)") }
  }
  tried.append("NSRunningApplication.activate")
  _ = fresh(pid)?.activate(options: [.activateAllWindows])
  if waitShown(pid, 2) { return shown("brought to the front by NSRunningApplication.activate") }
  if let wid = appWindowId(pid), let r = frontProcess(wid) {
    tried.append("the window server's front-process call for window \(wid) (\(r))")
    if waitShown(pid, 2.5) { return shown("brought to the front by the window server's front-process call, as the app switcher does") }
  }
  if axTrusted() {
    tried.append("AXFrontmost")
    let el = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(el, axMessagingTimeout)
    _ = AXUIElementSetAttributeValue(el, kAXFrontmostAttribute as CFString, kCFBooleanTrue)
    if let w = try? deskWindow(pid) { _ = AXUIElementPerformAction(w, kAXRaiseAction as CFString) }
    if waitShown(pid, 1) { return shown("brought to the front by accessibility (AXFrontmost)") }
  }
  let (count, on) = allAppWindows(pid)
  let windows = count == 0 ? "it has no window open" : on == 0 ? "none of its \(count) window\(count == 1 ? " is" : "s are") on this screen" : "\(on) of its windows \(on == 1 ? "is" : "are") on this screen but not in front"
  throw AxFail("FAILED", "macOS did not bring \(name) to the front: \(frontWords()), and \(windows) (tried \(tried.joined(separator: ", ")) over \(ms()) ms)")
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
  let wid = (m["window"] as? NSNumber).map { $0.uint32Value }.flatMap { $0 > 0 ? $0 : nil }
  if opts.testPattern { return try fakeDeskAnswer(action, named, place) }

  if action == "show_desktop" {
    let finder = NSRunningApplication.runningApplications(withBundleIdentifier: "com.apple.finder").first
    var asked: [(pid: pid_t, name: String)] = []
    for pid in onScreenApps() {
      guard let a = fresh(pid), a.activationPolicy == .regular, pid != finder?.processIdentifier, !isSpaceClient(a) else { continue }
      // hide()'s answer is not what happened: from this process (no run loop) it answered false for an app
      // that did hide (checked 2026-12-16 with a stand-in app of our own). So every app asked is read back.
      _ = a.hide()
      asked.append((pid, a.localizedName ?? "pid \(pid)"))
    }
    _ = waitFor(1.5) { asked.allSatisfy { hiddenNow($0.pid) } }
    let hidden = asked.filter { hiddenNow($0.pid) }.map { $0.name }
    let stayed = asked.filter { !hiddenNow($0.pid) }.map { $0.name }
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
  if action == "activate" && app == nil, appURL(named) == nil { app = runningAppByWord(named) }
  if action == "activate" && app == nil {
    // Not running: launched in front, which is what the person asked for.
    guard let url = appURL(named) else { throw AxFail("NOT_FOUND", "no app named \(named) in /Applications, /System/Applications or ~/Applications") }
    guard let a = try launchApp(url, name: named, activates: true) else { throw AxFail("FAILED", "\(named) could not be opened") }
    let pid = a.processIdentifier
    let front = waitShown(pid, 4)
    var out: [String: Any] = ["front": deskFront(a, named), "pid": Int(pid), "changed": true]
    if !front { out["detail"] = "it was launched, but none of its windows is in front on the screen yet (\(frontWords()))" }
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
    if let wid {
      // That window first (the person asked to see it): raised and made the app's main one, then the app in front.
      let w = try deskWindowNamed(pid, wid)
      _ = axSetBool(w, kAXMainAttribute, true)
      _ = AXUIElementPerformAction(w, kAXRaiseAction as CFString)
    }
    let a = try activateApp(app, name: name)
    changed = a.changed
    detail = a.detail
    if let wid, let top = listedWindows().first(where: { $0.layer == 0 }), top.id != wid {
      detail = [detail, "the app is in front, but another of its windows is on top of the one asked for"].compactMap { $0 }.joined(separator: "; ")
    }
  case "hide", "unhide":
    let hide = action == "hide"
    if fresh(pid)?.isHidden == hide {
      changed = false
      break
    }
    _ = hide ? app.hide() : app.unhide()
    if !waitFor(1, { fresh(pid)?.isHidden == hide }) { throw AxFail("FAILED", "macOS did not \(action) \(name)") }
  case "minimize":
    let w = try deskWindowNamed(pid, wid)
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
    let w = try deskWindowNamed(pid, wid)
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
    let w = try deskWindowNamed(pid, wid)
    guard let frame = axFrame(w) else { throw AxFail("UNSUPPORTED", "\(name)'s window does not say where it is") }
    guard let r = placed(place ?? "", frame, visibleArea(frame)) else { throw AxFail("FAILED", "place needs left, right, top, bottom, maximize or center") }
    if sameFrame(frame, r) {
      changed = false
      break
    }
    // With AXEnhancedUserInterface on (Live Desk asked a Chromium browser for its web tree), Chrome animates
    // a window moved by accessibility and the frame read back is a step of that animation: off around it.
    let app = AXUIElementCreateApplication(pid)
    let web = axWebTrees.switchOn(pid) == "AXEnhancedUserInterface"
    if web { AXUIElementSetAttributeValue(app, "AXEnhancedUserInterface" as CFString, kCFBooleanFalse) }
    let moved = axSetFrame(w, r)
    if web { AXUIElementSetAttributeValue(app, "AXEnhancedUserInterface" as CFString, kCFBooleanTrue) }
    if let f = moved { throw f }
    let now = axFrame(w) ?? frame
    if sameFrame(now, frame) { throw AxFail("FAILED", "\(name)'s window did not move (it may not be resizable)") }
    if !sameFrame(now, r) { detail = "the app kept a size of its own: the window is \(Int(now.width))x\(Int(now.height)) at \(Int(now.minX)),\(Int(now.minY))" }
  case "close_window":
    let w = try deskWindowNamed(pid, wid)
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
    case "windows":
      // The window list needs no grant; accessibility adds what it knows when granted.
      event(["type": "ax", "id": id, "ok": true, "windows": try axAppWindows(m)["windows"]!])
      return
    case "click":
      // The ladder's private and borrow rungs: input, not the tree (a covered window needs no grant to be told).
      event(["type": "ax", "id": id, "ok": true, "clicked": try axClick(m)["clicked"]!])
      return
    case "front_begin":
      // The brief front (docs/livedesk.md#brief-front): the window server and LaunchServices; AXRaise when granted.
      event(["type": "ax", "id": id, "ok": true, "front": try frontBegin(m)["front"]!])
      return
    case "front_end":
      event(["type": "ax", "id": id, "ok": true, "back": try frontEnd(m)["back"]!])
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
    case "press_at":
      var out = try axPressAt(m)
      out["type"] = "ax"
      out["id"] = id
      out["ok"] = true
      event(out)
    case "find_named":
      event(["type": "ax", "id": id, "ok": true, "found": try axFindNamed(m)["found"]!])
    case "editable_near":
      event(["type": "ax", "id": id, "ok": true, "found": try axEditableNear(m)["found"]!])
    case "press_in":
      event(["type": "ax", "id": id, "ok": true, "pressed": try axPressIn(m)["pressed"]!])
    case "scroll_in":
      event(["type": "ax", "id": id, "ok": true, "scrolled": try axScrollIn(m)["scrolled"]!])
    case "type_in":
      event(["type": "ax", "id": id, "ok": true, "typed": try axTypeIn(m)["typed"]!])
    case "type_text":
      event(["type": "ax", "id": id, "ok": true, "typed": try axTypeText(m)["typed"]!])
    case "read_focused":
      event(["type": "ax", "id": id, "ok": true, "focused": try axReadFocused(m)["focused"]!])
    case "release":
      var n = axWebTrees.release()
      if opts.testPattern {
        n = fakeEnhanced.count
        fakeEnhanced.removeAll()
      }
      event(["type": "ax", "id": id, "ok": true, "released": n])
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
  /// When the person's own input was last seen (uptime; 0: not while the watch was on), for the borrow rung.
  var lastPerson = 0.0
  /// When the person last pressed a key or a button or turned the wheel (not a plain move): the brief front
  /// leaves things as they put them when they did, during it.
  var lastPress = 0.0
  /// What that press was ("key", "a modifier key", "the mouse button", "the scroll wheel"), for the reason given.
  var lastPressKind = ""

  /// Creates the tap, disabled, when this process may listen without a prompt; false when it cannot.
  func prepare() -> Bool {
    guard CGPreflightListenEventAccess() || AXIsProcessTrusted() else { return false }
    let types: [CGEventType] = [
      .mouseMoved, .leftMouseDown, .rightMouseDown, .otherMouseDown, .leftMouseDragged, .rightMouseDragged,
      .otherMouseDragged, .scrollWheel, .keyDown, .flagsChanged,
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
    lastPerson = now
    // A modifier counts when one is down: macOS sends a flagsChanged with none to an app it activates, which
    // is not the person (measured 2026-12-16: holds were left as "the person pressed" with no one there).
    let modDown = !e.flags.intersection([.maskCommand, .maskShift, .maskControl, .maskAlternate]).isEmpty
    if type == .keyDown || type == .scrollWheel || type == .leftMouseDown || type == .rightMouseDown || type == .otherMouseDown || (type == .flagsChanged && modDown) {
      lastPress = now
      lastPressKind = type == .keyDown ? "a key" : type == .flagsChanged ? "a modifier key" : type == .scrollWheel ? "the scroll wheel" : "a mouse button"
    }
    // At most 4 a second: one says the person is there, more say nothing new.
    let due = now - last >= 0.25
    if due { last = now }
    lock.unlock()
    if due { event(["type": "userInput", "kind": type == .keyDown || type == .flagsChanged ? "key" : "pointer"]) }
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
// SIGTERM (ai-space, when `quit` was not enough) lets go of held keys and buttons too, but never waits long for it.
signal(SIGTERM, SIG_IGN)
let termWatch = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .global())
termWatch.setEventHandler {
  DispatchQueue.global().asyncAfter(deadline: .now() + 1) { exit(0) }
  Thread.detachNewThread { finish(0) }
}
termWatch.resume()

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
releaseAx = { _ = axWebTrees.release() }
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
