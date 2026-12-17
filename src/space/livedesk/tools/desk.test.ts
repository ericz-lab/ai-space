import { describe, expect, test } from "bun:test";
import { AxError, Cancelled, DESK_ACTIONS } from "../types.ts";
import { deskTool } from "./desk.ts";
import { FakeCtx } from "./testing.ts";

type R = { ok: boolean; code?: string; error?: string; next?: string; action?: string; app?: string; changed?: boolean; hidden?: string[]; check?: string };
const run = async (args: Record<string, unknown>, ctx = new FakeCtx(), deny: string[] = []) => (await deskTool(deny).run(args, ctx)) as R;

// docs/livedesk.md#two-pointers: what the person asks to see changed is done by the system, by request.
describe("desk", () => {
  test("every action reaches the host with its app; the run is background, a screen change, with a screenshot", async () => {
    for (const action of DESK_ACTIONS) {
      const ctx = new FakeCtx();
      const place = "left" as const;
      const r = await run({ action, app: "TextEdit", ...(action === "place" ? { place: "left" } : {}) }, ctx);
      expect(r).toMatchObject({ ok: true, action });
      const want = action === "show_desktop" ? { action } : { action, app: "TextEdit", ...(action === "place" ? { place } : {}) };
      expect(ctx.host.deskCalls).toEqual([want]);
      expect(ctx.modes).toEqual(["background"]);
      expect(ctx.effects).toEqual([]);
      expect(ctx.screenshots).toBe(1);
      expect(ctx.shown.map((s) => s.phase)).toEqual(["start", "done"]);
      // close_window and quit asked the person first; nothing else did.
      expect(ctx.questions.length).toBe(action === "close_window" || action === "quit" ? 1 : 0);
    }
  });

  test("a window named goes to the host by its id; the Operator brings nothing forward unless its task asks to show it", async () => {
    const ctx = new FakeCtx();
    ctx.host.windows[300] = [{ id: 3001, title: "Report draft", frame: [0, 0, 0.5, 0.5], onScreen: false, shown: 0, ax: true }];
    expect(await run({ action: "activate", app: "TextEdit", window: "report" }, ctx)).toMatchObject({ ok: true, action: "activate" });
    expect(ctx.host.deskCalls).toEqual([{ action: "activate", app: "TextEdit", window: 3001 }]);
    const op = new FakeCtx();
    op.host.windows[300] = ctx.host.windows[300];
    op.operatorTask = "in the window Report draft, click Save";
    expect(await run({ action: "activate", app: "TextEdit", window: "report" }, op)).toMatchObject({ ok: false, code: "DECLINED" });
    expect(op.host.deskCalls).toEqual([]);
    // Other window actions are not held back, and a task that asks to see it may bring it forward.
    expect(await run({ action: "minimize", app: "TextEdit", window: "report" }, op)).toMatchObject({ ok: true });
    op.operatorTask = "switch to the Report draft window and click Save";
    expect(await run({ action: "activate", app: "TextEdit", window: "report" }, op)).toMatchObject({ ok: true });
  });

  test("show_desktop names no app and says what it hid; the label is the action alone", async () => {
    const ctx = new FakeCtx();
    const r = await run({ action: "show_desktop" }, ctx);
    expect(r).toMatchObject({ ok: true, changed: true, hidden: ["TextEdit", "Chrome"] });
    expect(r.check).toContain("desk unhide");
    expect(ctx.shown[0]).toMatchObject({ kind: "element", label: "show_desktop" });
  });

  test("no app named: the app in front, by its bundle id, checked against the deny list", async () => {
    const ctx = new FakeCtx();
    expect(await run({ action: "minimize" }, ctx)).toMatchObject({ ok: true, app: "TextEdit" });
    expect(ctx.host.deskCalls).toEqual([{ action: "minimize", app: "com.apple.TextEdit" }]);
    expect(ctx.shown[0]).toMatchObject({ label: "minimize TextEdit" });
    const denied = new FakeCtx();
    denied.host.front = { app: "1Password", bundle: "com.1password.1password", pid: 500 };
    expect(await run({ action: "hide" }, denied, ["com.1password.1password"])).toMatchObject({ ok: false, error: "1Password is off limits; ask the person to do this step" });
    const unknown = new FakeCtx();
    unknown.host.frontFails = true;
    expect(await run({ action: "hide" }, unknown)).toMatchObject({ ok: false, code: "FAILED" });
    expect([...denied.host.deskCalls, ...unknown.host.deskCalls]).toEqual([]);
  });

  test("a denied app named gets nothing", async () => {
    const ctx = new FakeCtx();
    expect(await run({ action: "activate", app: "1Password" }, ctx, ["1password"])).toMatchObject({ ok: false, error: "1Password is off limits; ask the person to do this step" });
    expect(ctx.host.deskCalls).toEqual([]);
  });

  test("close_window and quit only after a yes, asked in the model's words when it gave them", async () => {
    const no = new FakeCtx();
    no.answer = false;
    const r = await run({ action: "quit", app: "TextEdit", question: "要退出文本编辑吗？" }, no);
    expect(r).toMatchObject({ ok: false, code: "DECLINED" });
    expect(no.questions).toEqual(["要退出文本编辑吗？"]);
    expect(no.host.deskCalls).toEqual([]);
    expect(no.shown).toEqual([]);
    const yes = new FakeCtx();
    expect(await run({ action: "close_window" }, yes)).toMatchObject({ ok: true });
    expect(yes.questions).toEqual(["Close TextEdit's front window?"]);
    // An interrupt while the question is open: nothing is done.
    const cut = new FakeCtx();
    cut.confirm = async () => {
      cut.controller.abort();
      return true;
    };
    await expect(run({ action: "quit", app: "TextEdit" }, cut)).rejects.toBeInstanceOf(Cancelled);
    expect(cut.host.deskCalls).toEqual([]);
  });

  test("already so: nothing changed, the claim check is told so", async () => {
    const ctx = new FakeCtx();
    ctx.host.deskResult = () => ({ app: "TextEdit", pid: 300, changed: false });
    const r = await run({ action: "hide", app: "TextEdit" }, ctx);
    expect(r).toMatchObject({ ok: true, changed: false });
    expect(r.check).toContain("already so");
    expect(ctx.effects).toEqual(["none"]);
  });

  test("bad arguments and actions this machine does not offer: nothing is asked of the host", async () => {
    const ctx = new FakeCtx();
    expect(await run({ action: "fly" }, ctx)).toMatchObject({ ok: false });
    expect(await run({ action: "activate" }, ctx)).toMatchObject({ ok: false, error: 'activate needs "app": which app?' });
    expect(await run({ action: "place", app: "TextEdit" }, ctx)).toMatchObject({ ok: false });
    expect(await run({ action: "place", app: "TextEdit", place: "diagonal" }, ctx)).toMatchObject({ ok: false });
    ctx.host.deskActions = [];
    const r = await run({ action: "show_desktop" }, ctx);
    expect(r).toMatchObject({ ok: false, code: "UNSUPPORTED" });
    expect(r.next).toContain("not supported here");
    expect(ctx.host.deskCalls).toEqual([]);
  });

  test("failures say what the host said and never a permission unless it was one", async () => {
    for (const code of ["FAILED", "NOT_FOUND", "TIMEOUT", "UNSUPPORTED"] as const) {
      const ctx = new FakeCtx();
      ctx.host.deskResult = new AxError(code, "macOS did not bring Safari to the front");
      const r = await run({ action: "activate", app: "Safari" }, ctx);
      expect(r).toMatchObject({ ok: false, code, error: "macOS did not bring Safari to the front" });
      expect(r.next).not.toContain("has no Accessibility grant");
      expect(ctx.shown.at(-1)).toMatchObject({ phase: "failed" });
      expect(ctx.screenshots).toBe(1);
    }
    const ctx = new FakeCtx();
    ctx.host.deskResult = new AxError("NO_PERMISSION", "Accessibility is not granted");
    expect((await run({ action: "minimize" }, ctx)).next).toContain("no Accessibility grant");
  });
});
