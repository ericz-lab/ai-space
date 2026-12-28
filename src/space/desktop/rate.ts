import type { DesktopConfig } from "./config.ts";
import type { DesktopPath, Quality } from "./protocol.ts";

/**
 * How much picture a session sends (docs/desktop.md#bitrate): the viewer's quality preset, capped by
 * the host's configuration, sets the size, the frame rate, the ceiling and the starting bitrate; while
 * the session runs, the bitrate moves between a floor and that ceiling by what the acknowledgements
 * show of the path. Both parts are pure; the service wires them to the helper.
 */

export const QUALITIES: Quality[] = ["auto", "full", "sharp", "balanced", "smooth"];

export function qualityOf(raw: unknown): Quality {
  return QUALITIES.includes(raw as Quality) ? (raw as Quality) : "auto";
}

/**
 * The widest picture `full` sends, whatever the screen: H.264's largest frame at the levels browsers
 * decode (5.1 and 5.2: 36,864 macroblocks) holds 3840 x 2400, and a wider screen (a 5K display) is
 * scaled down to it.
 */
export const FULL_MAX_WIDTH = 3840;
/**
 * The widest picture in pictures mode, whatever the preset: a JPEG of the screen's own pixels can pass
 * a megabyte, the most one message carries across a channel; pictures are for slow paths anyway.
 */
export const PICTURES_MAX_WIDTH = 1920;
/** Frames per second while the viewer's page is hidden (a tab in the background, a minimised window). */
export const HIDDEN_FPS = 2;

export type RatePlan = { maxWidth: number; fps: number; capKbps: number; startKbps: number };

type Limits = Pick<DesktopConfig, "maxWidth" | "fps" | "bitrateKbps"> & Partial<Pick<DesktopConfig, "widthCap">>;

/**
 * The session's starting point. A channel path starts lower than its ceiling: it may be a LAN or an
 * ocean, and a keyframe at the full rate costs seconds on a slow one; the adaptation finds the rest.
 */
export function plan(quality: Quality, path: DesktopPath, c: Limits): RatePlan {
  const local = path === "local";
  switch (quality) {
    case "full": {
      // The screen's own pixels: capped only by a SPACE_DESKTOP_MAX_WIDTH the operator set, and by H.264.
      const cap = c.bitrateKbps;
      return { maxWidth: Math.min(c.widthCap ?? FULL_MAX_WIDTH, FULL_MAX_WIDTH), fps: c.fps, capKbps: cap, startKbps: local ? cap : Math.min(cap, 3000) };
    }
    case "sharp": {
      const cap = c.bitrateKbps;
      return { maxWidth: c.maxWidth, fps: c.fps, capKbps: cap, startKbps: local ? cap : Math.min(cap, 3000) };
    }
    case "balanced": {
      const cap = Math.min(c.bitrateKbps, 3000);
      return { maxWidth: Math.min(c.maxWidth, 1600), fps: c.fps, capKbps: cap, startKbps: Math.min(cap, 1500) };
    }
    case "smooth": {
      const cap = Math.min(c.bitrateKbps, 1200);
      return { maxWidth: Math.min(c.maxWidth, 1280), fps: Math.min(c.fps, 20), capKbps: cap, startKbps: Math.min(cap, 800) };
    }
    default: {
      const cap = c.bitrateKbps;
      return { maxWidth: Math.min(c.maxWidth, 1920), fps: c.fps, capKbps: cap, startKbps: local ? cap : Math.min(cap, 1500) };
    }
  }
}

/**
 * The presets a host offers for a screen `screenWidth` pixels wide (undefined: not known yet). `full`
 * only when it would send more than `sharp`: a screen wider than `sharp`'s width, and a cap that lets
 * more through.
 */
export function qualitiesFor(screenWidth: number | undefined, c: Limits): Quality[] {
  const sharp = plan("sharp", "local", c).maxWidth;
  const full = Math.min(plan("full", "local", c).maxWidth, screenWidth ?? 0);
  return QUALITIES.filter((q) => q !== "full" || full > sharp);
}

/** The adaptation's memory between stats ticks. */
export type RateState = {
  targetKbps: number;
  capKbps: number;
  /** When the target last moved; null = never. */
  lastStepAt: number | null;
  /** Ticks in a row with no hold at all. */
  calm: number;
  /** The lowest smoothed acknowledgement delay seen in this session: the path's own delay with nothing queued. */
  minDelayMs: number | null;
};

export const RATE_FLOOR_KBPS = 300;
const STEP_GAP_MS = 2000;
const CALM_TICKS = 4;
const HELD_TOO_MUCH = 0.25;
const DELAY_FLOOR_MS = 400;

export function rateStart(p: RatePlan): RateState {
  return { targetKbps: p.startKbps, capKbps: p.capKbps, lastStepAt: null, calm: 0, minDelayMs: null };
}

/**
 * One stats tick: `held` is the fraction of the tick the helper was held (the budget was full), `delayMs`
 * the smoothed acknowledgement delay. Down by 30% when the path is queueing (held for a quarter of the
 * tick, or the delay well above the best seen); up by 25% after four ticks without any hold; never
 * more than one step every two seconds.
 */
export function rateStep(st: RateState, tick: { held: number; delayMs: number | null; now: number }): RateState {
  const minDelayMs = tick.delayMs === null ? st.minDelayMs : st.minDelayMs === null ? tick.delayMs : Math.min(st.minDelayMs, tick.delayMs);
  const calm = tick.held > 0 ? 0 : st.calm + 1;
  const next: RateState = { ...st, minDelayMs, calm };
  const canStep = st.lastStepAt === null || tick.now - st.lastStepAt >= STEP_GAP_MS;
  const queued = tick.held > HELD_TOO_MUCH || (tick.delayMs !== null && tick.delayMs > Math.max(DELAY_FLOOR_MS, 3 * (minDelayMs ?? tick.delayMs)));
  if (!canStep) return next;
  let target = st.targetKbps;
  if (queued) target = Math.min(st.capKbps, Math.max(RATE_FLOOR_KBPS, Math.round(st.targetKbps * 0.7)));
  else if (calm >= CALM_TICKS) target = Math.min(st.capKbps, Math.round(st.targetKbps * 1.25));
  if (target === st.targetKbps) return next;
  return { ...next, targetKbps: target, lastStepAt: tick.now, calm: 0 };
}

/** The most of a path's own delay the budget makes up for. */
const BUDGET_DELAY_MAX_MS = 2000;
/**
 * The bytes sent and not yet acknowledged a session allows: one second of its target on top of what the
 * path itself keeps on the way (its lowest delay seen), and always a keyframe's worth. Without the path's
 * share a path with a second of delay is held all the time at a rate it carries well.
 */
export const BUDGET_FLOOR_BYTES = 128 * 1024;
export function budgetOf(targetKbps: number, pathDelayMs: number | null = null): number {
  const seconds = 1 + Math.min(Math.max(0, pathDelayMs ?? 0), BUDGET_DELAY_MAX_MS) / 1000;
  return Math.max(BUDGET_FLOOR_BYTES, Math.round(((targetKbps * 1000) / 8) * seconds));
}
