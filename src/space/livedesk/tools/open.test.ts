import { describe, expect, test } from "bun:test";
import { AxError, Cancelled } from "../types.ts";
import { computerTool, type Timing } from "./computer.ts";
import { type DeskTarget, openAppTool } from "./open.ts";
import { FakeCtx } from "./testing.ts";

const FAST: Timing = { steps: 1, stepMs: 0, pressMs: 0, lineMs: 0, pathMs: 0 };

describe("open_app", () => {
  test("opens the app behind the person's, says what to do next, and makes it computer's target", async () => {
    const ctx = new FakeCtx();
    ctx.host.targetedInput = true;
    ctx.host.front = { app: "Mail", pid: 9 };
    const target: DeskTarget = {};
    const r = await openAppTool([], target).run({ name: "TextEdit" }, ctx);
    expect(r).toMatchObject({ ok: true, app: "TextEdit", launched: false, windows: 1, window: "Untitled" });
    expect(String((r as { next: string }).next)).toContain('ui_snapshot with app "TextEdit"');
    expect(target.current).toEqual({ app: "TextEdit", bundle: "com.apple.TextEdit", pid: 300 });
    expect(ctx.modes).toEqual(["background"]);
    // Found running: nothing launched, so the run changed nothing (the claim check's ledger).
    expect(ctx.effects).toEqual(["none"]);
    expect(ctx.screenshots).toBe(1);
    expect(ctx.shown.map((s) => [s.phase, s.label])).toEqual([
      ["start", "open TextEdit"],
      ["done", "open TextEdit"],
    ]);
    // computer without app now goes to TextEdit, not to Mail in front.
    await computerTool([], FAST, { target }).run({ commands: "key enter" }, ctx);
    expect(new Set(ctx.host.sent.map((i) => i.target?.pid))).toEqual(new Set([300]));
  });

  test("an app with no window: read its menus", async () => {
    const ctx = new FakeCtx();
    ctx.host.apps = [{ app: "TextEdit", pid: 300, launched: true, windows: 0 }];
    const r = await openAppTool([], {}).run({ name: "textedit" }, ctx);
    expect(r).toMatchObject({ ok: true, launched: true, windows: 0 });
    // Launched: the tool's own effect stands.
    expect(ctx.effects).toEqual([]);
    expect(String((r as { next: string }).next)).toContain("no window open");
  });

  test("windows on another desktop: name the window, activate only on the person's ask; a hidden app: unhide first (Chrome said 0 windows, 2026-12-16)", async () => {
    const ctx = new FakeCtx();
    ctx.host.apps = [{ app: "Google Chrome", pid: 724, launched: false, windows: 3, onScreen: 0 }];
    const r = (await openAppTool([], {}).run({ name: "Google Chrome" }, ctx)) as Record<string, unknown>;
    expect(r).toMatchObject({ ok: true, windows: 3, onScreen: 0 });
    expect(String(r.next)).toContain("on another desktop (Space) or minimised, none on this screen: when the task names a window, call open_app again with window");
    expect(String(r.next)).toContain("desk activate only when the person asked to see it");
    ctx.host.apps = [{ app: "Notes", pid: 501, launched: false, windows: 1, onScreen: 0, hidden: true }];
    const h = (await openAppTool([], {}).run({ name: "Notes" }, ctx)) as Record<string, unknown>;
    expect(h).toMatchObject({ hidden: true });
    expect(String(h.next)).toContain('desk with action "unhide"');
  });

  test("a window named: found on another desktop by part of its title, made the target window, said where it is; none matching lists them", async () => {
    const ctx = new FakeCtx();
    ctx.request = 1;
    ctx.host.apps = [{ app: "Google Chrome", pid: 724, launched: false, windows: 2, onScreen: 1 }];
    ctx.host.windows[724] = [
      { id: 1, title: "Inbox", frame: [0, 0, 1, 1], onScreen: true, shown: 1, ax: true, main: true },
      { id: 22350, title: "LD|b17|khello", frame: [0.1, 0.1, 0.5, 0.5], onScreen: false, shown: 0, ax: true },
    ];
    const r = (await openAppTool([], {}).run({ name: "Google Chrome", window: "ld|" }, ctx)) as Record<string, unknown>;
    expect(r).toMatchObject({ ok: true, app: "Google Chrome", window: { title: "LD|b17|khello", inFront: false, where: "on another desktop (Space)" } });
    expect(String(r.next)).toContain("it stays there");
    expect(ctx.windowsSet).toEqual([{ id: 22350, app: "Google Chrome", pid: 724, title: "LD|b17|khello" }]);
    // Nothing was brought forward.
    expect(ctx.host.deskCalls).toEqual([]);
    const miss = (await openAppTool([], {}).run({ name: "Google Chrome", window: "nope" }, ctx)) as Record<string, unknown>;
    expect(miss.ok).toBe(false);
    expect(JSON.stringify(miss)).toContain("Inbox");
  });

  test("denied by name before anything opens, or by the bundle id it turns out to have", async () => {
    const ctx = new FakeCtx();
    const target: DeskTarget = {};
    expect(await openAppTool(["1password"], target).run({ name: "1Password" }, ctx)).toMatchObject({ ok: false, error: "1Password is off limits; ask the person to do this step" });
    expect(ctx.host.opened).toEqual([]);
    expect(await openAppTool(["com.1password.1password"], target).run({ name: "1Password" }, ctx)).toMatchObject({ ok: false });
    expect(target.current).toBeUndefined();
  });

  test("not found, not available, bad arguments, cancelled", async () => {
    const ctx = new FakeCtx();
    const r = await openAppTool([], {}).run({ name: "Nope" }, ctx);
    expect(r).toMatchObject({ ok: false, code: "NOT_FOUND" });
    expect(String((r as { next: string }).next)).toContain("check the app's name");
    expect(ctx.shown.at(-1)).toMatchObject({ phase: "failed" });
    expect(await openAppTool([], {}).run({}, ctx)).toMatchObject({ ok: false, error: '"name" must be a non-empty string' });
    const linux = new FakeCtx();
    linux.host.openApp = async () => {
      throw new AxError("UNSUPPORTED", "not on this system");
    };
    expect(await openAppTool([], {}).run({ name: "gedit" }, linux)).toMatchObject({ ok: false, code: "UNSUPPORTED" });
    const cut = new FakeCtx();
    cut.controller.abort();
    await expect(openAppTool([], {}).run({ name: "TextEdit" }, cut)).rejects.toBeInstanceOf(Cancelled);
  });
});
