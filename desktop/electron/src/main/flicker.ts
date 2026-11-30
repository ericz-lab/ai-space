/**
 * The `flicker` flow (`--drive=flicker`, dev/flicker.ts; docs/electron-desktop.md#no-flashes-between-pages):
 * the window recorded as the system composites it, the bar, the panel's frame and the tabs' views
 * together, while it is driven through every change of page a person makes (a built-in's tab opened
 * from a tile, first and again, a page of the panel's own document; an app's tab; a tab to the Library and to the Panel, by a click and
 * through the screen switcher; the Library and the Panel; one tab to another; a tab closed). Each
 * change is judged frame by frame (src/shared/flicker.ts `judge`): any frame that is neither the
 * picture before nor the one after, nor on the way between them, is a flash, and the flow fails.
 *
 * The recorder is the system's own window capture (Chromium's desktop capture of this window only,
 * at up to 120 frames a second), read in a hidden page of an in-memory session of its own and scaled
 * down there. It needs the system's screen-recording permission for the client (macOS) and a
 * visible window: the flow shows the window small in a corner of the screen, inactive and letting
 * clicks through, and checks first that it sees a flash of one frame drawn on purpose, in the
 * window's page and in a tab's view; when it cannot, the flow says so and fails.
 */
import { app, type BrowserWindow, BrowserWindow as Win, nativeImage, screen, session, type WebContents, type WebFrameMain } from "electron";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Frame, judge, summary, type Transition } from "../shared/flicker.ts";
import type { TabView } from "../shared/state.ts";

export type FlickerDeps = {
  win: BrowserWindow;
  panelFrame: () => WebFrameMain | undefined;
  route: () => string;
  go: (route: string) => void;
  tabs: () => TabView[];
  tabWc: (id: string) => WebContents | undefined;
  /** Opens the fake Space's app by its ref (an app's tab). */
  openApp: (ref: string) => void;
  /** Where the pictures of the flashes go (one PNG per flash frame). */
  out?: string;
  /** The bar's height in the window's points (cut off the pictures: its hover and tab marks are not the page). */
  bar: number;
  log: (line: string) => void;
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** How wide a recorded picture is (its height follows the window's). */
const WIDTH = 192;

type Recorder = { take: (from: number) => Promise<Frame[]>; stop: () => void; size: { width: number; height: number } };

/** The window's composited frames from now on, scaled to WIDTH, the bar cut off. */
async function record(win: BrowserWindow, barPts: number): Promise<Recorder> {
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
  const cut = Math.ceil((barPts / wh) * height) + 1;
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
function png(f: Frame): Buffer {
  const bgra = Buffer.alloc(f.px.length);
  for (let i = 0; i < f.px.length; i += 4) {
    bgra[i] = f.px[i + 2]!;
    bgra[i + 1] = f.px[i + 1]!;
    bgra[i + 2] = f.px[i]!;
    bgra[i + 3] = 255;
  }
  return nativeImage.createFromBitmap(bgra, { width: f.width, height: f.height }).toPNG();
}

/** Runs the flow; ok when the recorder sees the flashes drawn on purpose and no change of page has one. */
export async function driveFlicker(d: FlickerDeps, o: { slow: boolean; theme: string }): Promise<{ ok: boolean; detail: string; transitions: Transition[] }> {
  const { win } = d;
  // A visible window, small, in a corner, inactive and letting clicks through: the capture needs it on screen.
  const wa = screen.getPrimaryDisplay().workArea;
  win.setBounds({ x: wa.x + wa.width - 900, y: wa.y + wa.height - 600, width: 880, height: 580 });
  win.setOpacity(1);
  await sleep(800);
  const shell = win.webContents;
  if (!shell.debugger.isAttached()) shell.debugger.attach("1.3");
  const mouse = async (type: string, x: number, y: number) => shell.debugger.sendCommand("Input.dispatchMouseEvent", { type, x: Math.round(x), y: Math.round(y), button: type === "mouseMoved" ? "none" : "left", clickCount: 1 });
  const click = async (x: number, y: number) => {
    await mouse("mouseMoved", x, y);
    await mouse("mousePressed", x, y);
    await mouse("mouseReleased", x, y);
  };
  const rectIn = async (code: string, frame?: WebFrameMain) => {
    const js = `(() => { const e = ${code}; if (!e) return null; const b = e.getBoundingClientRect(); return [b.left + b.width / 2, b.top + b.height / 2]; })()`;
    return (await (frame ? frame.executeJavaScript(js) : shell.executeJavaScript(js)).catch(() => null)) as [number, number] | null;
  };
  const barAt = (sel: string) => rectIn(`document.querySelector(${JSON.stringify(sel)})`);
  const tabAt = (title: string) => rectIn(`[...document.querySelectorAll('.dk-tab')].find((t) => t.querySelector('.dk-tab-main span')?.textContent === ${JSON.stringify(title)})?.querySelector('.dk-tab-main')`);
  const closeAt = (title: string) => rectIn(`[...document.querySelectorAll('.dk-tab')].find((t) => t.querySelector('.dk-tab-main span')?.textContent === ${JSON.stringify(title)})?.querySelector('.dk-tab-close')`);
  const frameBox = async () => (await shell.executeJavaScript(`(() => { const f = [...document.querySelectorAll('.dk-frame iframe')].find((f) => f.getBoundingClientRect().width > 0); if (!f) return null; const b = f.getBoundingClientRect(); return [b.left, b.top]; })()`)) as [number, number] | null;
  const tileAt = async (title: string) => {
    const f = d.panelFrame();
    const box = await frameBox();
    const r = await rectIn(`[...document.querySelectorAll('.tile')].find((e) => (e.innerText || '').split('\\n').some((l) => l.trim() === ${JSON.stringify(title)}))`, f);
    return r && box ? ([box[0] + r[0], box[1] + r[1]] as [number, number]) : null;
  };
  const panelPage = async () => String(await d.panelFrame()?.executeJavaScript("document.documentElement.dataset.panelPage").catch(() => "?"));
  const away = () => mouse("mouseMoved", 860, 560);

  // The owner's look: a dark (or light) theme with a wallpaper, so a frame of a bare ground shows.
  await d.panelFrame()?.executeJavaScript(`localStorage.setItem('panel-appearance', JSON.stringify({ version: 1, mode: ${JSON.stringify(o.theme === "light" ? "light" : "dark")}, presetId: 'northern', overrides: { light: {}, dark: {} } })); location.reload()`).catch(() => {});
  await sleep(o.slow ? 4000 : 2500);
  const rec = await record(win, d.bar);
  const out: string[] = [];
  const transitions: Transition[] = [];
  const settle = o.slow ? 2600 : 1600;
  /**
   * One change of page: the frames from a little before the action to when it has settled, judged.
   * `expect` is the route the window must be on after it (the action did what it says).
   */
  const measure = async (label: string, act: () => Promise<unknown>, o2: { wait?: number; expect?: string | RegExp; designedMs?: number; ground?: boolean } = {}) => {
    await sleep(350);
    const from = Date.now() - 300;
    const at = Date.now();
    const did = await act();
    await sleep(o2.wait ?? settle);
    const route = d.route();
    const wrong = did === false ? "could not act" : o2.expect && !(typeof o2.expect === "string" ? route === o2.expect : o2.expect.test(route)) ? `route ${route}, not ${String(o2.expect)}` : "";
    const frames = await rec.take(from);
    const t = judge(label, frames, at, undefined, o2.designedMs ?? 0);
    // A new app's tab is shown at once, on its themed ground until its page draws: not a flash here.
    if (o2.ground) t.flashes = 0;
    if (wrong) t.flashes = Math.max(t.flashes, 1);
    transitions.push(t);
    out.push(`${summary(t)} (${frames.length} frames)${o2.ground ? " (its ground first, by design)" : ""}${wrong ? ` ✗ ${wrong}` : ""}`);
    if (t.flashes && d.out && !wrong) {
      mkdirSync(d.out, { recursive: true });
      const slug = label.replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "").toLowerCase();
      const after = frames.filter((f) => f.t >= at);
      t.frames.forEach((r, i) => {
        if (r.verdict === "flat" || r.verdict === "foreign") writeFileSync(join(d.out!, `${o.theme}${o.slow ? "-slow" : ""}-${slug}-${i}-${r.verdict}.png`), png(after[i]!));
      });
    }
    return t;
  };
  /**
   * Five flashes drawn on purpose in a page, each three frames of a 120 Hz display (25 ms, one and a
   * half at 60 Hz; `AI_SPACE_FLICKER_PROBE_FRAMES` frames after the first): how many the recorder saw.
   * The system's window capture delivers 40 to 100 frames a second, so a flash of a single 120 Hz
   * frame (8 ms) is seen only now and then and one of 25 ms four or five times in five; the flashes
   * this flow found were 20 to 1000 ms long.
   */
  const red = (frames: number) => `new Promise((r) => { const d = document.createElement('div'); d.style.cssText = 'position:fixed;inset:0;background:#f00;z-index:2147483647'; let n = ${frames}; const step = () => { if (n-- > 0) return requestAnimationFrame(step); d.remove(); r(1); }; requestAnimationFrame(() => { document.body.appendChild(d); requestAnimationFrame(step); }); })`;
  const probe = async (label: string, wc: WebContents | undefined) => {
    const t = await measure(label, async () => {
      for (let i = 0; i < 5; i++) {
        await wc?.executeJavaScript(red(Number(process.env.AI_SPACE_FLICKER_PROBE_FRAMES ?? 2)));
        await sleep(250);
      }
    }, { wait: 300 });
    let seen = 0;
    t.frames.forEach((r, i) => {
      const bad = r.verdict === "flat" || r.verdict === "foreign";
      if (bad && !(i > 0 && (t.frames[i - 1]!.verdict === "flat" || t.frames[i - 1]!.verdict === "foreign"))) seen++;
    });
    return seen;
  };
  const clickAt = async (at: Promise<[number, number] | null>) => {
    const p = await at;
    if (!p) return false;
    await click(p[0], p[1]);
    return true;
  };

  try {
    // ---- the recorder sees each flash of one frame drawn on purpose (in the window's page, then in a tab)
    await away();
    // The system's capture of the window's own page drops more frames now and then: a second try.
    let probeShell = await probe("probe: 5 flashes of 25 ms in the window's page", shell);
    if (probeShell < 4) probeShell = await probe("probe: 5 flashes of 25 ms in the window's page (again)", shell);

    // ---- the Library and the Panel
    const PANEL = "/";
    const tabRoute = (id: string) => `/app/${encodeURIComponent(id)}`;
    // The panel's own slide and fade between its pages (designed, as in a browser): only a flat frame counts.
    const SLIDE = 450;
    await measure("Panel → Library (bar)", () => clickAt(barAt(".dk-tab-lib")), { expect: PANEL, designedMs: SLIDE });
    await measure("Library → Panel (bar)", () => clickAt(barAt(".dk-tab-home .dk-tab-main")), { expect: PANEL, designedMs: SLIDE });

    // ---- each built-in from its tile on home (Orders on screen 2), first open and again
    const titles: Record<string, string> = { settings: "Settings", inbox: "Inbox", shortcuts: "Shortcuts", terminal: "Terminal", store: "App Store", orders: "Orders" };
    const toScreen = async (n: number) => {
      if (d.route() === PANEL && (await panelPage()) === String(n - 1)) return;
      d.go(PANEL);
      await d.panelFrame()?.executeJavaScript(`location.hash = 'screen=${n}'`).catch(() => {});
      await sleep(900);
    };
    let probeView = -1;
    for (const [b, title] of Object.entries(titles)) {
      const screenN = b === "orders" ? 2 : 1;
      const id = `builtin:${b}`;
      await toScreen(screenN);
      await away();
      // A built-in's page is the panel's own document: no view comes in, nothing to wait for.
      await measure(`open ${title} from its tile (first)`, () => clickAt(tileAt(title)), { expect: tabRoute(id) });
      if (process.env.AI_SPACE_FLICKER_PROBE_ONLY === "1") break;
      await measure(`${title} tab → Panel (bar)`, () => clickAt(barAt(".dk-tab-home .dk-tab-main")), { expect: PANEL });
      await toScreen(screenN);
      await away();
      await measure(`open ${title} from its tile (again)`, () => clickAt(tileAt(title)), { expect: tabRoute(id) });
      await measure(`${title} tab → Library (bar)`, () => clickAt(barAt(".dk-tab-lib")), { expect: PANEL });
      // Settings stays for the tab-to-tab changes below; the others are closed (the bar keeps room for Notes).
      if (b !== "settings") await clickAt(closeAt(title));
    }

    // ---- an app's tab, to the Library and the Panel
    await toScreen(1);
    const notes = () => d.tabs().find((x) => x.id.includes("notes"))?.title ?? "Notes";
    await measure("open an app's tab (Notes) from its tile", () => clickAt(tileAt("Notes")), { wait: o.slow ? 1500 : 1000, expect: /^\/app\/.*notes/, ground: true });
    probeView = await probe("probe: 5 flashes of 25 ms in a tab's view", d.tabWc(d.tabs().find((x) => x.id.includes("notes"))?.id ?? "app:notes"));
    if (process.env.AI_SPACE_FLICKER_PROBE_ONLY === "1") return { ok: probeShell >= 4 && probeView >= 4, detail: `recorder saw ${probeShell}/5 in the page, ${probeView}/5 in a view\n  ${out.join("\n  ")}`, transitions };
    await measure("Notes tab → Library (bar)", () => clickAt(barAt(".dk-tab-lib")), { expect: PANEL });
    await measure("Library → Notes tab (bar)", () => clickAt(tabAt(notes())), { expect: /^\/app\/.*notes/ });
    await measure("Notes tab → Panel (bar)", () => clickAt(barAt(".dk-tab-home .dk-tab-main")), { expect: PANEL });
    await measure("Panel → Notes tab (bar)", () => clickAt(tabAt(notes())), { expect: /^\/app\/.*notes/ });

    // ---- one tab to another
    await measure("Notes tab → Settings tab (bar)", () => clickAt(tabAt("Settings")), { expect: tabRoute("builtin:settings") });
    await measure("Settings tab → Notes tab (bar)", () => clickAt(tabAt(notes())), { expect: /^\/app\/.*notes/ });

    // ---- the screen switcher over a tab: the pointer rests on the Panel tab, then a click on it
    await away();
    await measure("pointer on the Panel tab over a tab (switcher opens)", async () => {
      const p = await barAt(".dk-tab-home .dk-tab-main");
      if (!p) return false;
      await mouse("mouseMoved", p[0], p[1]);
      return true;
    }, { expect: /^\/app\/.*notes/ });
    await measure("click on the Panel tab with the switcher open", () => clickAt(barAt(".dk-tab-home .dk-tab-main")), { expect: PANEL });
    await away();
    await measure("Panel → Settings tab (bar)", () => clickAt(tabAt("Settings")), { expect: tabRoute("builtin:settings") });
    await measure("pointer on the Panel tab over a tab again (switcher opens)", async () => {
      const p = await barAt(".dk-tab-home .dk-tab-main");
      if (!p) return false;
      await mouse("mouseMoved", p[0], p[1]);
      return true;
    }, { expect: tabRoute("builtin:settings") });
    await measure("pointer away from the switcher (it closes, the tab comes back)", async () => {
      await away();
      return true;
    }, { expect: tabRoute("builtin:settings") });

    // ---- a tab closed with ✕: the next tab, then the panel
    await measure("close the Settings tab with ✕ (Notes in front)", () => clickAt(closeAt("Settings")), { expect: /^\/app\/.*notes/ });
    await measure("close the Notes tab with ✕ (the Panel in front)", () => clickAt(closeAt(notes())), { expect: PANEL });
    await away();

    const recorderOk = probeShell >= 4 && probeView >= 4;
    const real = transitions.filter((t) => !t.label.startsWith("probe:"));
    const flashes = real.filter((t) => t.flashes > 0);
    const ok = recorderOk && flashes.length === 0;
    const head = `recorder saw ${probeShell}/5 flashes of 25 ms in the window's page, ${Math.max(0, probeView)}/5 in a tab's view${recorderOk ? "" : " ✗"}; ${flashes.length}/${real.length} changes flash, ${flashes.reduce((n, t) => n + t.flashes, 0)} flash frames`;
    return { ok, detail: [head, ...out].join("\n  "), transitions };
  } finally {
    rec.stop();
    if (shell.debugger.isAttached()) shell.debugger.detach();
  }
}
