import { describe, expect, test } from "bun:test";
import { BUILTIN_DENY_APPS, loadLivedeskConfig } from "./config.ts";
import { livedeskPrompt } from "./prompt.ts";

describe("loadLivedeskConfig", () => {
  test("defaults: off, 2m idle, 30m max, the built-in deny list", () => {
    const { config, warnings } = loadLivedeskConfig({});
    expect(config).toEqual({ enabled: false, model: "", idleMs: 120_000, maxMs: 1_800_000, denyApps: [...BUILTIN_DENY_APPS], viewOnly: false, foreground: false, privateInput: true, borrowPointer: true, briefFront: true, fake: false, operatorModel: "", operator: true, operatorEffort: "", endSilenceMs: 1200, voice: "auto", cascadeModel: "", cascadeVision: true, cascadeSpeak: true, cascadeEffort: "", cascadeLive: true });
    expect(warnings).toEqual([]);
  });

  test("values as set", () => {
    const { config, warnings } = loadLivedeskConfig({ SPACE_LIVEDESK: "1", SPACE_LIVEDESK_MODEL: "gem/gemini-live-2.5-flash", SPACE_LIVEDESK_IDLE: "90s", SPACE_LIVEDESK_MAX: "1h", SPACE_LIVEDESK_DENY_APPS: "Signal, com.tinyspeck.slackmacgap,keychain access", SPACE_LIVEDESK_VIEW_ONLY: "true", SPACE_LIVEDESK_FOREGROUND: "1" });
    expect(warnings).toEqual([]);
    expect(config).toMatchObject({ enabled: true, model: "gem/gemini-live-2.5-flash", idleMs: 90_000, maxMs: 3_600_000, viewOnly: true, foreground: true });
    expect(config.denyApps.slice(-2)).toEqual(["Signal", "com.tinyspeck.slackmacgap"]);
    expect(config.denyApps).toContain("Keychain Access");
    expect(config.denyApps.filter((a) => a.toLowerCase() === "keychain access")).toHaveLength(1);
  });

  test("the end-of-turn pause: 1200 ms by default, 0 for the vendor's, whole ms from 200 to 5000", () => {
    expect(loadLivedeskConfig({ SPACE_LIVEDESK_END_SILENCE_MS: "1500" }).config.endSilenceMs).toBe(1500);
    expect(loadLivedeskConfig({ SPACE_LIVEDESK_END_SILENCE_MS: "0" }).config.endSilenceMs).toBe(0);
    for (const bad of ["100", "9000", "1.5s", "x"]) {
      const { config, warnings } = loadLivedeskConfig({ SPACE_LIVEDESK_END_SILENCE_MS: bad });
      expect(config.endSilenceMs).toBe(1200);
      expect(warnings).toHaveLength(1);
    }
  });

  test("the voice: auto by default, realtime or cascade forced; the cascade's model, pictures, speech and effort", () => {
    const { config, warnings } = loadLivedeskConfig({ SPACE_LIVEDESK_VOICE: "Cascade", SPACE_LIVEDESK_CASCADE_MODEL: "ds/deepseek-chat", SPACE_LIVEDESK_CASCADE_VISION: "0", SPACE_LIVEDESK_CASCADE_SPEAK: "off", SPACE_LIVEDESK_CASCADE_EFFORT: "low", SPACE_LIVEDESK_CASCADE_LIVE: "0" });
    expect(warnings).toEqual([]);
    expect(config).toMatchObject({ voice: "cascade", cascadeModel: "ds/deepseek-chat", cascadeVision: false, cascadeSpeak: false, cascadeEffort: "low", cascadeLive: false });
    expect(loadLivedeskConfig({ SPACE_LIVEDESK_VOICE: "realtime" }).config.voice).toBe("realtime");
    const bad = loadLivedeskConfig({ SPACE_LIVEDESK_VOICE: "phone", SPACE_LIVEDESK_CASCADE_MODEL: "deepseek", SPACE_LIVEDESK_CASCADE_EFFORT: "max" });
    expect(bad.config).toMatchObject({ voice: "auto", cascadeModel: "", cascadeEffort: "" });
    expect(bad.warnings).toHaveLength(3);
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
  test("a drawing: path lines in one call without the Operator, one operate task with it", () => {
    const p = livedeskPrompt({ viewOnly: false, tools: ["computer"] });
    expect(p).toContain("path x1 y1 x2 y2 x3 y3");
    expect(p).toContain("send every stroke of the figure as a path line in ONE call");
    const o = livedeskPrompt({ viewOnly: false, tools: ["operate"] });
    expect(o).toContain("A drawing goes to operate as one task: what to draw, and roughly where and how big");
    // 2026-12-17: app "Whiteboard" for a page inside the client; app is the program that owns the window.
    expect(o).toContain("app set to the program that owns the window (a page in a browser or in AI Space is not an app");
  });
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
    for (const s of ["fresh sharp screenshot, then the action's result", "carry on with the next step yourself", "one short sentence before a batch", "task is done, stop and say so", "fails twice", "not something to retry, stop", "screen: changed or no visible change", "never send it again as it was", "skipped was not run", "refused as a repeat", "in the same turn as its call"]) expect(p).toContain(s);
    // Reading the screen comes back to it in view-only mode too.
    const v = livedeskPrompt({ viewOnly: true, tools: ["ui_snapshot", "screenshot"] });
    expect(v).toContain("When you call ui_snapshot or screenshot, what it returns comes back to you");
    expect(v).not.toContain("next step yourself");
  });

  test("the request's target: input without app goes to the app the request named or brought forward; a window not on screen is named, activated only on the person's ask", () => {
    const p = livedeskPrompt({ viewOnly: false, tools: ["open_app", "computer", "ui_snapshot", "ui_act", "desk"] });
    for (const s of ["it is the request's target until their next request", "A pointer line goes to the window under its point", "a page inside a browser or inside AI Space is not an app", "keys without a click go to the target", "name it (open_app or computer with window", "desk activate only when the person asked to see it", "activate answers changed false only when one of the app's windows already is the front one"]) expect(p).toContain(s);
    const n = livedeskPrompt({ viewOnly: false, tools: ["computer"] });
    expect(n).not.toContain("desk activate");
  });

  test("two pointers: open_app, then the tree, then background computer; never the person's pointer unless allowed", () => {
    const tools = ["open_app", "computer", "ui_snapshot", "ui_act", "screenshot"];
    const p = livedeskPrompt({ viewOnly: false, tools });
    const order = ["call open_app", "Then ui_snapshot with app set", "In other apps, only when the tree does not show what you need"].map((s) => p.indexOf(s));
    expect(order.every((i) => i > 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    for (const s of ["Never open apps through Spotlight", "Never take their pointer or keyboard focus; when a step cannot be done in the background, say so and ask them", "ask them to do the step", "Never repeat a step whose result you have not checked", "an open panel"]) expect(p).toContain(s);
    expect(p).not.toContain("foreground: true");
    const f = livedeskPrompt({ viewOnly: false, tools, foreground: true });
    expect(f).toContain("unless the background cannot do the step");
    expect(f).toContain("computer with foreground: true, which takes the person's pointer, and say so first");
    expect(p).not.toContain("call desk");
  });

  test("a browser: work from the screenshot with computer click and scroll, no ui_snapshot first; the tree only after a click did not take", () => {
    const p = livedeskPrompt({ viewOnly: false, tools: ["open_app", "computer", "ui_snapshot", "ui_act"] });
    for (const s of ["In a browser", "work from the screenshot, with no ui_snapshot first", 'computer click x y "name"', "scroll with computer scroll x y dx dy", "the person's pointer does not move", "A hover does not reach the page", "try ui_snapshot with app set", "before you say you cannot do it", "Never ask the person to click something themself before you tried that"]) expect(p).toContain(s);
    expect(p.indexOf("In a browser")).toBeLessThan(p.indexOf("In other apps, only when the tree does not show what you need"));
    // With computer alone the browser line stays, without the tree's fallback.
    const c = livedeskPrompt({ viewOnly: false, tools: ["computer"] });
    expect(c).toContain("In a browser");
    expect(c).not.toContain("try ui_snapshot");
    // Without computer the page is still in the tree.
    expect(livedeskPrompt({ viewOnly: false, tools: ["ui_snapshot", "ui_act"] })).toContain("the page is in the tree too");
    // A click names what it clicks; the tool climbs the roads itself, the model does not.
    for (const s of ['click x y "name"', "Give the name of what you click", "else to the point", "The tool tries the ways of delivering a line itself"]) expect(c).toContain(s);
    expect(c).not.toContain("the from the result names");
  });

  test("desk: asked-for system actions first, never as keys; failures said as the result says them", () => {
    const tools = ["desk", "open_app", "computer", "ui_snapshot", "ui_act", "screenshot"];
    const p = livedeskPrompt({ viewOnly: false, tools });
    const order = ["call desk with that action", "call open_app", "Then ui_snapshot with app set", "In other apps, only when the tree does not show what you need"].map((s) => p.indexOf(s));
    expect(order.every((i) => i > 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    for (const s of ["go to the desktop, switch to an app", "never sent as keys", "use desk activate", "Never invent a reason for a failure", "unless a result says NO_PERMISSION"]) expect(p).toContain(s);
    // The rule against invented reasons holds without desk too.
    expect(livedeskPrompt({ viewOnly: false, tools: ["computer"] })).toContain("Never invent a reason for a failure");
  });
});
