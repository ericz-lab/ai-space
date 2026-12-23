/**
 * macOS: where System Settings' window is while the permission helper is open
 * (src/main/permission-helper.ts), and whether a new process of this app may record the screen.
 * Both through `osascript -l JavaScript`, as the key's release probe (flags-probe.ts): it reaches
 * CoreGraphics and AppKit, so no native code ships with the client. Neither needs a permission or
 * asks for one, and no other app is scripted.
 *
 * - The window: `CGWindowListCopyWindowInfo` (owner and bounds; titles would need Screen Recording),
 *   its owner told by bundle id, since the owner's name is in the system's language. Its largest
 *   ordinary window counts (its menu bar strips are windows too). A line every 0.2 s, read by
 *   src/shared/permission-helper.ts `parseLook`; once found, only that window is asked for. The
 *   process ends with the panel, or when nobody reads it any more.
 * - The grant: `CGPreflightScreenCaptureAccess` answers a process from what it first knew (it is
 *   what Electron's `getMediaAccessStatus("screen")` calls), so it is asked in a process of its own,
 *   which macOS judges by the app that started it.
 */
import { execFile, spawn } from "node:child_process";
import { parseLook, type SettingsLook } from "../../shared/permission-helper.ts";

const SETTINGS = "com.apple.systempreferences";

const WATCH = `ObjC.import('CoreGraphics'); ObjC.import('AppKit');
const list = (option, id) => ObjC.deepUnwrap(ObjC.castRefToObject($.CGWindowListCopyWindowInfo(option, id))) || [];
const mine = (w, pids) => pids.includes(w.kCGWindowOwnerPID) && w.kCGWindowLayer === 0 && w.kCGWindowBounds.Width >= 300 && w.kCGWindowBounds.Height >= 200;
function pidsNow() {
  const apps = $.NSRunningApplication.runningApplicationsWithBundleIdentifier('${SETTINGS}');
  const pids = [];
  for (let i = 0; i < apps.count; i++) pids.push(apps.objectAtIndex(i).processIdentifier);
  return pids;
}
function find(pids) {
  const area = (w) => (w.kCGWindowIsOnscreen ? 1e9 : 0) + w.kCGWindowBounds.Width * w.kCGWindowBounds.Height;
  return list(0, 0).filter((w) => mine(w, pids)).sort((a, b) => area(b) - area(a))[0];
}
function run() {
  const out = $.NSFileHandle.fileHandleWithStandardOutput;
  let id = 0;
  for (;;) {
    const pids = pidsNow();
    let w = id && pids.length ? list(8, id).filter((x) => mine(x, pids))[0] : undefined;
    if (pids.length && (!w || !w.kCGWindowIsOnscreen)) w = find(pids);
    id = w ? w.kCGWindowNumber : 0;
    const b = w && w.kCGWindowBounds;
    const line = (pids.length ? '1' : '0') + ' ' + (w && w.kCGWindowIsOnscreen ? '1' : '0') + (b ? ' ' + [b.X, b.Y, b.Width, b.Height].map(Math.round).join(' ') : '');
    out.writeData($(line + '\\n').dataUsingEncoding($.NSUTF8StringEncoding));
    delay(0.2);
  }
}`;

/** Looks until the returned function is called. Nothing is reported when the process does not start. */
export function watchSettings(onLook: (l: SettingsLook) => void, log: (line: string) => void): () => void {
  let rest = "";
  const p = spawn("/usr/bin/osascript", ["-l", "JavaScript", "-e", WATCH], { stdio: ["ignore", "pipe", "pipe"] });
  p.on("error", (e) => log(`permission helper: the window watch did not start: ${e.message}`));
  p.stderr.on("data", (b: Buffer) => log(`permission helper: the window watch: ${b.toString("utf8").trim().slice(0, 300)}`));
  p.stdout.on("data", (b: Buffer) => {
    const lines = (rest + b.toString("utf8")).split("\n");
    rest = lines.pop() ?? "";
    for (const l of lines) {
      const look = parseLook(l);
      if (look) onLook(look);
    }
  });
  return () => void p.kill();
}

const FRESH = `ObjC.import('CoreGraphics'); ObjC.bindFunction('CGPreflightScreenCaptureAccess', ['bool', []]); $.CGPreflightScreenCaptureAccess()`;

/** Whether a process started now may record the screen; undefined when it could not be asked. */
export function screenGrantOfNewProcess(): Promise<boolean | undefined> {
  return new Promise((done) => {
    execFile("/usr/bin/osascript", ["-l", "JavaScript", "-e", FRESH], { timeout: 5000 }, (err, out) => {
      const said = out.trim();
      done(err ? undefined : said === "true" ? true : said === "false" ? false : undefined);
    });
  });
}
