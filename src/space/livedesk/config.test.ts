import { describe, expect, test } from "bun:test";
import { BUILTIN_DENY_APPS, loadLivedeskConfig } from "./config.ts";
import { livedeskPrompt } from "./prompt.ts";

describe("loadLivedeskConfig", () => {
  test("defaults: off, 2m idle, 30m max, the built-in deny list", () => {
    const { config, warnings } = loadLivedeskConfig({});
    expect(config).toEqual({ enabled: false, model: "", idleMs: 120_000, maxMs: 1_800_000, denyApps: [...BUILTIN_DENY_APPS], viewOnly: false, fake: false });
    expect(warnings).toEqual([]);
  });

  test("values as set", () => {
    const { config, warnings } = loadLivedeskConfig({ SPACE_LIVEDESK: "1", SPACE_LIVEDESK_MODEL: "gem/gemini-live-2.5-flash", SPACE_LIVEDESK_IDLE: "90s", SPACE_LIVEDESK_MAX: "1h", SPACE_LIVEDESK_DENY_APPS: "Signal, com.tinyspeck.slackmacgap,keychain access", SPACE_LIVEDESK_VIEW_ONLY: "true" });
    expect(warnings).toEqual([]);
    expect(config).toMatchObject({ enabled: true, model: "gem/gemini-live-2.5-flash", idleMs: 90_000, maxMs: 3_600_000, viewOnly: true });
    expect(config.denyApps.slice(-2)).toEqual(["Signal", "com.tinyspeck.slackmacgap"]);
    expect(config.denyApps).toContain("Keychain Access");
    expect(config.denyApps.filter((a) => a.toLowerCase() === "keychain access")).toHaveLength(1);
  });

  test("the dry run turns Live Desk on by itself", () => {
    expect(loadLivedeskConfig({ SPACE_LIVEDESK_FAKE: "1" }).config).toMatchObject({ enabled: true, fake: true });
  });

  test("idle 0 is never; bad values fall back with a warning", () => {
    expect(loadLivedeskConfig({ SPACE_LIVEDESK_IDLE: "0" }).config.idleMs).toBe(0);
    const { config, warnings } = loadLivedeskConfig({ SPACE_LIVEDESK_IDLE: "2s", SPACE_LIVEDESK_MAX: "9h", SPACE_LIVEDESK_MODEL: "just-a-name" });
    expect(config).toMatchObject({ idleMs: 120_000, maxMs: 1_800_000, model: "" });
    expect(warnings).toHaveLength(3);
  });
});

describe("livedeskPrompt", () => {
  test("names only the tools it has and the rules", () => {
    const p = livedeskPrompt({ viewOnly: false, language: "zh", tools: ["computer", "ui_snapshot", "ui_act", "confirm", "note", "delegate"] });
    for (const s of ["ui_snapshot", "0 to 1000", "confirm", "password", "note", "delegate", "(zh)"]) expect(p).toContain(s);
    const v = livedeskPrompt({ viewOnly: true, tools: ["ui_snapshot", "screenshot"] });
    expect(v).toContain("never act");
    expect(v).not.toContain("computer takes");
    expect(v).not.toContain("delegate");
  });

  test("tells the model the loop: results come back, it goes on by itself, says one line per batch, stops", () => {
    const p = livedeskPrompt({ viewOnly: false, tools: ["computer", "ui_snapshot", "ui_act", "screenshot"] });
    for (const s of ["fresh sharp screenshot, then the action's result", "carry on with the next step yourself", "one short sentence before a batch", "task is done, stop and say so", "fails twice", "not something to retry, stop"]) expect(p).toContain(s);
    // Reading the screen comes back to it in view-only mode too.
    const v = livedeskPrompt({ viewOnly: true, tools: ["ui_snapshot", "screenshot"] });
    expect(v).toContain("When you call ui_snapshot or screenshot, what it returns comes back to you");
    expect(v).not.toContain("next step yourself");
  });
});
