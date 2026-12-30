import type { ToolCall } from "./types.ts";

/**
 * The program's own evidence of what an action did (docs/livedesk.md#did-the-screen-change): small grey
 * pictures of the screen before and after it, compared here, so the session can say in each result whether
 * the screen changed, wait for it to hold still instead of a fixed time, and refuse a step that already did
 * nothing on the same screen. The model is not asked to judge any of it.
 *
 * The pictures are the helper's own `snap` at `EVIDENCE_WIDTH` (a JPEG), decoded by `Bun.Image` off the
 * JavaScript thread into an uncompressed PNG, whose pixels are read here as luminance. Nothing in this file
 * awaits anything but that decode.
 */

/** The whole feature: off, actions settle as before (no low-rate frame for `SETTLE_MS`) and no result says anything about the screen. */
export const EVIDENCE = true;
/** How wide the evidence pictures are (the helper scales them). A 3456 px wide screen at 480 px: one pixel is about 3.6 points. */
export const EVIDENCE_WIDTH = 480;
/**
 * How wide a target window's own evidence pictures are (docs/livedesk.md#windows-as-targets): twice the
 * screen's, as they are judged whole, with no action point. Measured 2026-12-16 on the test page (whose
 * clicks change only its tab's title): two digits of the tab title changed 31 pixels at 480 px, one digit
 * stayed under `SCREEN_MIN_PX` and the Operator pressed again.
 */
export const EVIDENCE_WINDOW_WIDTH = 960;
/** How often the screen is looked at while it settles. */
export const EVIDENCE_POLL_MS = 80;
/** One evidence picture not here by then is no evidence (the action goes on, the result says nothing of the screen). */
export const EVIDENCE_SNAP_CAP_MS = 500;
/** A second picture right before the action: what differs between the two is animation (a spinner, a video, a clock), left out of the comparison. */
export const EVIDENCE_NOISE_PROBE = true;
/** After this many evidence pictures failed in a row the session stops trying. */
export const EVIDENCE_FAILS_MAX = 3;
/** A pixel changed when its luminance moved more than this (JPEG's own ringing stays below). */
export const PIXEL_NOISE = 24;
/**
 * With no action point (keys, text), the screen changed when at least this many pixels changed anywhere (a
 * clock's digit stays below; the person's pointer moving does not: that reads as a change).
 */
export const SCREEN_MIN_PX = 12;
/** Or this many around the action point (a checkbox ticked, a button turning blue). */
export const REGION_MIN_PX = 3;
/**
 * With an action point, a change elsewhere counts only when it is at least this share of the picture (and
 * `SCREEN_MIN_PX`): 0.1 %, 149 pixels at 480 x 310. In the voice session of 2026-12-16 a scroll that did
 * nothing on an animating page (X) read as changed by 28 pixels elsewhere; on the test page on 2026-12-16 a
 * scroll of an inner box changed 709 (0.48 %), of the page 3643 (2.4 %), a menu or dialog is thousands.
 */
export const ELSEWHERE_MIN_SHARE = 0.001;
/**
 * A scroll moves the content under its point: at least this many pixels around it (of the 51 x 51 there).
 * Measured on 2026-12-16: 405 for an inner box, 431 for the page; a spinner in the corner of the area is
 * masked anyway.
 */
export const SCROLL_REGION_MIN_PX = 40;
/** The area around the action point: this many evidence pixels each way (about 90 points at 480 px on a 1728 point wide screen). */
export const REGION_HALF_PX = 25;
/** Animation is masked in cells of this many pixels, and one cell around each. */
export const MASK_CELL_PX = 8;
/** Two clicks within this on the 0 to 1000 grid are the same click (the repeat guard). */
export const REPEAT_TOLERANCE = 8;
/** The repeat guard looks back this many actions of the request. */
export const REPEAT_LOOKBACK = 6;

/**
 * Settle = changed and then held still (docs/livedesk.md#did-the-screen-change): an action is done when the
 * screen changed from before it and then stayed the same for `quietMs`, or when `limitMs` passed with no
 * change. Per kind of action, the slowest kind of a call decides.
 */
export type SettleKind = "type" | "setValue" | "click" | "key" | "enter" | "app";
export const SETTLE_TABLE: Record<SettleKind, { quietMs: number; limitMs: number }> = {
  type: { quietMs: 150, limitMs: 500 },
  setValue: { quietMs: 150, limitMs: 500 },
  click: { quietMs: 200, limitMs: 700 },
  key: { quietMs: 300, limitMs: 1000 },
  enter: { quietMs: 400, limitMs: 1500 },
  app: { quietMs: 500, limitMs: 2500 },
};

/** A picture as luminance, one byte a pixel, row by row. */
export type Gray = { w: number; h: number; px: Uint8Array };

export class EvidenceError extends Error {}

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

const isPicture = (b: Uint8Array) => (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) || (b.length > 8 && PNG_MAGIC.every((v, i) => b[i] === v));

/**
 * A JPEG (or PNG) as luminance, at `size` when given (stretched to it: the sharp screenshot compared with an
 * evidence picture). Rejects with `EvidenceError` for bytes that are no picture, without a round trip.
 */
export async function decodeGray(bytes: Uint8Array, size?: { w: number; h: number }): Promise<Gray> {
  if (!isPicture(bytes)) throw new EvidenceError("not a JPEG or PNG");
  let img = new Bun.Image(bytes.slice(), { maxPixels: 64_000_000 });
  if (size) img = img.resize(size.w, size.h, { fit: "fill", filter: "box" });
  return grayOfPng(await img.png({ compressionLevel: 0 }).bytes());
}

/** An 8-bit, not interlaced PNG (what `Bun.Image` writes) as luminance. */
export function grayOfPng(png: Uint8Array): Gray {
  if (!PNG_MAGIC.every((v, i) => png[i] === v)) throw new EvidenceError("not a PNG");
  const dv = new DataView(png.buffer, png.byteOffset, png.byteLength);
  let w = 0;
  let h = 0;
  let channels = 0;
  const idat: Uint8Array[] = [];
  for (let o = 8; o + 8 <= png.length; ) {
    const len = dv.getUint32(o);
    const type = String.fromCharCode(png[o + 4]!, png[o + 5]!, png[o + 6]!, png[o + 7]!);
    const data = png.subarray(o + 8, o + 8 + len);
    if (type === "IHDR") {
      w = dv.getUint32(o + 8);
      h = dv.getUint32(o + 12);
      const depth = data[8];
      const color = data[9];
      const interlace = data[12];
      channels = color === 0 ? 1 : color === 2 ? 3 : color === 4 ? 2 : color === 6 ? 4 : 0;
      if (depth !== 8 || !channels || interlace !== 0) throw new EvidenceError(`a PNG this code does not read (depth ${depth}, color ${color}, interlace ${interlace})`);
    } else if (type === "IDAT") idat.push(data);
    else if (type === "IEND") break;
    o += 12 + len;
  }
  if (!w || !h || !idat.length) throw new EvidenceError("a PNG without pixels");
  const z = new Uint8Array(idat.reduce((n, d) => n + d.length, 0));
  let at = 0;
  for (const d of idat) {
    z.set(d, at);
    at += d.length;
  }
  const raw = Bun.inflateSync(z, { windowBits: 15 });
  const stride = w * channels;
  if (raw.length < h * (stride + 1)) throw new EvidenceError("a PNG cut short");
  const px = new Uint8Array(w * h);
  let prev = new Uint8Array(stride);
  let cur = new Uint8Array(stride);
  for (let y = 0; y < h; y++) {
    const row = y * (stride + 1);
    const filter = raw[row]!;
    for (let i = 0; i < stride; i++) {
      const x = raw[row + 1 + i]!;
      const a = i >= channels ? cur[i - channels]! : 0;
      const b = prev[i]!;
      const c = i >= channels ? prev[i - channels]! : 0;
      let v: number;
      switch (filter) {
        case 0:
          v = x;
          break;
        case 1:
          v = x + a;
          break;
        case 2:
          v = x + b;
          break;
        case 3:
          v = x + ((a + b) >> 1);
          break;
        case 4: {
          const p = a + b - c;
          const pa = Math.abs(p - a);
          const pb = Math.abs(p - b);
          const pc = Math.abs(p - c);
          v = x + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c);
          break;
        }
        default:
          throw new EvidenceError(`a PNG row with filter ${filter}`);
      }
      cur[i] = v & 0xff;
    }
    const out = y * w;
    if (channels <= 2) for (let x = 0; x < w; x++) px[out + x] = cur[x * channels]!;
    else for (let x = 0; x < w; x++) px[out + x] = (cur[x * channels]! * 77 + cur[x * channels + 1]! * 150 + cur[x * channels + 2]! * 29) >> 8;
    [prev, cur] = [cur, prev];
  }
  return { w, h, px };
}

/** A box in fractions of the screen: [x0, y0, x1, y1]. */
export type Box = [number, number, number, number];

/**
 * Where the screen keeps changing by itself: the cells of `MASK_CELL_PX` in which `a` and `b` (two pictures a
 * moment apart, before an action) differ, and the cells around them. Undefined when they cannot be compared.
 */
export function noiseMask(a: Gray, b: Gray): Uint8Array | undefined {
  if (a.w !== b.w || a.h !== b.h) return undefined;
  const cw = Math.ceil(a.w / MASK_CELL_PX);
  const ch = Math.ceil(a.h / MASK_CELL_PX);
  const hit = new Uint8Array(cw * ch);
  for (let y = 0; y < a.h; y++)
    for (let x = 0; x < a.w; x++) {
      const i = y * a.w + x;
      if (Math.abs(a.px[i]! - b.px[i]!) > PIXEL_NOISE) hit[Math.floor(y / MASK_CELL_PX) * cw + Math.floor(x / MASK_CELL_PX)] = 1;
    }
  const mask = new Uint8Array(cw * ch);
  let any = false;
  for (let cy = 0; cy < ch; cy++)
    for (let cx = 0; cx < cw; cx++) {
      if (!hit[cy * cw + cx]) continue;
      any = true;
      for (let dy = -1; dy <= 1; dy++)
        for (let dx = -1; dx <= 1; dx++) {
          const x = cx + dx;
          const y = cy + dy;
          if (x >= 0 && y >= 0 && x < cw && y < ch) mask[y * cw + x] = 1;
        }
    }
  return any ? mask : undefined;
}

export type Diff = {
  /** false: the pictures are of different sizes (the display changed): nothing can be said. */
  comparable: boolean;
  changed: boolean;
  /** Pixels that changed, outside the mask and the ignored boxes. */
  px: number;
  /** Of them, around the action point. */
  regionPx: number;
  /** With an action point: whether the change is around it. */
  where?: "around" | "elsewhere";
  /** `px` as a share of the picture (0 to 1). */
  share: number;
};

/**
 * Whether the screen changed from `a` to `b`, leaving out `mask` (noiseMask) and the `ignore` boxes: with
 * an action point `at` (fractions of the screen), `REGION_MIN_PX` changed pixels around it
 * (`SCROLL_REGION_MIN_PX` for a scroll), or `ELSEWHERE_MIN_SHARE` of the picture anywhere; with none,
 * `SCREEN_MIN_PX` anywhere.
 */
export function compare(a: Gray, b: Gray, o: { at?: { x: number; y: number }; mask?: Uint8Array; ignore?: Box[]; scroll?: boolean } = {}): Diff {
  if (a.w !== b.w || a.h !== b.h) return { comparable: false, changed: true, px: 0, regionPx: 0, share: 0 };
  const cw = Math.ceil(a.w / MASK_CELL_PX);
  const boxes = (o.ignore ?? []).map(([x0, y0, x1, y1]) => [Math.floor(x0 * a.w), Math.floor(y0 * a.h), Math.ceil(x1 * a.w), Math.ceil(y1 * a.h)] as const);
  const rx = o.at ? Math.round(o.at.x * a.w) : -1;
  const ry = o.at ? Math.round(o.at.y * a.h) : -1;
  let px = 0;
  let regionPx = 0;
  for (let y = 0; y < a.h; y++) {
    const row = y * a.w;
    const crow = Math.floor(y / MASK_CELL_PX) * cw;
    for (let x = 0; x < a.w; x++) {
      if (Math.abs(a.px[row + x]! - b.px[row + x]!) <= PIXEL_NOISE) continue;
      if (o.mask?.[crow + Math.floor(x / MASK_CELL_PX)]) continue;
      if (boxes.some(([x0, y0, x1, y1]) => x >= x0 && x < x1 && y >= y0 && y < y1)) continue;
      px++;
      if (o.at && Math.abs(x - rx) <= REGION_HALF_PX && Math.abs(y - ry) <= REGION_HALF_PX) regionPx++;
    }
  }
  const around = regionPx >= (o.scroll ? SCROLL_REGION_MIN_PX : REGION_MIN_PX);
  const share = px / (a.w * a.h);
  const elsewhere = px >= SCREEN_MIN_PX && (!o.at || share >= ELSEWHERE_MIN_SHARE);
  const changed = around || elsewhere;
  return { comparable: true, changed, px, regionPx, share, ...(o.at && changed ? { where: around ? "around" : "elsewhere" } : {}) };
}

/** Two masks as one (either may be absent). */
export function unionMask(a?: Uint8Array, b?: Uint8Array): Uint8Array | undefined {
  if (!a || !b || a.length !== b.length) return a ?? b;
  const m = new Uint8Array(a.length);
  for (let i = 0; i < m.length; i++) m[i] = a[i]! | b[i]!;
  return m;
}

/** The real pointer in the foreground sits at the point it clicked: a box the size of an arrow below and right of it is left out. */
export function pointerBox(at: { x: number; y: number }): Box {
  return [at.x - 0.004, at.y - 0.004, at.x + 0.016, at.y + 0.034];
}

// ───────────── settling ─────────────

const POINTER_OPS = new Set(["click", "double", "right", "drag", "path", "scroll"]);

/** How a call should settle (`SETTLE_TABLE`): the slowest kind of what it does. */
export function settleKindOf(call: Pick<ToolCall, "name" | "args">): SettleKind {
  const order: SettleKind[] = ["type", "setValue", "click", "key", "enter", "app"];
  const slowest = (kinds: SettleKind[]) => kinds.reduce((m, k) => (order.indexOf(k) > order.indexOf(m) ? k : m), kinds[0] ?? "click");
  if (call.name === "open_app" || call.name === "desk") return "app";
  if (call.name === "ui_act") {
    const a = call.args.action;
    return a === "setValue" ? "setValue" : a === "confirm" ? "enter" : "click";
  }
  if (call.name === "computer" && typeof call.args.commands === "string") {
    const kinds: SettleKind[] = [];
    for (const line of call.args.commands.split("\n")) {
      const [op, ...args] = line.trim().toLowerCase().split(/\s+/);
      if (!op) continue;
      if (POINTER_OPS.has(op)) kinds.push("click");
      // A typed newline is Enter; `\\\\n` in the line's JSON string is a backslash and an n.
      else if (op === "type" || op === "replace" || op === "clear") kinds.push(line.replaceAll("\\\\", "").includes("\\n") ? "enter" : "type");
      else if (op === "key") kinds.push(args.some((a) => /(^|\+)(enter|return)$/.test(a)) ? "enter" : "key");
    }
    return slowest(kinds);
  }
  return "click";
}

/** A `computer` call whose pointer lines are all scrolls: its change is judged as a scroll's (`SCROLL_REGION_MIN_PX`). */
export function isScrollCall(call: Pick<ToolCall, "name" | "args">): boolean {
  if (call.name !== "computer" || typeof call.args.commands !== "string") return false;
  const ops = call.args.commands.split("\n").map((l) => l.trim().toLowerCase().split(/\s+/)[0] ?? "").filter((op) => POINTER_OPS.has(op));
  return ops.length > 0 && ops.every((op) => op === "scroll");
}

/** A share of the picture in words for the result: "0.48% of the screen". */
export function shareWords(share: number): string {
  const pct = share * 100;
  return `${pct.toFixed(pct >= 10 ? 0 : pct >= 1 ? 1 : 2)}% of the screen`;
}

// ───────────── the repeat guard ─────────────

/** A call as the repeat guard compares it: its name and its arguments as tokens (numbers kept as numbers). */
export type CallKey = { name: string; tokens: (string | number)[] };

/**
 * A call reduced to what makes it the same action: `computer` lines lower-cased with their spaces collapsed
 * (typed text kept exactly), a `ui_act` ref without its snapshot (`@s3:e7` and `@s4:e7` on an unchanged
 * screen are the same element, a new snapshot of the same tree numbers it the same) but with its app.
 */
export function callKey(call: Pick<ToolCall, "name" | "args">, refApp?: (ref: string) => string | undefined): CallKey {
  const tokens: (string | number)[] = [];
  const args = call.args;
  if (call.name === "computer" && typeof args.commands === "string") {
    // Its other arguments as they are: the same click sent again `from` a later rung of the click ladder is another action.
    for (const k of Object.keys(args).sort()) if (k !== "commands") tokens.push(k, k === "app" ? String(args[k]).toLowerCase() : (JSON.stringify(args[k]) ?? ""));
    for (const line of args.commands.split("\n")) {
      const t = line.trim();
      if (!t) continue;
      tokens.push("|");
      for (const m of t.match(/"(?:[^"\\]|\\.)*"?|\S+/g) ?? []) {
        if (m.startsWith('"')) tokens.push(m);
        else if (/^-?\d+(\.\d+)?$/.test(m)) tokens.push(Number(m));
        else tokens.push(m.toLowerCase());
      }
    }
    return { name: call.name, tokens };
  }
  if (call.name === "ui_act" && typeof args.ref === "string") {
    const el = /:([^:]+)$/.exec(args.ref)?.[1] ?? args.ref;
    tokens.push(refApp?.(args.ref)?.toLowerCase() ?? "", el, String(args.action ?? ""), typeof args.value === "string" ? args.value : "");
    return { name: call.name, tokens };
  }
  for (const k of Object.keys(args).sort()) tokens.push(k, JSON.stringify(args[k]) ?? "");
  return { name: call.name, tokens };
}

/** The same action: same name, same tokens, numbers within `REPEAT_TOLERANCE` (on the 0 to 1000 grid). */
export function sameCall(a: CallKey, b: CallKey): boolean {
  if (a.name !== b.name || a.tokens.length !== b.tokens.length) return false;
  return a.tokens.every((t, i) => {
    const u = b.tokens[i];
    return typeof t === "number" && typeof u === "number" ? Math.abs(t - u) <= REPEAT_TOLERANCE : t === u;
  });
}

// ───────────── what the tools proved themselves ─────────────

/** A result that shows its own effect: a `setValue` read back equal, a `desk` action that `changed`. */
export function provedByTool(result: unknown): boolean {
  if (!result || typeof result !== "object" || Array.isArray(result)) return false;
  const r = result as Record<string, unknown>;
  const back = r.readBack;
  if (back && typeof back === "object" && (back as Record<string, unknown>).equals === true) return true;
  return r.changed === true;
}

// ───────────── the words ─────────────

const NO_GUESS = "Do not guess at a reason, and do not tell the person it is a permission problem unless a result says NO_PERMISSION.";

export const SCREEN_CHANGED = "changed";
export const SCREEN_UNCHANGED = "no visible change";

export const WHERE_WORDS = { around: "around the action point", elsewhere: "elsewhere on the screen, not around the action point" } as const;

export function unchangedNote(limitMs: number): string {
  return `Nothing on the screen changed within ${(limitMs / 1000).toFixed(1)} s of this action, so it most likely did not take. Do not send it again as it was: try ui_snapshot and ui_act, or tell the person what is in the way. ${NO_GUESS}`;
}

export const PROVED_NOTE = "nothing visible changed, but the tool's own read-back shows it took";
export const LATE_NOTE = "it changed only after the check's time limit (a slow app), by the sharp screenshot";

export function hiddenNote(app: string): string {
  return `${app} is behind the app in front, so a change in it may not show: read it back with ui_snapshot before you say it took`;
}

/** The answer of a call of a batch whose step before changed nothing visible: not run. */
export const SKIPPED_RESULT = {
  ok: false,
  skipped: true,
  error: "Skipped: the step before changed nothing visible, so this one was planned on a screen that is not there. Look at the new screenshot and decide again.",
};

/** The answer of the same action on a screen that did not change since it last ran: not run. */
export const REPEAT_RESULT = {
  ok: false,
  refused: "repeat",
  error: `Not run: the same action on the same screen was just tried and changed nothing: do something else or tell the person. ${NO_GUESS}`,
};
