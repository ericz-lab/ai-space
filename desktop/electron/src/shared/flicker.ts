/**
 * The frame check behind the `flicker` flow (src/main/drive/flicker.ts, docs/electron-desktop.md#no-flashes-between-pages):
 * a transition recorded as the window's composited frames, each cut to the area under the bar and
 * scaled down to a small RGBA picture, then sorted into what came before, what came after, and
 * anything in between that is neither. No Electron and no DOM here.
 *
 * A flash is a frame after the action whose picture is far from both the picture before it
 * (`prev`, the last frame before the action) and the picture it settles on (`final`), and is not on
 * the way between the two (a cross-fade's frame is, cell by cell, between them):
 * - `flat`: almost one colour (a view's ground before its page painted, a frame of a hidden panel);
 * - `foreign`: anything else (a page without its theme or its wallpaper, half laid out, the panel's
 *   former page shown for a moment).
 *
 * A change that has a designed animation of its own (the panel's 0.28 s slide and fade between the
 * Library and a screen, src/web/styles.css `.screen.from-left`) is judged with `designedMs`: a
 * `foreign` frame within that time is `designed`, not a flash; a flat one still is.
 */

export type Picture = { width: number; height: number; px: Uint8Array };
export type Frame = Picture & { t: number };

export type Verdict = "prev" | "final" | "between" | "flat" | "foreign" | "designed";

export type FrameRow = { t: number; verdict: Verdict; dPrev: number; dFinal: number; flatness: number };

export type Transition = {
  label: string;
  /** When the action started (same clock as the frames). */
  at: number;
  frames: FrameRow[];
  /** Frames that are flashes (`flat` or `foreign`). */
  flashes: number;
  /** How long from the action until the last frame that differed from the final picture. */
  settledMs: number;
  /** Whether anything visible changed at all (prev and final differ). */
  changed: boolean;
};

/** Mean absolute difference per channel (RGB) between two pictures of the same size, 0–255. */
export function distance(a: Picture, b: Picture): number {
  if (a.width !== b.width || a.height !== b.height) return 255;
  let sum = 0;
  const n = a.width * a.height;
  for (let i = 0; i < n; i++) {
    const o = i * 4;
    sum += Math.abs(a.px[o]! - b.px[o]!) + Math.abs(a.px[o + 1]! - b.px[o + 1]!) + Math.abs(a.px[o + 2]! - b.px[o + 2]!);
  }
  return sum / (n * 3);
}

/** The picture's spread around its mean colour (RGB), 0–255: near 0 is one flat colour. */
export function flatness(p: Picture): number {
  const n = p.width * p.height;
  const mean = [0, 0, 0];
  for (let i = 0; i < n; i++) for (let c = 0; c < 3; c++) mean[c]! += p.px[i * 4 + c]!;
  for (let c = 0; c < 3; c++) mean[c]! /= n;
  let dev = 0;
  for (let i = 0; i < n; i++) for (let c = 0; c < 3; c++) dev += Math.abs(p.px[i * 4 + c]! - mean[c]!);
  return dev / (n * 3);
}

/**
 * The share of cells (0–1) that are not between prev and final (with `tol` either side, per
 * channel): 0 for a cross-fade's frame, high for a picture of something else.
 */
export function outside(f: Picture, prev: Picture, final: Picture, tol: number): number {
  const n = f.width * f.height;
  let out = 0;
  for (let i = 0; i < n; i++) {
    for (let c = 0; c < 3; c++) {
      const o = i * 4 + c;
      const lo = Math.min(prev.px[o]!, final.px[o]!) - tol;
      const hi = Math.max(prev.px[o]!, final.px[o]!) + tol;
      if (f.px[o]! < lo || f.px[o]! > hi) {
        out++;
        break;
      }
    }
  }
  return out / n;
}

export type Thresholds = {
  /** A frame this close (mean per channel) to prev or final is that picture. */
  same: number;
  /** A frame this flat (and prev or final is not) is a flat-colour flash. */
  flat: number;
  /** Per-channel slack of the between test, and the share of cells outside it that makes a frame foreign. */
  tol: number;
  share: number;
};

/** Tuned on the fake Space's pages at 160 px across: a 1-frame flat flash is far above, two frames of an idle page far below. */
export const THRESHOLDS: Thresholds = { same: 2.5, flat: 4, tol: 10, share: 0.06 };

/**
 * One transition: `frames` (sorted by time) around an action at `at`. `prev` is the last frame
 * before the action, `final` the last frame recorded; every frame after the action is judged.
 */
export function judge(label: string, frames: Frame[], at: number, th: Thresholds = THRESHOLDS, designedMs = 0): Transition {
  const before = frames.filter((f) => f.t < at);
  const after = frames.filter((f) => f.t >= at);
  const prev = before.at(-1) ?? after[0];
  const final = frames.at(-1);
  if (!prev || !final) return { label, at, frames: [], flashes: 0, settledMs: 0, changed: false };
  const prevFlat = flatness(prev);
  const finalFlat = flatness(final);
  const rows: FrameRow[] = after.map((f) => {
    const dPrev = distance(f, prev);
    const dFinal = distance(f, final);
    const fl = flatness(f);
    let verdict: Verdict;
    if (dPrev <= th.same) verdict = "prev";
    else if (dFinal <= th.same) verdict = "final";
    else if (fl <= th.flat && prevFlat > th.flat && finalFlat > th.flat) verdict = "flat";
    else if (outside(f, prev, final, th.tol) <= th.share) verdict = "between";
    else verdict = f.t - at <= designedMs ? "designed" : "foreign";
    return { t: f.t - at, verdict, dPrev, dFinal, flatness: fl };
  });
  const flashes = rows.filter((r) => r.verdict === "flat" || r.verdict === "foreign").length;
  const lastOff = [...rows].reverse().find((r) => r.verdict !== "final");
  return { label, at, frames: rows, flashes, settledMs: lastOff ? Math.max(0, Math.round(lastOff.t)) : 0, changed: distance(prev, final) > th.same };
}

/** A transition as one line: its frames in order, runs of the same verdict collapsed (`prev×12 flat×3 final×20`). */
export function summary(t: Transition): string {
  const runs: string[] = [];
  let last: Verdict | null = null;
  let n = 0;
  for (const r of t.frames) {
    if (r.verdict === last) n++;
    else {
      if (last) runs.push(`${last}×${n}`);
      last = r.verdict;
      n = 1;
    }
  }
  if (last) runs.push(`${last}×${n}`);
  return `${t.label}: ${t.flashes ? `${t.flashes} flash frame${t.flashes === 1 ? "" : "s"}` : "no flash"} [${runs.join(" ")}] settled ${t.settledMs} ms${t.changed ? "" : " (no change)"}`;
}
