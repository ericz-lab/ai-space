import { describe, expect, test } from "bun:test";
import { AxError, type AxSnapshot } from "../types.ts";
import { FakeCtx } from "./testing.ts";
import { READ_ONLY, snapshotText, uiTools, WEB_MAX_NODES } from "./ui.ts";

const SNAP: AxSnapshot = {
  id: "s3",
  app: "TextEdit",
  window: "Untitled",
  complete: false,
  refCount: 3,
  tree: {
    role: "AXWindow",
    name: "Untitled",
    children: [
      {
        role: "AXToolbar",
        children: [
          { role: "AXButton", name: "Save", ref: "@s3:e1", actions: ["press"], box: [0.1, 0.2, 0.1, 0.04] },
          { role: "AXButton", name: "Print", ref: "@s3:e2", actions: ["press"], enabled: false },
        ],
      },
      { role: "AXTextField", name: "Search", value: "cats\nand dogs", ref: "@s3:e3", actions: ["focus", "setValue"], focused: true },
      { role: "AXSecureTextField", name: "Password", value: "hunter2", ref: "@s3:e4", actions: ["setValue"] },
      { role: "AXGroup", name: "Rows", ref: "@s3:e5" },
    ],
  },
};

describe("snapshotText", () => {
  test("one node a line, indented, with refs, actions, value and state", () => {
    expect(snapshotText(SNAP)).toBe(
      [
        'app "TextEdit", window "Untitled", snapshot s3, 3 refs',
        'window "Untitled"',
        "  toolbar",
        '    button "Save" @s3:e1 [press]',
        '    button "Print" @s3:e2 [press] (disabled)',
        '  textField "Search" @s3:e3 [focus,setValue] = "cats and dogs" (focused)',
        '  secureTextField "Password" @s3:e4 [setValue]',
        '  group "Rows" @s3:e5',
        "(cut: complete: false. A ref with no [actions] marks a part whose children were left out: call ui_snapshot with root=<ref> of the part you need.)",
      ].join("\n"),
    );
  });

  test("a complete snapshot says nothing about cutting; AT-SPI roles stay", () => {
    const t = snapshotText({ id: "s1", app: "gedit", complete: true, refCount: 0, tree: { role: "push button", name: "x".repeat(100) } });
    expect(t).not.toContain("cut");
    expect(t.split("\n")[1]).toBe(`push button "${"x".repeat(79)}…"`);
  });
});

describe("ui_snapshot", () => {
  test("returns the text and passes app and root on", async () => {
    const ctx = new FakeCtx();
    ctx.host.snap = SNAP;
    const { snapshot } = uiTools([]);
    const r = await snapshot.run({ app: "TextEdit", root: "@s2:e5" }, ctx);
    expect(r).toEqual({ ok: true, read: READ_ONLY, complete: false, tree: snapshotText(SNAP) });
    // A read: it says so, and the session counts it as no change (its declared effect).
    expect(snapshot.effect).toBe("none");
    expect(ctx.host.snapCalls).toEqual([{ app: "TextEdit", root: "@s2:e5", interactive: true }]);
  });

  test("a window named: that window's tree, even on another desktop; it becomes the request's target window", async () => {
    const ctx = new FakeCtx();
    ctx.request = 1;
    ctx.host.snap = { ...SNAP, pid: 300 };
    ctx.host.windows[300] = [
      { id: 3000, title: "Untitled", frame: [0, 0, 1, 1], onScreen: true, shown: 1, ax: true, main: true },
      { id: 3001, title: "Report draft", frame: [0, 0, 0.5, 0.5], onScreen: false, shown: 0, ax: true },
    ];
    const { snapshot } = uiTools([]);
    expect(await snapshot.run({ app: "TextEdit", window: "report" }, ctx)).toMatchObject({ ok: true });
    expect(ctx.host.snapCalls).toEqual([{ app: "TextEdit", window: 3001, interactive: true }]);
    expect(ctx.windowsSet).toEqual([{ id: 3001, app: "TextEdit", pid: 300, title: "Report draft" }]);
    // The next snapshot of that app, in the same request, is of that window again.
    await snapshot.run({ app: "TextEdit" }, ctx);
    expect(ctx.host.snapCalls[1]).toEqual({ app: "TextEdit", window: 3001, interactive: true });
    const miss = (await snapshot.run({ app: "TextEdit", window: "nope" }, ctx)) as Record<string, unknown>;
    expect(miss.ok).toBe(false);
    expect(JSON.stringify(miss)).toContain("Report draft");
  });

  test("a denied app's tree is not read", async () => {
    const ctx = new FakeCtx();
    const { snapshot } = uiTools(["Keychain Access"]);
    expect(await snapshot.run({ app: "keychain access" }, ctx)).toMatchObject({ ok: false, error: "keychain access is off limits; ask the person to do this step" });
    ctx.host.front = { app: "Keychain Access" };
    expect(await snapshot.run({}, ctx)).toMatchObject({ ok: false });
    expect(ctx.host.snapCalls).toEqual([]);
  });

  test("no accessibility: says to use the screenshot", async () => {
    const ctx = new FakeCtx();
    ctx.host.ax = false;
    expect(await uiTools([]).snapshot.run({}, ctx)).toMatchObject({ ok: false, next: "use screenshot and computer instead" });
  });
});

describe("ui_act", () => {
  test("a ref with no actions (a cut part) is only for root", async () => {
    const ctx = new FakeCtx();
    ctx.host.snap = SNAP;
    const { snapshot, act } = uiTools([]);
    await snapshot.run({}, ctx);
    expect(await act.run({ ref: "@s3:e5", action: "press" }, ctx)).toMatchObject({ ok: false, code: "UNSUPPORTED", next: expect.stringContaining("root") });
    expect(ctx.host.acts).toEqual([]);
  });

  test("acts, shows the node's box, wants a screenshot", async () => {
    const ctx = new FakeCtx();
    ctx.host.snap = SNAP;
    const { snapshot, act } = uiTools([]);
    await snapshot.run({}, ctx);
    expect(await act.run({ ref: "@s3:e1", action: "press" }, ctx)).toMatchObject({ ok: true, check: expect.stringContaining("sharp screenshot") });
    expect(act.effect).toBe("screen");
    expect(ctx.effects).toEqual([]);
    expect(ctx.host.acts).toEqual([{ ref: "@s3:e1", action: "press" }]);
    expect(ctx.shown[0]).toEqual({ phase: "start", kind: "element", label: "press Save", at: { x: 0.15000000000000002, y: 0.22 }, box: { x: 0.1, y: 0.2, w: 0.1, h: 0.04 } });
    expect(ctx.screenshots).toBe(1);
  });

  test("STALE_REF tells the model to snapshot again", async () => {
    const ctx = new FakeCtx();
    ctx.host.actError = new AxError("STALE_REF", "gone");
    const r = await uiTools([]).act.run({ ref: "@s1:e9", action: "press" }, ctx);
    expect(r).toMatchObject({ ok: false, code: "STALE_REF", error: "gone" });
    expect(String((r as { next: string }).next)).toContain("call ui_snapshot again");
    expect(ctx.shown.at(-1)).toMatchObject({ phase: "failed" });
  });

  test("UNSUPPORTED gives the element's grid point for computer", async () => {
    const ctx = new FakeCtx();
    ctx.host.snap = SNAP;
    const { snapshot, act } = uiTools([]);
    await snapshot.run({}, ctx);
    ctx.host.actError = new AxError("UNSUPPORTED", "no AXShowMenu");
    const r = await act.run({ ref: "@s3:e1", action: "showMenu" }, ctx);
    expect(r).toMatchObject({ ok: false, code: "UNSUPPORTED", at: [150, 220] });
    expect(String((r as { next: string }).next)).toContain("computer");
  });

  test("setValue into a password field is refused", async () => {
    const ctx = new FakeCtx();
    ctx.host.snap = SNAP;
    const { snapshot, act } = uiTools([]);
    await snapshot.run({}, ctx);
    const r = await act.run({ ref: "@s3:e4", action: "setValue", value: "hunter2" }, ctx);
    expect(r).toMatchObject({ ok: false });
    expect(String((r as { error: string }).error)).toContain("password field");
    expect(ctx.host.acts).toEqual([]);
  });

  test("a denied app in front gets no action", async () => {
    const ctx = new FakeCtx();
    ctx.host.front = { app: "Passwords", bundle: "com.apple.Passwords" };
    expect(await uiTools(["com.apple.passwords"]).act.run({ ref: "@s1:e1", action: "press" }, ctx)).toMatchObject({ ok: false, error: "Passwords is off limits; ask the person to do this step" });
    expect(ctx.host.acts).toEqual([]);
  });

  test("a ref of an app behind the person's acts in the background, whatever app is in front", async () => {
    const ctx = new FakeCtx();
    ctx.host.snap = SNAP;
    const { snapshot, act } = uiTools(["com.apple.passwords"]);
    await snapshot.run({ app: "TextEdit" }, ctx);
    // The person moved on to another app; the ref is TextEdit's, so TextEdit is what the deny list is asked about.
    ctx.host.front = { app: "Passwords", bundle: "com.apple.Passwords" };
    expect(await act.run({ ref: "@s3:e1", action: "press" }, ctx)).toMatchObject({ ok: true });
    expect(ctx.modes).toEqual(["background"]);
    // select, confirm and raise are actions of the one list.
    expect(await act.run({ ref: "@s3:e3", action: "confirm" }, ctx)).toEqual({ ok: true });
    expect(await act.run({ ref: "@s3:e1", action: "raise" }, ctx)).toMatchObject({ ok: true, changed: expect.stringContaining("nothing") });
    expect(await act.run({ ref: "@s3:e1", action: "select" }, ctx)).toEqual({ ok: true });
    expect(ctx.host.acts.map((a) => a.action)).toEqual(["press", "confirm", "raise", "select"]);
  });

  test("setValue says what was read back: equal, different, or nothing to read; focus changes nothing", async () => {
    const ctx = new FakeCtx();
    ctx.host.snap = SNAP;
    const { snapshot, act } = uiTools([]);
    await snapshot.run({}, ctx);
    ctx.host.acted = { readBack: { length: 5, equals: true } };
    const same = await act.run({ ref: "@s3:e3", action: "setValue", value: "hello" }, ctx);
    expect(same).toMatchObject({ ok: true, readBack: { length: 5, equals: true }, check: expect.stringContaining("exactly the text you set (5 characters)") });
    ctx.host.acted = { readBack: { length: 40, equals: false } };
    const other = await act.run({ ref: "@s3:e3", action: "setValue", value: "hello" }, ctx);
    expect(other).toMatchObject({ ok: true, readBack: { length: 40, equals: false }, check: expect.stringContaining("not exactly the 5 you set") });
    // Never the text itself.
    expect(JSON.stringify(other)).not.toContain("hello");
    ctx.host.acted = undefined;
    expect(await act.run({ ref: "@s3:e3", action: "setValue", value: "hello" }, ctx)).toMatchObject({ ok: true, check: expect.stringContaining("could not be read back") });
    expect(ctx.effects).toEqual([]);
    await act.run({ ref: "@s3:e3", action: "focus" }, ctx);
    expect(ctx.effects).toEqual(["none"]);
  });

  test("bad arguments", async () => {
    const ctx = new FakeCtx();
    const { act } = uiTools([]);
    expect(await act.run({ ref: "@s1:e1", action: "click" }, ctx)).toMatchObject({ ok: false });
    expect(await act.run({ ref: "@s1:e1", action: "setValue" }, ctx)).toMatchObject({ ok: false, error: 'setValue needs "value"' });
    expect(await act.run({ action: "press" }, ctx)).toMatchObject({ ok: false });
    expect(ctx.host.acts).toEqual([]);
  });

  test("only the last four snapshots' nodes are kept", async () => {
    const ctx = new FakeCtx();
    const { snapshot, act } = uiTools([]);
    for (let i = 1; i <= 5; i++) {
      ctx.host.snap = { id: `s${i}`, app: "A", complete: true, refCount: 1, tree: { role: "AXButton", name: `B${i}`, ref: `@s${i}:e1`, actions: ["press"] } };
      await snapshot.run({}, ctx);
    }
    await act.run({ ref: "@s1:e1", action: "press" }, ctx);
    await act.run({ ref: "@s2:e1", action: "press" }, ctx);
    expect(ctx.shown.filter((s) => s.phase === "start").map((s) => s.label)).toEqual(["press", "press B2"]);
  });

  test("a page's element in a browser: press and showMenu click its centre down the ladder, not by accessibility", async () => {
    const page: AxSnapshot = {
      id: "s7",
      app: "Google Chrome",
      pid: 400,
      complete: false,
      refCount: 2,
      tree: { role: "AXWindow", children: [{ role: "AXLink", name: "Show 70 posts", ref: "@s7:e1", actions: ["press"], box: [0.4, 0.2, 0.2, 0.04], web: true }, { role: "AXTextField", name: "Search", ref: "@s7:e2", actions: ["setValue"], web: true }] },
    };
    const ctx = new FakeCtx();
    ctx.host.targetedInput = true;
    ctx.host.snap = page;
    ctx.host.windowAtFn = () => ({ window: 4000, pid: 400, app: "Google Chrome" });
    ctx.host.clicked.private = { rung: "private", focus: true, ms: 128 };
    const { snapshot, act } = uiTools([]);
    // The cheap snapshot: at most WEB_MAX_NODES, and the note that the screenshot is the faster road.
    const s = (await snapshot.run({ app: "Google Chrome" }, ctx)) as Record<string, unknown>;
    expect(ctx.host.snapCalls.at(-1)).toEqual({ app: "Google Chrome", interactive: true, maxNodes: WEB_MAX_NODES });
    expect(String(s.note)).toContain('computer click x y "name"');
    const r = (await act.run({ ref: "@s7:e1", action: "press" }, ctx)) as Record<string, unknown>;
    expect(r).toMatchObject({ ok: true, rung: "private", ms: 128, clicked: [500, 220] });
    expect(String(r.check)).toContain("not pressed by accessibility");
    expect(ctx.host.clickCalls).toEqual([{ road: "private", pid: 400, x: 0.5, y: expect.closeTo(0.22, 5) }]);
    expect(ctx.host.acts).toEqual([]);
    await act.run({ ref: "@s7:e1", action: "showMenu" }, ctx);
    expect(ctx.host.clickCalls[1]?.input).toMatchObject({ kind: "click", button: "right" });
    // Covered there: pressed by accessibility after all, and the result says so.
    ctx.host.windowAtFn = () => ({ window: 1, pid: 1, app: "Finder" });
    const c = (await act.run({ ref: "@s7:e1", action: "press" }, ctx)) as Record<string, unknown>;
    expect(c).toMatchObject({ ok: true, rung: "accessibility" });
    expect(String(c.note)).toContain("Finder's window is on top there");
    expect(ctx.host.acts).toEqual([{ ref: "@s7:e1", action: "press" }]);
    // A page's field reads back late: not called a mismatch.
    ctx.host.acted = { readBack: { length: 0, equals: false } };
    const v = (await act.run({ ref: "@s7:e2", action: "setValue", value: "cats" }, ctx)) as Record<string, unknown>;
    expect(String(v.check)).toContain("reads back late");
    // A native app's snapshot keeps the default size.
    ctx.host.front = { app: "TextEdit", bundle: "com.apple.TextEdit", pid: 300 };
    // A new request of the person: the browser named in the last one is no longer the target.
    ctx.request = 2;
    await snapshot.run({}, ctx);
    expect(ctx.host.snapCalls.at(-1)).toEqual({ interactive: true });
  });
});
