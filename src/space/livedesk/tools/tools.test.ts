import { describe, expect, test } from "bun:test";
import { AxError, Cancelled } from "../types.ts";
import { confirmTool } from "./confirm.ts";
import { delegateTool, MAX_RESULT } from "./delegate.ts";
import { checkFocus, focusUnknown, isDenied, secureRefusal } from "./guard.ts";
import { buildTools } from "./index.ts";
import { noteTools } from "./note.ts";
import { screenshotTool } from "./screenshot.ts";
import { FakeCtx, FakeHost } from "./testing.ts";

describe("guard", () => {
  test("deny list by name or bundle id, any case", () => {
    expect(isDenied({ app: "System Settings", bundle: "com.apple.systempreferences" }, ["system settings"])).toBe(true);
    expect(isDenied({ app: "X", bundle: "com.apple.keychainaccess" }, [" Com.Apple.KeychainAccess "])).toBe(true);
    expect(isDenied({ app: "Safari", bundle: "com.apple.Safari" }, ["1password", ""])).toBe(false);
  });

  test("focus check: a password field refused, no ax allowed, revoked ax refused, other failures allowed; no snapshot", async () => {
    const h = new FakeHost();
    h.focused = { role: "securetextfield", secure: true };
    expect(await checkFocus(h)).toBe(secureRefusal);
    h.focused = { role: "password text", secure: false };
    expect(await checkFocus(h)).toBe(secureRefusal);
    h.focused = { role: "textfield", secure: false, name: "Title" };
    expect(await checkFocus(h)).toBeNull();
    h.focused = null;
    expect(await checkFocus(h)).toBeNull();
    h.focused = new AxError("NO_PERMISSION", "revoked");
    expect(await checkFocus(h)).toBe(focusUnknown);
    h.focused = new AxError("TIMEOUT", "slow app");
    expect(await checkFocus(h)).toBeNull();
    expect(h.focusedCalls).toBe(6);
    h.ax = false;
    expect(await checkFocus(h)).toBeNull();
    expect(h.focusedCalls).toBe(6);
    expect(h.snapCalls).toEqual([]);
  });
});

describe("note", () => {
  test("grid to fractions; ids numbered or given", async () => {
    const ctx = new FakeCtx();
    const { note, clear } = noteTools();
    expect(await note.run({ text: "Here", x: 250, y: 1000 }, ctx)).toEqual({ ok: true, id: "n1" });
    expect(await note.run({ text: "Corner" }, ctx)).toEqual({ ok: true, id: "n2" });
    expect(await note.run({ text: "Again", x: "500", y: 0, id: "n1" }, ctx)).toEqual({ ok: true, id: "n1" });
    expect(ctx.notes).toEqual([
      { id: "n1", text: "Here", x: 0.25, y: 1 },
      { id: "n2", text: "Corner" },
      { id: "n1", text: "Again", x: 0.5, y: 0 },
    ]);
    expect(await clear.run({}, ctx)).toEqual({ ok: true });
    expect(ctx.cleared).toBe(1);
  });

  test("bad arguments", async () => {
    const ctx = new FakeCtx();
    const { note } = noteTools();
    expect(await note.run({ text: "x", x: 1200, y: 5 }, ctx)).toMatchObject({ ok: false });
    expect(await note.run({ text: "" }, ctx)).toMatchObject({ ok: false });
    expect(await note.run({ text: "x".repeat(501) }, ctx)).toMatchObject({ ok: false });
    expect(ctx.notes).toEqual([]);
  });
});

test("confirm returns the answer and cuts in", async () => {
  const ctx = new FakeCtx();
  ctx.answer = false;
  expect(await confirmTool.run({ question: "Delete it?" }, ctx)).toEqual({ allowed: false });
  expect(ctx.questions).toEqual(["Delete it?"]);
  expect(confirmTool.scheduling).toBe("interrupt");
});

test("screenshot asks for one", async () => {
  const ctx = new FakeCtx();
  await screenshotTool.run({}, ctx);
  expect(ctx.screenshots).toBe(1);
});

describe("delegate", () => {
  test("background, when idle, result cut", async () => {
    const ctx = new FakeCtx();
    const got: [string, AbortSignal][] = [];
    const tool = delegateTool(async (task, signal) => {
      got.push([task, signal]);
      return "y".repeat(5000);
    });
    expect(tool.lane).toBe("background");
    expect(tool.scheduling).toBe("when_idle");
    const r = (await tool.run({ task: "summarise" }, ctx)) as { ok: boolean; result: string; cut: boolean };
    expect(r.result).toHaveLength(MAX_RESULT);
    expect(r.cut).toBe(true);
    expect(got).toEqual([["summarise", ctx.signal]]);
    expect(ctx.notes).toEqual([]);
  });

  test("short results whole; errors as results", async () => {
    const ctx = new FakeCtx();
    expect(await delegateTool(async () => "done").run({ task: "t" }, ctx)).toEqual({ ok: true, result: "done" });
    expect(
      await delegateTool(async () => {
        throw new Error("no runtime");
      }).run({ task: "t" }, ctx),
    ).toEqual({ ok: false, error: "no runtime" });
  });

  test("abort throws Cancelled", async () => {
    const ctx = new FakeCtx();
    const tool = delegateTool(
      (_t, signal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(new Error("aborted")));
        }),
    );
    const p = tool.run({ task: "t" }, ctx);
    ctx.controller.abort();
    await expect(p).rejects.toBeInstanceOf(Cancelled);
  });
});

describe("buildTools", () => {
  const names = (o: Parameters<typeof buildTools>[0]) => buildTools(o).voice.map((t) => t.decl.name);

  test("all tools, view-only, without delegate", () => {
    expect(names({ viewOnly: false, denyApps: [], delegate: async () => "" })).toEqual(["open_app", "computer", "ui_snapshot", "ui_act", "desk", "screenshot", "note", "clear_notes", "confirm", "delegate"]);
    expect(names({ viewOnly: true, denyApps: [] })).toEqual(["ui_snapshot", "screenshot", "note", "clear_notes", "confirm"]);
  });

  test("foreground only when the person allowed it: computer then offers it", () => {
    const computer = (foreground?: boolean) => buildTools({ viewOnly: false, denyApps: [], ...(foreground !== undefined ? { foreground } : {}) }).voice.find((t) => t.decl.name === "computer")!;
    const props = (t: ReturnType<typeof computer>) => Object.keys(t.decl.parameters.properties as object);
    expect(props(computer())).toEqual(["commands", "app", "window", "from", "irreversible"]);
    expect(props(computer(false))).toEqual(["commands", "app", "window", "from", "irreversible"]);
    expect(props(computer(true))).toEqual(["commands", "app", "window", "from", "foreground", "irreversible"]);
    expect(computer().decl.description).not.toContain("foreground: true");
    expect(computer(true).decl.description).toContain("foreground: true uses the real pointer");
  });

  test("operator mode: the voice hands the screen to operate and keeps desk; the Operator gets the tools that act", () => {
    const set = buildTools({ viewOnly: false, denyApps: [], operator: true, delegate: async () => "" });
    expect(set.voice.map((t) => t.decl.name)).toEqual(["operate", "stop_operating", "answer", "desk", "screenshot", "note", "clear_notes", "confirm", "delegate"]);
    expect(set.operator.map((t) => t.decl.name)).toEqual(["open_app", "computer", "ui_snapshot", "ui_act", "desk", "screenshot", "confirm"]);
    // One desk tool, one target: what the voice brought forward is the Operator's target too.
    expect(set.voice.find((t) => t.decl.name === "desk")).toBe(set.operator.find((t) => t.decl.name === "desk")!);
    for (const name of ["operate", "stop_operating"]) expect(set.voice.find((t) => t.decl.name === name)!.lane).toBe("background");
    // View only: nothing acts, so no Operator either.
    expect(buildTools({ viewOnly: true, denyApps: [], operator: true }).voice.map((t) => t.decl.name)).toEqual(["ui_snapshot", "screenshot", "note", "clear_notes", "confirm"]);
  });

  test("every declaration has a description with an example and an object schema", () => {
    for (const t of buildTools({ viewOnly: false, denyApps: [], delegate: async () => "" }).voice) {
      expect(t.decl.description).toContain("Example");
      expect(t.decl.parameters.type).toBe("object");
      expect(t.lane === "background").toBe(t.decl.name === "delegate");
    }
  });
});

describe("scheduling", () => {
  test("what the model goes on from is when_idle; notes silent; confirm interrupts", () => {
    const tools = buildTools({ viewOnly: false, denyApps: [], delegate: async () => "" }).voice;
    const by = Object.fromEntries(tools.map((t) => [t.decl.name, t.scheduling]));
    // A silent result gives the model no turn: it would wait mute for the person to speak (2026-12-15).
    expect(by).toEqual({
      open_app: "when_idle",
      computer: "when_idle",
      ui_snapshot: "when_idle",
      ui_act: "when_idle",
      desk: "when_idle",
      screenshot: "when_idle",
      note: "silent",
      clear_notes: "silent",
      confirm: "interrupt",
      delegate: "when_idle",
    });
  });
});
