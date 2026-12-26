/**
 * The `flicker` flow (`--drive=flicker`, dev/flicker.ts; docs/electron-desktop.md#no-flashes-between-pages):
 * the window recorded as the system composites it, the bar, the shell's page and the tabs' views
 * together, while it is driven through every change of page a person makes: from one place of the
 * shell to another by the rail (a new conversation, an app, a conversation, All, Inbox, Settings), Back and
 * Forward, an app's own tab opened, left, come back to and closed, one tab to another. Each
 * change is judged frame by frame (src/shared/flicker.ts `judge`): any frame that is neither the
 * picture before nor the one after, nor on the way between them, is a flash, and the flow fails.
 *
 * The recorder is the system's own window capture (Chromium's desktop capture of this window only,
 * at up to 120 frames a second), read in a hidden page of an in-memory session of its own and scaled
 * down there. It needs the system's screen-recording permission for the client (macOS) and an
 * opaque window, which stands beside the displays (src/main/out-of-sight.ts); the flow checks first
 * that it sees a flash of one frame drawn on purpose, in the shell's page and in a tab's view;
 * when it cannot, the flow says so and fails.
 */
import { app, type BrowserWindow, BrowserWindow as Win, nativeImage, session, type WebContents } from "electron";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Frame, judge, summary, type Thresholds, type Transition } from "../../shared/flicker.ts";
import type { Space } from "../spaces.ts";
import { forRecording } from "../out-of-sight.ts";
import { cdpClick, type DriveDeps, type Found, OWN_TAB, shellOf, sleep } from "./helpers.ts";

/** How wide a recorded picture is (its height follows the window's). */
const WIDTH = 192;

type Recorder = { take: (from: number) => Promise<Frame[]>; stop: () => void; size: { width: number; height: number } };

/** The window's composited frames from now on, scaled to WIDTH, but its top row. */
export async function record(win: BrowserWindow): Promise<Recorder> {
  const ses = session.fromPartition("flicker-recorder");
  ses.setPermissionRequestHandler((_wc, _p, cb) => cb(true));
  ses.setPermissionCheckHandler(() => true);
  const rec = new Win({ show: false, width: 200, height: 200, webPreferences: { session: ses, backgroundThrottling: false, sandbox: true, contextIsolation: true } });
  // A secure context for the capture (a data: page is not one): a file of the run's own folder.
  const page = join(app.getPath("userData"), "flicker-recorder.html");
  writeFileSync(page, "<!doctype html><title>recorder</title>");
  await rec.loadFile(page);
  const [ww, wh] = win.getContentSize() as [number, number];
  const height = Math.round((WIDTH * wh) / ww);
  const cut = 1;
  const id = win.getMediaSourceId();
  const started = await rec.webContents.executeJavaScript(`(async () => {
    const W = ${WIDTH}, H = ${height}, CUT = ${cut};
    const frames = [];
    window.__rec = { frames, error: null };
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { mandatory: { chromeMediaSource: 'desktop', chromeMediaSourceId: ${JSON.stringify(id)}, maxWidth: ${ww}, maxHeight: ${wh}, maxFrameRate: 120, minFrameRate: 30 } } });
      const track = stream.getVideoTracks()[0];
      window.__rec.track = track;
      const reader = new MediaStreamTrackProcessor({ track, maxBufferSize: 120 }).readable.getReader();
      let offset = Infinity;
      const cv = new OffscreenCanvas(W, H);
      const g = cv.getContext('2d');
      (async () => {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          // The frame's capture time on the page's clock: the least delay seen between a capture and its read.
          offset = Math.min(offset, performance.timeOrigin + performance.now() - value.timestamp / 1000);
          const t = value.timestamp / 1000 + offset;
          g.drawImage(value, 0, 0, W, H);
          value.close();
          const px = g.getImageData(0, CUT, W, H - CUT).data;
          let s = '';
          for (let i = 0; i < px.length; i += 8192) s += String.fromCharCode.apply(null, px.subarray(i, i + 8192));
          frames.push({ t, b: btoa(s) });
          if (frames.length > 1200) frames.splice(0, frames.length - 1200);
        }
      })();
      return 'ok';
    } catch (e) { window.__rec.error = String(e); return String(e); }
  })()`);
  if (started !== "ok") throw new Error(`the recorder could not start: ${started}`);
  const size = { width: WIDTH, height: height - cut };
  return {
    size,
    async take(from) {
      const raw = (await rec.webContents.executeJavaScript(`window.__rec.frames.filter((f) => f.t >= ${from})`)) as { t: number; b: string }[];
      return raw.map((f) => ({ t: f.t, ...size, px: new Uint8Array(Buffer.from(f.b, "base64")) }));
    },
    stop() {
      void rec.webContents.executeJavaScript(`window.__rec.track && window.__rec.track.stop()`).catch(() => {});
      setTimeout(() => !rec.isDestroyed() && rec.destroy(), 200);
    },
  };
}

/** A recorded picture as a PNG (the recorder's RGBA as the BGRA a native image takes). */
export function png(f: Frame): Buffer {
  const bgra = Buffer.alloc(f.px.length);
  for (let i = 0; i < f.px.length; i += 4) {
    bgra[i] = f.px[i + 2]!;
    bgra[i + 1] = f.px[i + 1]!;
    bgra[i + 2] = f.px[i]!;
    bgra[i + 3] = 255;
  }
  return nativeImage.createFromBitmap(bgra, { width: f.width, height: f.height }).toPNG();
}

/** What a recorded flow is told: whether the Space answers late, the theme, and where the pictures of the flashes go. */
export type FlickerRun = { slow: boolean; theme: string; out?: string };
export type FlickerFound = Found & { transitions: Transition[] };

/**
 * The last tab closed: the client's bar goes once the page says it draws the window's top itself
 * (src/shared/shell-page.ts), so for a few frames the page stands a bar's height off its place.
 */
const TOP_CHANGES_HANDS_MS = 120;

/** For pages of a few lines of text, where an empty moment is a small difference. */
const TEXT: Thresholds = { same: 0.3, flat: 0.15, tol: 12, share: 0.02 };

/** The part of a picture from that point of the window (points) to its end. */
function crop(f: Frame, size: { width: number; height: number }, from: { x: number; y: number }): Frame {
  // The recorder cuts one row off the top.
  const x0 = from.x ? Math.ceil((from.x / size.width) * f.width) + 1 : 0;
  const y0 = Math.ceil((from.y / size.height) * (f.height + 1)) + 1;
  const width = f.width - x0 - 1;
  const height = f.height - y0 - 1;
  const px = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) px.set(f.px.subarray(((y0 + y) * f.width + x0) * 4, ((y0 + y) * f.width + x0 + width) * 4), y * width * 4);
  return { t: f.t, width, height, px };
}

/**
 * Records a window of `size` and judges its changes of page. Only what is right of and below `from`
 * is looked at, the page's own area: beside a menu that stays, an empty page is neither one colour
 * nor far from the pictures before and after.
 */
export async function flickerRecorder(win: BrowserWindow, size: { width: number; height: number }, from: { x: number; y: number }, o: FlickerRun) {
  const rec = await record(win);
  const transitions: Transition[] = [];
  const lines: string[] = [];
  /** When the system took the window for one nobody can see, and drew it late. */
  let unseen = false;
  let now = false;
  win.on("hide", () => (unseen = now = true));
  win.on("show", () => (now = false));
  /** `loads`: the page is not there yet when it is asked for, so its bare ground or its loading mark comes first, by design. */
  const measure = async (label: string, act: () => unknown, how: { wait?: number; there?: () => boolean; loads?: boolean; designedMs?: number } = {}): Promise<Transition> => {
    await sleep(300);
    unseen = now;
    const at = Date.now();
    const did = await act();
    await sleep(how.wait ?? (o.slow ? 1800 : 1100));
    const wrong = did === false ? "could not act" : how.there && !how.there() ? "not there" : "";
    const frames = (await rec.take(at - 250)).map((f) => crop(f, size, from));
    const t = judge(label, frames, at, TEXT, how.designedMs);
    if (how.loads) t.flashes = t.frames.filter((r) => r.verdict === "foreign").length;
    if (wrong) t.flashes = Math.max(t.flashes, 1);
    transitions.push(t);
    lines.push(`${summary(t)} (${frames.length} frames)${how.loads ? " (it loads: an empty page first is by design)" : ""}${wrong ? ` ✗ ${wrong}` : ""}${unseen ? " (the window was out of sight)" : ""}`);
    const after = frames.filter((f) => f.t >= at);
    const slug = `${o.theme}${o.slow ? "-slow" : ""}-${label.replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "").toLowerCase()}`;
    if (o.out && t.flashes)
      t.frames.forEach((r, i) => {
        if (r.verdict !== "foreign" && (r.verdict !== "flat" || how.loads)) return;
        mkdirSync(o.out!, { recursive: true });
        writeFileSync(join(o.out!, `${slug}-${i}-${r.verdict}.png`), png(after[i]!));
      });
    return t;
  };
  return { measure, transitions, lines, stop: rec.stop };
}

/** Wide enough for the rail: a narrower window has the phone's layout. */
export const SIZE = { width: 1100, height: 640 };

/** Runs the flow; ok when the recorder sees the flashes drawn on purpose and no change of page has one. */
export async function driveFlicker(d: DriveDeps, sp: Space, o: FlickerRun): Promise<FlickerFound> {
  const shell = shellOf(d, sp);
  const win = d.win()!;
  await forRecording(win, SIZE);
  await sleep(800);
  const page = shell.page();
  if (!page) return { ok: false, detail: "no shell", transitions: [] };
  const route = () => d.hub.get().route;
  const there = (h: string | RegExp) => () => route() === "/" && (typeof h === "string" ? shell.hash() === h : h.test(shell.hash()));
  const inTab = (ref: string) => () => route() === `/app/${encodeURIComponent(`app:${ref}`)}`;
  const click = (sel: string) => () => cdpClick(page, sel);
  const bar = (tab: "home" | "Notes" | "Ledger", part = "main") => () => cdpClick(win.webContents, `.dk-tabs ${tab === "home" ? ".dk-tab-home" : `.dk-tab[title^="${tab}"]`} .dk-tab-${part}`);
  // Right of the rail, under the shell's head and, with tabs beside it, the bar over that.
  const head = (await shell.js("(() => { const r = document.querySelector('.sh-sheet').getBoundingClientRect(); return { x: r.x }; })()")) as { x: number };
  const { measure, transitions, lines, stop } = await flickerRecorder(win, SIZE, { x: head.x, y: 100 }, o);
  /**
   * Five flashes drawn on purpose in a page, each three frames of a 120 Hz display (25 ms, one and a
   * half at 60 Hz): how many the recorder saw. The system's window capture delivers 40 to 100 frames
   * a second, so a flash of a single 120 Hz frame (8 ms) is seen only now and then and one of 25 ms
   * four or five times in five; the flashes this flow found were 20 to 1000 ms long.
   */
  const red = "new Promise((r) => { const d = document.createElement('div'); d.style.cssText = 'position:fixed;inset:0;background:#f00;z-index:2147483647'; let n = 2; const step = () => { if (n-- > 0) return requestAnimationFrame(step); d.remove(); r(1); }; requestAnimationFrame(() => { document.body.appendChild(d); requestAnimationFrame(step); }); })";
  const probe = async (where: string, wc: WebContents | undefined) => {
    const look = async (again: string) => {
      const t = await measure(`probe: 5 flashes of 25 ms in ${where}${again}`, async () => {
        for (let i = 0; i < 5; i++) {
          await wc?.executeJavaScript(red);
          await sleep(250);
        }
      }, { wait: 300 });
      const bad = t.frames.map((r) => r.verdict === "flat" || r.verdict === "foreign");
      return bad.filter((b, i) => b && !bad[i - 1]).length;
    };
    // The system's capture drops more frames now and then: a second try.
    const seen = await look("");
    return seen >= 4 ? seen : look(" (again)");
  };

  try {
    const inShell = await probe("the shell's page", page);
    const pin = (ref: string) => click(`.sh-rail .sh-row-main[href="#/app/${ref}"]`);
    const talk = click('.sh-rail .sh-row-main[href="#/talk/sess-r1"]');
    const foot = (to: string) => click(`.sh-rail .sh-foot-item[href="#/${to}"]`);
    // ---- one place of the shell to another: loading at first, there at once when it is opened again
    for (const round of ["first", "again"]) {
      const loads = round === "first";
      await measure(`New → Notes (${round})`, pin("notes"), { there: there("/app/notes"), loads });
      await measure(`Notes → a conversation (${round})`, talk, { there: there("/talk/sess-r1"), loads });
      await measure(`a conversation → All (${round})`, foot("all"), { there: there("/all"), loads });
      await measure(`All → Inbox (${round})`, foot("inbox"), { there: there("/inbox"), loads });
      await measure(`Inbox → Settings (${round})`, foot("settings"), { there: there(/^\/settings/), loads });
      await measure(`Settings → Terminal (menu, ${round})`, () => d.runCommand("terminal"), { there: there("/tool/terminal"), loads });
      await measure(`Terminal → New (${round})`, click(".sh-rail .sh-new"), { there: there(/^(?:\/(?:\?.*)?)?$/), loads });
    }
    await measure("New → Terminal (Back)", () => d.runCommand("previous-page"), { there: there("/tool/terminal") });
    await measure("Terminal → New (Forward)", () => d.runCommand("next-page"), { there: there(/^(?:\/(?:\?.*)?)?$/) });

    // ---- an app's own tab beside the shell
    await shell.app("notes");
    await measure("Notes' own tab opens", click(OWN_TAB), { there: inTab("notes"), loads: true });
    const inView = await probe("a tab's view", d.views.tab(sp.conn.id, "app:notes")?.view.webContents);
    await measure("Notes' tab → the Space (bar)", bar("home"), { there: there("/app/notes") });
    await measure("the Space → Notes' tab (bar)", bar("Notes"), { there: inTab("notes") });
    d.go("/");
    await shell.ownTab("ledger");
    await measure("Ledger's tab → Notes' tab (bar)", bar("Notes"), { there: inTab("notes") });
    await measure("Notes' tab → Ledger's tab (bar)", bar("Ledger"), { there: inTab("ledger") });
    await measure("Ledger's tab closed with ✕ (Notes' in front)", bar("Ledger", "close"), { there: inTab("notes") });
    await measure("Notes' tab closed with ✕ (the Space in front)", bar("Notes", "close"), { there: there("/app/ledger"), designedMs: TOP_CHANGES_HANDS_MS });

    const saw = inShell >= 4 && inView >= 4;
    const real = transitions.filter((t) => !t.label.startsWith("probe:"));
    const flashes = real.filter((t) => t.flashes > 0);
    const still = real.filter((t) => !t.changed);
    const first = `recorder saw ${inShell}/5 flashes of 25 ms in the shell's page, ${inView}/5 in a tab's view${saw ? "" : " ✗"}; ${flashes.length}/${real.length} changes flash${still.length ? `; nothing changed: ${still.map((t) => t.label).join(", ")} ✗` : ""}`;
    return { ok: saw && !flashes.length && !still.length, detail: [first, ...lines].join("\n  "), transitions };
  } finally {
    stop();
  }
}
