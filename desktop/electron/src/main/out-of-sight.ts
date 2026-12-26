/**
 * Where the windows of a test run stand: beside the displays, so whoever works on this computer
 * never sees one, not even the flows that record a window as the system draws it (`flicker`,
 * `bar-tint`), which need it opaque: an invisible one is recorded as black. The system draws and
 * records a window there as on a display, as long as a point of it can be seen: with none, or one
 * under the menu bar, a view put into it gets its first frame a second late. So its upper left
 * corner, one point, stays in the lower right corner of the rightmost display, over whatever window
 * covers that corner while it is recorded. macOS moves a window back
 * until a strip of it shows, unless it was made with `enableLargerThanScreen` (src/main/window.ts
 * `apart`).
 */
import { type BrowserWindow, type Rectangle, screen } from "electron";

type Size = { width: number; height: number };

export function outOfSight(size: Size): Rectangle {
  const d = screen.getAllDisplays().map((x) => x.bounds).reduce((a, b) => (b.x + b.width > a.x + a.width ? b : a));
  return { x: d.x + d.width - 1, y: d.y + d.height - 1, ...size };
}

/** Makes the window opaque at that size for a recorder, and refuses when the system left more than its corner on a display. */
export async function forRecording(win: BrowserWindow, size: Size): Promise<void> {
  win.setBounds(outOfSight(size));
  await new Promise((r) => setTimeout(r, 200));
  const b = win.getBounds();
  const over = (d: Rectangle) => Math.max(0, Math.min(b.x + b.width, d.x + d.width) - Math.max(b.x, d.x)) * Math.max(0, Math.min(b.y + b.height, d.y + d.height) - Math.max(b.y, d.y));
  if (screen.getAllDisplays().some((d) => over(d.bounds) > 1)) throw new Error(`the window to record would stand on the screen, at ${b.x},${b.y}`);
  win.setOpacity(1);
  win.setAlwaysOnTop(true, "screen-saver");
  // On whichever desktop is in front, a full-screen app's too; without the Dock taking notice.
  if (process.platform === "darwin") win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
}
