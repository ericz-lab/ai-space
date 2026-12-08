import type { DesktopConfig } from "./config.ts";
import type { DesktopPath, Quality } from "./protocol.ts";

/**
 * How much picture a session sends (docs/desktop.md#bitrate): the viewer's quality preset, capped by
 * the host's configuration, sets the size, the frame rate, the ceiling and the starting bitrate; while
 * the session runs, the bitrate moves between a floor and that ceiling by what the acknowledgements
 * show of the path. Both parts are pure; the service wires them to the helper.
 */

export const QUALITIES: Quality[] = ["auto", "sharp", "balanced", "smooth"];

export function qualityOf(raw: unknown): Quality {
  return QUALITIES.includes(raw as Quality) ? (raw as Quality) : "auto";
}

export type RatePlan = { maxWidth: number; fps: number; capKbps: number; startKbps: number };

/**
 * The session's starting point. A channel path starts lower than its ceiling: it may be a LAN or an
 * ocean, and a keyframe at the full rate costs seconds on a slow one; the adaptation finds the rest.
 */
export function plan(quality: Quality, path: DesktopPath, c: Pick<DesktopConfig, "maxWidth" | "fps" | "bitrateKbps">): RatePlan {
  const local = path === "local";
  switch (quality) {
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

/** The bytes sent and not yet acknowledged a session allows: one second of its target, and always a keyframe's worth. */
export const BUDGET_FLOOR_BYTES = 128 * 1024;
export function budgetOf(targetKbps: number): number {
  return Math.max(BUDGET_FLOOR_BYTES, Math.round((targetKbps * 1000) / 8));
}
