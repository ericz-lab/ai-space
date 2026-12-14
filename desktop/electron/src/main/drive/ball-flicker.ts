/**
 * The floating ball's open and close recorded as the screen shows them (`bun run ball-flicker`,
 * dev/ball-flicker.ts; docs/electron-desktop.md#the-floating-ball): the screen around the ball is
 * captured frame by frame (Chromium's desktop capture of the display, cropped to the ball's and the
 * dial's windows) while the dial opens and closes, and each frame is judged:
 *
 * the ball drawn at the dial's window's corner, where the ball's window's picture lands when the
 * bounds and the page's picture reach the screen in different frames (the closed page in the grown
 * window, or the ball's page while the window still has the dial's place), is a flash: that place
 * must stay as it was before the dial opened (the dial's disc and shadow never reach it), opening
 * and closing. Whatever else is behind the window (another app's page that scrolls) can be taken for
 * one: the frames are kept to look at.
 *
 * Needs a desktop and, on macOS, the screen-recording permission for Electron: a local check.
 */
import { app, BrowserWindow, desktopCapturer, nativeImage, screen, session } from "electron";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BALL_PAD, DIAMETER, type Point, type Rect } from "../../shared/floating-ball.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Frame = { t: number; w: number; h: number; px: Uint8Array };

/** The mean difference (0-255) of two frames inside `r` (in the frames' pixels). */
function diff(a: Frame, b: Frame, r?: Rect): number {
  const x0 = Math.max(0, r?.x ?? 0), y0 = Math.max(0, r?.y ?? 0);
  const x1 = Math.min(a.w, r ? r.x + r.width : a.w), y1 = Math.min(a.h, r ? r.y + r.height : a.h);
  let sum = 0, n = 0;
  for (let y = y0; y < y1; y++)
    for (let x = x0; x < x1; x++) {
      const i = (y * a.w + x) * 4;
      sum += Math.abs(a.px[i]! - b.px[i]!) + Math.abs(a.px[i + 1]! - b.px[i + 1]!) + Math.abs(a.px[i + 2]! - b.px[i + 2]!);
      n += 3;
    }
  return n ? sum / n : 0;
}

function png(f: Frame): Buffer {
  const bgra = Buffer.alloc(f.px.length);
  for (let i = 0; i < f.px.length; i += 4) {
    bgra[i] = f.px[i + 2]!;
    bgra[i + 1] = f.px[i + 1]!;
    bgra[i + 2] = f.px[i]!;
    bgra[i + 3] = 255;
  }
  return nativeImage.createFromBitmap(bgra, { width: f.w, height: f.h }).toPNG();
}

export type BallFlickerDeps = {
  /** The ball's window on the screen now (closed). */
  ball: () => Rect;
  /** Opens the dial as a resting pointer does and answers the dial's window. */
  expand: () => Rect;
  collapse: () => void;
  out: string;
};

/** Records one open and one close; ok when no frame shows the ball or the dial where it is not. */
export async function driveBallFlicker(d: BallFlickerDeps): Promise<{ ok: boolean; detail: string }> {
  const ballWin = d.ball();
  const display = screen.getDisplayMatching(ballWin);
  const sources = await desktopCapturer.getSources({ types: ["screen"], thumbnailSize: { width: 0, height: 0 } });
  const source = sources.find((s) => s.display_id === String(display.id)) ?? sources[0];
  if (!source) return { ok: false, detail: "no screen to record" };
  // The region: the dial's window (it may open anywhere around the ball) and a margin, on this display.
  const db = display.bounds;
  const reach = 260;
  const cx = ballWin.x + ballWin.width / 2, cy = ballWin.y + ballWin.height / 2;
  const rx = Math.max(db.x, Math.round(cx - reach)), ry = Math.max(db.y, Math.round(cy - reach));
  const region = { x: rx, y: ry, width: Math.min(db.x + db.width, Math.round(cx + reach)) - rx, height: Math.min(db.y + db.height, Math.round(cy + reach)) - ry };

  const ses = session.fromPartition("ball-flicker-recorder");
  ses.setPermissionRequestHandler((_wc, _p, cb) => cb(true));
  ses.setPermissionCheckHandler(() => true);
  const rec = new BrowserWindow({ show: false, width: 200, height: 200, webPreferences: { session: ses, backgroundThrottling: false, sandbox: true, contextIsolation: true } });
  const page = join(app.getPath("userData"), "ball-flicker-recorder.html");
  writeFileSync(page, "<!doctype html><title>recorder</title>");
  await rec.loadFile(page);
  const started = await rec.webContents.executeJavaScript(`(async () => {
    const R = ${JSON.stringify({ x: region.x - db.x, y: region.y - db.y, w: region.width, h: region.height, dw: db.width, dh: db.height })};
    const frames = [];
    window.__rec = { frames };
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { mandatory: { chromeMediaSource: 'desktop', chromeMediaSourceId: ${JSON.stringify(source.id)}, maxWidth: ${db.width * display.scaleFactor}, maxHeight: ${db.height * display.scaleFactor}, maxFrameRate: 120, minFrameRate: 30 } } });
      const track = stream.getVideoTracks()[0];
      window.__rec.track = track;
      const reader = new MediaStreamTrackProcessor({ track, maxBufferSize: 240 }).readable.getReader();
      const cv = new OffscreenCanvas(R.w, R.h);
      const g = cv.getContext('2d', { willReadFrequently: true });
      (async () => {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          const t = performance.timeOrigin + performance.now();
          const k = value.displayWidth / R.dw;
          g.drawImage(value, R.x * k, R.y * k, R.w * k, R.h * k, 0, 0, R.w, R.h);
          value.close();
          const px = g.getImageData(0, 0, R.w, R.h).data;
          let s = '';
          for (let i = 0; i < px.length; i += 8192) s += String.fromCharCode.apply(null, px.subarray(i, i + 8192));
          frames.push({ t, b: btoa(s) });
          if (frames.length > 600) frames.splice(0, frames.length - 600);
        }
      })();
      return 'ok';
    } catch (e) { return String(e); }
  })()`);
  if (started !== "ok") {
    rec.destroy();
    return { ok: false, detail: `the recorder could not start: ${started}` };
  }
  await sleep(1200);
  const tOpen = Date.now();
  const dial = d.expand();
  await sleep(900);
  const tClose = Date.now();
  d.collapse();
  await sleep(700);
  const tEnd = Date.now();
  const raw = (await rec.webContents.executeJavaScript(`window.__rec.frames.filter((f) => f.t >= ${tOpen - 300})`)) as { t: number; b: string }[];
  void rec.webContents.executeJavaScript(`window.__rec.track && window.__rec.track.stop()`).catch(() => {});
  setTimeout(() => !rec.isDestroyed() && rec.destroy(), 200);
  const frames: Frame[] = raw.map((f) => ({ t: f.t, w: region.width, h: region.height, px: new Uint8Array(Buffer.from(f.b, "base64")) }));
  const before = [...frames].reverse().find((f) => f.t < tOpen);
  if (!before || frames.length < 20) return { ok: false, detail: `too few frames (${frames.length})` };

  mkdirSync(d.out, { recursive: true });
  const local = (r: Rect): Rect => ({ x: r.x - region.x, y: r.y - region.y, width: r.width, height: r.height });
  // Where the closed page's ball lands in the grown window: its old place in the window, at the new window's corner.
  const stray: Point = { x: dial.x + BALL_PAD, y: dial.y + BALL_PAD };
  // Its middle (the logo): clear of the dial's disc and shadow wherever the dial opens.
  const strayRect = local({ x: stray.x + DIAMETER / 4, y: stray.y + DIAMETER / 4, width: DIAMETER / 2, height: DIAMETER / 2 });
  const ballRect = local({ x: ballWin.x + BALL_PAD, y: ballWin.y + BALL_PAD, width: DIAMETER, height: DIAMETER });
  const overlaps = strayRect.x < ballRect.x + ballRect.width && ballRect.x < strayRect.x + strayRect.width && strayRect.y < ballRect.y + ballRect.height && ballRect.y < strayRect.y + strayRect.height;
  const lines: string[] = [];
  const flashes: string[] = [];
  const SAME = 10;
  for (const [i, f] of frames.entries()) {
    const ms = Math.round(f.t - tOpen);
    let verdict = "";
    if (f.t >= tOpen && f.t < tClose) {
      const s = diff(f, before, strayRect);
      verdict = `stray ${s.toFixed(1)}`;
      if (!overlaps && s > SAME) flashes.push(`open +${ms} ms: the ball at the window's corner (${s.toFixed(1)})`), (verdict += " FLASH");
    } else if (f.t >= tClose) {
      const s = diff(f, before, strayRect);
      verdict = `stray ${s.toFixed(1)}`;
      if (!overlaps && s > SAME) flashes.push(`close +${Math.round(f.t - tClose)} ms: the ball at the window's corner (${s.toFixed(1)})`), (verdict += " FLASH");
    }
    lines.push(`${String(i).padStart(3)} ${String(ms).padStart(5)} ms ${verdict}`);
    if (f.t >= tOpen - 50 && f.t < tEnd) writeFileSync(join(d.out, `f${String(i).padStart(3, "0")}_${ms}.png`), png(f));
  }
  writeFileSync(join(d.out, "frames.txt"), lines.join("\n") + "\n");
  const fps = frames.length / ((frames.at(-1)!.t - frames[0]!.t) / 1000);
  const where = `ball ${ballWin.x},${ballWin.y}; dial ${dial.x},${dial.y} ${dial.width}; stray place ${overlaps ? "overlaps the ball (opening not judged)" : "clear of the ball"}`;
  return { ok: flashes.length === 0, detail: `${frames.length} frames (${fps.toFixed(0)}/s); ${where}; ${flashes.length ? `flashes: ${flashes.join("; ")}` : "no flash"}` };
}
