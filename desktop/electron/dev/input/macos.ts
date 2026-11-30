/**
 * macOS window checks for dev/desktop-selftest.ts: the window server's own list
 * (`CGWindowListCopyWindowInfo`, read through `osascript -l JavaScript`, which needs no permission for
 * layers and bounds) says at which level the ball's window stands, and NSWorkspace which app is
 * frontmost (the ball must not have made the client active). No input is posted on macOS: that needs
 * Accessibility, which a test run does not ask for.
 */
const SCRIPT = (pid: number) => `ObjC.import('CoreGraphics'); ObjC.import('AppKit');
function run() {
  const list = ObjC.deepUnwrap(ObjC.castRefToObject($.CGWindowListCopyWindowInfo(1, 0))) || [];
  const mine = list.filter((w) => w.kCGWindowOwnerPID === ${pid}).map((w) => ({ layer: w.kCGWindowLayer, b: w.kCGWindowBounds, alpha: w.kCGWindowAlpha, onscreen: w.kCGWindowIsOnscreen }));
  const front = $.NSWorkspace.sharedWorkspace.frontmostApplication;
  return JSON.stringify({ mine, frontPid: front.processIdentifier, frontName: ObjC.unwrap(front.localizedName) });
}`;

export async function inspect(pid: number, bounds: { x: number; y: number; width: number; height: number }): Promise<{ ok: boolean; detail: string }> {
  const p = Bun.spawn(["/usr/bin/osascript", "-l", "JavaScript", "-e", SCRIPT(pid)], { stdout: "pipe", stderr: "pipe" });
  const out = (await new Response(p.stdout).text()).trim();
  if ((await p.exited) !== 0) return { ok: false, detail: `osascript: ${(await new Response(p.stderr).text()).trim()}` };
  const r = JSON.parse(out) as { mine: { layer: number; b: { X: number; Y: number; Width: number; Height: number }; alpha: number; onscreen: boolean }[]; frontPid: number; frontName: string };
  const ball = r.mine.find((w) => Math.abs(w.b.X - bounds.x) <= 1 && Math.abs(w.b.Y - bounds.y) <= 1 && Math.abs(w.b.Width - bounds.width) <= 1);
  // kCGFloatingWindowLevel is 3 (NSFloatingPanelLevel = NSFloatingWindowLevel).
  const ok = !!ball && ball.layer === 3 && r.frontPid !== pid;
  return { ok, detail: `ball window ${ball ? `layer ${ball.layer}, alpha ${ball.alpha}, on screen ${ball.onscreen}` : "not in the window list"}; frontmost app ${r.frontName} (pid ${r.frontPid}${r.frontPid === pid ? ", this client" : ""}); this client's windows on screen: ${r.mine.map((w) => `L${w.layer} ${w.b.Width}x${w.b.Height}`).join(", ")}` };
}
