/**
 * The `bar-tint` flow (`--drive=bar-tint`, dev/bar-tint.ts; docs/electron-desktop.md#the-bar-follows-the-app):
 * whether the bar changes colour together with the page under it, measured on the window as the
 * system draws it (the recorder of src/main/drive/flicker.ts, the bar kept in the picture). In the fake
 * Space's Todo tab, the page's own light/dark switch is turned (`data-theme` on `<html>`, as the
 * real Todo's button does), at once and with the page's 0.4 s fade; in its Notes tab, the client's
 * theme turns (the page follows `prefers-color-scheme`); then one tab to the other, and the Panel.
 * For each turn it finds, frame by frame, when the page and the bar each reached their new colour
 * and how far the bar was behind (negative: ahead). The flow fails when the two are more than
 * `LAG_MS` apart on any turn, or the bar shows a frame of a colour that is neither the one before,
 * nor the one after, nor on the way between them. */
import { type BrowserWindow, screen, type WebContents } from "electron";
import type { TabView } from "../../shared/state.ts";
import { record } from "./flicker.ts";

export type BarTintDeps = {
  win: BrowserWindow;
  tabs: () => TabView[];
  tabWc: (id: string) => WebContents | undefined;
  openApp: (ref: string) => void;
  /** Puts a route in front: the Panel (`/`) or a tab (`/app/<id>`). */
  go: (route: string) => void;
  /** The client's own theme (Preferences › Appearance). */
  appearance: (mode: "light" | "dark") => Promise<void>;
  log: (line: string) => void;
};

/** The most the bar may be behind the page, or ahead of it: three frames of a 60 Hz display, the capture's own jitter included. */
const LAG_MS = 50;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type RGB = [number, number, number];
/** `wrong`: frames of the bar after the action that are neither its colour before, nor after, nor on the way between (a flash of a wrong colour). */
type Turn = { label: string; pageMs: number; barMs: number; lagMs: number; barFrom: string; barTo: string; pageTo: string; wrong: number };

const hex = (c: RGB) => `#${c.map((v) => Math.round(v).toString(16).padStart(2, "0")).join("")}`;
const dist = (a: RGB, b: RGB) => (Math.abs(a[0] - b[0]) + Math.abs(a[1] - b[1]) + Math.abs(a[2] - b[2])) / 3;

/** The mean colour of a box of a recorded picture, in fractions of its width and height. */
function mean(f: { width: number; height: number; px: Uint8Array }, x0: number, x1: number, y0: number, y1: number): RGB {
  const s: RGB = [0, 0, 0];
  let n = 0;
  for (let y = Math.floor(y0); y < Math.ceil(y1); y++)
    for (let x = Math.floor(x0 * f.width); x < Math.ceil(x1 * f.width); x++) {
      const o = (y * f.width + x) * 4;
      s[0] += f.px[o]!;
      s[1] += f.px[o + 1]!;
      s[2] += f.px[o + 2]!;
      n++;
    }
  return s.map((v) => v / Math.max(1, n)) as RGB;
}

/** When, after `at`, a series of colours reached the one it ends on and stayed (within 6 of 255 a channel). */
function settled(rows: { t: number; c: RGB }[], at: number): number {
  const last = rows[rows.length - 1]!.c;
  let since = rows[rows.length - 1]!.t;
  for (let i = rows.length - 1; i >= 0 && rows[i]!.t >= at; i--) {
    if (dist(rows[i]!.c, last) > 6) break;
    since = rows[i]!.t;
  }
  return Math.max(0, Math.round(since - at));
}

export async function driveBarTint(d: BarTintDeps): Promise<{ ok: boolean; detail: string }> {
  const { win } = d;
  // A visible window, small, in a corner, inactive and letting clicks through: the capture needs it on screen.
  const wa = screen.getPrimaryDisplay().workArea;
  win.setBounds({ x: wa.x + wa.width - 900, y: wa.y + wa.height - 600, width: 880, height: 580 });
  win.setOpacity(1);
  await sleep(800);
  const wh = win.getContentSize()[1]!;
  // The bar is 44 points high; the picture keeps all but its top row.
  const rec = await record(win, 0);
  const H = rec.size.height;
  const barRow = (44 / wh) * (H + 1);
  const turns: Turn[] = [];
  const out: string[] = [];
  /** One turn: what `act` changes, the bar sampled right of the tabs, the page in its empty lower right. */
  const turn = async (label: string, act: () => Promise<unknown>, wait = 1500) => {
    await sleep(400);
    const from = Date.now() - 200;
    const at = Date.now();
    await act();
    await sleep(wait);
    const frames = await rec.take(from);
    if (frames.length < 5) return void out.push(`${label}: only ${frames.length} frames`);
    const bar = frames.map((f) => ({ t: f.t, c: mean(f, 0.62, 0.74, 1, Math.max(2, barRow * 0.6)) }));
    const page = frames.map((f) => ({ t: f.t, c: mean(f, 0.7, 0.95, barRow + (H - barRow) * 0.65, H * 0.95) }));
    const before = bar.filter((r) => r.t < at).pop() ?? bar[0]!;
    const pageMs = settled(page, at);
    const barMs = settled(bar, at);
    const after = bar[bar.length - 1]!.c;
    const wrong = bar.filter((r) => r.t >= at && dist(r.c, before.c) > 12 && dist(r.c, after) > 12 && dist(before.c, r.c) + dist(r.c, after) > dist(before.c, after) + 12).length;
    const t: Turn = { label, pageMs, barMs, lagMs: barMs - pageMs, barFrom: hex(before.c), barTo: hex(after), pageTo: hex(page[page.length - 1]!.c), wrong };
    turns.push(t);
    if (process.env.AI_SPACE_BAR_TINT_FRAMES === "1") out.push(`  frames: ${bar.map((r, i) => `${Math.round(r.t - at)}:${hex(r.c)}/${hex(page[i]!.c)}`).join(" ")}`);
    out.push(`${label}: page ${pageMs} ms, bar ${barMs} ms, bar behind by ${t.lagMs} ms (bar ${t.barFrom} → ${t.barTo}, page → ${t.pageTo}, ${frames.length} frames${wrong ? `, ✗ ${wrong} of a wrong colour` : ""})`);
  };
  try {
    // ---- Todo: its own switch, at once (no fade) and with its fade
    d.openApp("ai-todo");
    await sleep(4000);
    const todo = d.tabs().find((t) => t.id.includes("ai-todo"))?.id;
    const wc = todo ? d.tabWc(todo) : undefined;
    if (!wc) return { ok: false, detail: "no Todo tab" };
    const set = (mode: string) => () => wc.executeJavaScript(`document.documentElement.setAttribute("data-theme", ${JSON.stringify(mode)})`);
    await wc.executeJavaScript(`(() => { const s = document.createElement("style"); s.id = "no-fade"; s.textContent = "body { transition: none !important }"; document.head.appendChild(s); })()`);
    await sleep(600);
    for (let i = 0; i < 3; i++) {
      await turn(`Todo's switch → light, at once (${i + 1})`, set("light"));
      await turn(`Todo's switch → dark, at once (${i + 1})`, set("dark"));
    }
    await wc.executeJavaScript(`document.getElementById("no-fade").remove()`);
    await sleep(800);
    for (let i = 0; i < 2; i++) {
      await turn(`Todo's switch → light, 0.4 s fade (${i + 1})`, set("light"));
      await turn(`Todo's switch → dark, 0.4 s fade (${i + 1})`, set("dark"));
    }
    // ---- Notes: the client's theme, the page following prefers-color-scheme
    d.openApp("notes");
    await sleep(3000);
    for (let i = 0; i < 2; i++) {
      await turn(`client theme → dark, Notes follows (${i + 1})`, () => d.appearance("dark"), 2000);
      await turn(`client theme → light, Notes follows (${i + 1})`, () => d.appearance("light"), 2000);
    }
    // ---- one tab to another, and the Panel: the bar takes the tab's colour as its page shows
    const notes = d.tabs().find((t) => t.id.includes("notes"))?.id;
    const tab = (id: string | undefined) => async () => d.go(`/app/${encodeURIComponent(id ?? "")}`);
    // Todo dark, Notes light: two tabs of clearly different colours.
    await d.appearance("light");
    await wc.executeJavaScript(`document.documentElement.setAttribute("data-theme", "dark")`);
    await sleep(1500);
    for (let i = 0; i < 2; i++) {
      await turn(`Notes tab → Todo tab (${i + 1})`, tab(todo));
      await turn(`Todo tab → Notes tab (${i + 1})`, tab(notes));
    }
    await turn("Notes tab → Panel", async () => d.go("/"));
    await turn("Panel → Todo tab", tab(todo));
  } finally {
    rec.stop();
  }
  const worst = turns.reduce((m, t) => Math.max(m, Math.abs(t.lagMs)), 0);
  const fails = turns.filter((t) => Math.abs(t.lagMs) > LAG_MS || t.wrong > 0 || dist(hexRgb(t.barTo), hexRgb(t.barFrom)) < 10);
  const ok = turns.length > 0 && fails.length === 0;
  d.log(`bar-tint: ${turns.length} turns, worst lag ${worst} ms`);
  return { ok, detail: [`${turns.length} turns, the bar and the page at most ${worst} ms apart (limit ${LAG_MS} ms)${fails.length ? `; ✗ ${fails.map((t) => t.label).join(", ")}` : ""}`, ...out].join("\n  ") };
}

function hexRgb(h: string): RGB {
  return [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16)) as RGB;
}
