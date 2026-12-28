import { describe, expect, test } from "bun:test";
import { BUDGET_FLOOR_BYTES, FULL_MAX_WIDTH, budgetOf, plan, qualitiesFor, qualityOf, rateStart, rateStep, type RateState } from "./rate.ts";

const HOST = { maxWidth: 2560, fps: 30, bitrateKbps: 8000 };

describe("quality presets", () => {
  test("each preset on each path, under the host's limits", () => {
    expect(plan("auto", "local", HOST)).toEqual({ maxWidth: 1920, fps: 30, capKbps: 8000, startKbps: 8000 });
    expect(plan("auto", "channel", HOST)).toEqual({ maxWidth: 1920, fps: 30, capKbps: 8000, startKbps: 1500 });
    expect(plan("sharp", "local", HOST)).toEqual({ maxWidth: 2560, fps: 30, capKbps: 8000, startKbps: 8000 });
    expect(plan("sharp", "channel", HOST)).toEqual({ maxWidth: 2560, fps: 30, capKbps: 8000, startKbps: 3000 });
    expect(plan("balanced", "local", HOST)).toEqual({ maxWidth: 1600, fps: 30, capKbps: 3000, startKbps: 1500 });
    expect(plan("balanced", "channel", HOST)).toEqual({ maxWidth: 1600, fps: 30, capKbps: 3000, startKbps: 1500 });
    expect(plan("smooth", "local", HOST)).toEqual({ maxWidth: 1280, fps: 20, capKbps: 1200, startKbps: 800 });
    expect(plan("smooth", "channel", HOST)).toEqual({ maxWidth: 1280, fps: 20, capKbps: 1200, startKbps: 800 });
  });

  test("a modest host caps every preset", () => {
    const small = { maxWidth: 1024, fps: 15, bitrateKbps: 1000 };
    expect(plan("auto", "channel", small)).toEqual({ maxWidth: 1024, fps: 15, capKbps: 1000, startKbps: 1000 });
    expect(plan("sharp", "channel", small)).toEqual({ maxWidth: 1024, fps: 15, capKbps: 1000, startKbps: 1000 });
    expect(plan("smooth", "local", small)).toEqual({ maxWidth: 1024, fps: 15, capKbps: 1000, startKbps: 800 });
  });

  test("full sends the screen's own pixels unless the operator set a width, and never past H.264's frame", () => {
    const unset = { maxWidth: 1920, widthCap: null, fps: 30, bitrateKbps: 8000 };
    expect(plan("full", "local", unset)).toEqual({ maxWidth: FULL_MAX_WIDTH, fps: 30, capKbps: 8000, startKbps: 8000 });
    expect(plan("full", "channel", unset)).toEqual({ maxWidth: FULL_MAX_WIDTH, fps: 30, capKbps: 8000, startKbps: 3000 });
    expect(plan("full", "local", { ...unset, maxWidth: 2560, widthCap: 2560 }).maxWidth).toBe(2560);
    expect(plan("full", "local", { ...unset, maxWidth: 7680, widthCap: 7680 }).maxWidth).toBe(FULL_MAX_WIDTH);
    // The other presets keep their numbers.
    expect(plan("sharp", "local", unset).maxWidth).toBe(1920);
    expect(plan("auto", "local", unset).maxWidth).toBe(1920);
  });

  test("full is offered only where it sends more than sharp", () => {
    const unset = { maxWidth: 1920, widthCap: null, fps: 30, bitrateKbps: 8000 };
    expect(qualitiesFor(2880, unset)).toEqual(["auto", "full", "sharp", "balanced", "smooth"]);
    expect(qualitiesFor(1920, unset)).toEqual(["auto", "sharp", "balanced", "smooth"]);
    expect(qualitiesFor(undefined, unset)).not.toContain("full");
    expect(qualitiesFor(2880, { ...unset, widthCap: 1920 })).not.toContain("full");
    expect(qualitiesFor(2880, { ...unset, maxWidth: 2560, widthCap: 2560 })).not.toContain("full");
    expect(qualitiesFor(3840, { ...unset, maxWidth: 2560, widthCap: 2560 })).not.toContain("full");
  });

  test("an absent or unknown quality is auto", () => {
    expect(qualityOf("full")).toBe("full");
    expect(qualityOf(undefined)).toBe("auto");
    expect(qualityOf("ultra")).toBe("auto");
    expect(qualityOf("smooth")).toBe("smooth");
  });

  test("the budget is one second of the target, and a keyframe always fits", () => {
    expect(budgetOf(8000)).toBe(1_000_000);
    expect(budgetOf(500)).toBe(BUDGET_FLOOR_BYTES);
    // What a far path keeps on the way comes on top, within bounds.
    expect(budgetOf(8000, 500)).toBe(1_500_000);
    expect(budgetOf(8000, 60_000)).toBe(3_000_000);
  });
});

describe("bitrate adaptation", () => {
  const start = (target = 1500, cap = 8000): RateState => ({ ...rateStart({ maxWidth: 1920, fps: 30, capKbps: cap, startKbps: target }) });
  const run = (st: RateState, ticks: { held: number; delayMs: number | null }[], t0 = 0) =>
    ticks.reduce((acc, t, i) => [...acc, rateStep(acc.at(-1)!, { ...t, now: t0 + (i + 1) * 1000 })], [st]).slice(1);

  test("a hold of more than a quarter of the tick steps down by 30%", () => {
    expect(rateStep(start(), { held: 0.5, delayMs: 100, now: 1000 }).targetKbps).toBe(1050);
    expect(rateStep(start(), { held: 0.25, delayMs: 100, now: 1000 }).targetKbps).toBe(1500);
  });

  test("a delay well above the best seen steps down", () => {
    const [a, b, c] = run(start(), [
      { held: 0, delayMs: 150 },
      { held: 0, delayMs: 400 },
      { held: 0, delayMs: 460 },
    ]);
    expect(a!.minDelayMs).toBe(150);
    // 400 is not above max(400, 3 x 150); 460 is.
    expect(b!.targetKbps).toBe(1500);
    expect(c!.targetKbps).toBe(1050);
    // A far path's own delay is not a queue: 3 x its best.
    const far = run(start(), [
      { held: 0, delayMs: 300 },
      { held: 0, delayMs: 800 },
    ]);
    expect(far.at(-1)!.targetKbps).toBe(1500);
  });

  test("four calm ticks step up by 25%, to the cap at most", () => {
    const ticks = run(start(), Array.from({ length: 4 }, () => ({ held: 0, delayMs: 50 })));
    expect(ticks.map((t) => t.targetKbps)).toEqual([1500, 1500, 1500, 1875]);
    expect(ticks.at(-1)!.calm).toBe(0);
    const near = run(start(7000, 8000), Array.from({ length: 4 }, () => ({ held: 0, delayMs: 50 })));
    expect(near.at(-1)!.targetKbps).toBe(8000);
    const capped = run(start(8000, 8000), Array.from({ length: 8 }, () => ({ held: 0, delayMs: 50 })));
    expect(capped.every((t) => t.targetKbps === 8000 && t.lastStepAt === null)).toBe(true);
  });

  test("any hold resets the calm count", () => {
    const ticks = run(start(), [
      { held: 0, delayMs: 50 },
      { held: 0, delayMs: 50 },
      { held: 0, delayMs: 50 },
      { held: 0.1, delayMs: 50 },
      { held: 0, delayMs: 50 },
    ]);
    expect(ticks.map((t) => t.targetKbps)).toEqual([1500, 1500, 1500, 1500, 1500]);
  });

  test("at most one step every two seconds, never under the floor", () => {
    const ticks = run(start(), Array.from({ length: 12 }, () => ({ held: 1, delayMs: 2000 })));
    expect(ticks.map((t) => t.targetKbps)).toEqual([1050, 1050, 735, 735, 515, 515, 361, 361, 300, 300, 300, 300]);
    // A host whose ceiling is under the floor keeps its ceiling.
    expect(rateStep(start(200, 200), { held: 1, delayMs: 50, now: 1000 }).targetKbps).toBe(200);
  });
});
