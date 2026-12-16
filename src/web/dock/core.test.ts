import { describe, expect, test } from "bun:test";
import { createDockCore, DOCK_VERSION, type Dock, type DockAction, isCompatibleDock, orderActions, resolveDock, titleOf } from "./core.ts";
import { type Box, clampPosition, liftAbove, pageLang, parsePosition, positionKey } from "./page.ts";

/** A widget's action with its own open state, and a log of what the dock asked of it. */
function fake(id: string, priority: number, extra: Partial<DockAction> = {}) {
  const log: string[] = [];
  let open = false;
  const action: DockAction = {
    id,
    icon: `<svg data-id="${id}"></svg>`,
    label: () => id,
    priority,
    open: () => { open = true; log.push("open"); },
    close: () => { open = false; log.push("close"); },
    isOpen: () => open,
    ...extra,
  };
  return { action, log, isOpen: () => open };
}
const assistant = () => fake("assistant", 100);
const fix = () => fake("fix", 10);

describe("dock: which action is primary", () => {
  test("one action is the button; two, the higher priority one, the other a secondary", () => {
    const dock = createDockCore();
    const f = fix();
    dock.register(f.action);
    expect(dock.primary()?.id).toBe("fix");
    expect(dock.secondaryActions()).toEqual([]);
    const a = assistant();
    dock.register(a.action);
    expect(dock.primary()?.id).toBe("assistant");
    expect(dock.secondaryActions().map((x) => x.id)).toEqual(["fix"]);
  });

  test("a hidden action leaves the dock; equal priorities keep the order they came in", () => {
    let hidden = true;
    const f = fake("fix", 10, { hidden: () => hidden });
    expect(orderActions([f.action])).toEqual([]);
    hidden = false;
    expect(orderActions([f.action]).map((x) => x.id)).toEqual(["fix"]);
    expect(orderActions([fake("b", 1).action, fake("a", 1).action]).map((x) => x.id)).toEqual(["b", "a"]);
    // A widget whose hidden() throws does not take the dock down: the action shows.
    expect(orderActions([fake("x", 1, { hidden: () => { throw new Error("boom"); } }).action]).length).toBe(1);
  });

  test("the button's title names the key in the page's language", () => {
    expect(titleOf("Fix this", "Alt+Shift+F", "en")).toBe("Fix this (Alt+Shift+F)");
    expect(titleOf("随手改", "Alt+Shift+F", "zh")).toBe("随手改（Alt+Shift+F）");
    expect(titleOf("Assistant", undefined, "en")).toBe("Assistant");
  });
});

describe("dock: registration in either order", () => {
  test("fix first or assistant first ends the same, and every registration redraws", () => {
    for (const order of [["fix", "assistant"], ["assistant", "fix"]]) {
      const dock = createDockCore();
      let draws = 0;
      dock.subscribe(() => draws++);
      for (const id of order) dock.register(id === "fix" ? fix().action : assistant().action, { app: "notes" });
      expect(draws).toBe(2);
      expect(dock.actions().map((a) => a.id)).toEqual(["assistant", "fix"]);
      expect(dock.app()).toBe("notes");
    }
  });

  test("registering an id again replaces it; removing it leaves the other as the button", () => {
    const dock = createDockCore();
    const off = dock.register(assistant().action);
    dock.register(fix().action);
    const again = fake("fix", 10, { label: () => "Fix this 2" });
    dock.register(again.action);
    expect(dock.actions().length).toBe(2);
    expect(dock.secondaryActions()[0]?.label()).toBe("Fix this 2");
    off();
    expect(dock.primary()?.id).toBe("fix");
    off(); // twice is harmless
    expect(dock.actions().length).toBe(1);
  });

  test("the first app named keeps the position key", () => {
    const dock = createDockCore();
    dock.register(fix().action);
    expect(dock.app()).toBeNull();
    dock.register(assistant().action, { app: "ai-notes" });
    dock.register(fake("other", 1).action, { app: "elsewhere" });
    expect(dock.app()).toBe("ai-notes");
    expect(positionKey("ai-notes")).toBe("space-feedback.pos.ai-notes");
  });
});

describe("dock: one panel at a time", () => {
  test("opening one closes the other; toggling an open one closes it", () => {
    const dock = createDockCore();
    const a = assistant();
    const f = fix();
    dock.register(a.action);
    dock.register(f.action);
    dock.open("assistant");
    expect([a.isOpen(), f.isOpen()]).toEqual([true, false]);
    dock.open("fix");
    expect([a.isOpen(), f.isOpen()]).toEqual([false, true]);
    expect(a.log).toEqual(["open", "close"]);
    dock.toggle("fix");
    expect(f.isOpen()).toBe(false);
    dock.toggle("assistant");
    expect(a.isOpen()).toBe(true);
    // Opening what is already open does not open it twice.
    dock.open("assistant");
    expect(a.log).toEqual(["open", "close", "open"]);
  });

  test("a widget that opened itself (its own shortcut) is still closed by the next open", () => {
    const dock = createDockCore();
    const a = assistant();
    const f = fix();
    dock.register(a.action);
    dock.register(f.action);
    a.action.open(); // behind the dock's back
    dock.open("fix");
    expect(a.isOpen()).toBe(false);
  });

  test("an unknown id does nothing; no view means no anchor", () => {
    const dock = createDockCore();
    dock.register(fix().action);
    dock.open("nope");
    dock.toggle("nope");
    expect(dock.anchor()).toBeNull();
    dock.attach({ anchor: () => ({ right: 16, bottom: 16, size: 36 }), focus: () => {} });
    expect(dock.anchor()).toEqual({ right: 16, bottom: 16, size: 36 });
  });
});

describe("dock: the shared global and its version", () => {
  test("the first script makes the dock and shares it; the next finds it", () => {
    const win: { __spaceDock?: unknown } = {};
    let made = 0;
    const make = (): Dock => { made++; return createDockCore(); };
    const first = resolveDock(win, make);
    const second = resolveDock(win, make);
    expect(made).toBe(1);
    expect(first.shared && second.shared).toBe(true);
    expect(second.dock).toBe(first.dock);
    expect(win.__spaceDock).toBe(first.dock);
  });

  test("a dock of another version: this bundle draws its own and leaves the other in place", () => {
    const other = { ...createDockCore(), v: DOCK_VERSION + 1 };
    const win: { __spaceDock?: unknown } = { __spaceDock: other };
    expect(isCompatibleDock(other)).toBe(false);
    const got = resolveDock(win, () => createDockCore());
    expect(got.shared).toBe(false);
    expect(got.dock).not.toBe(other);
    expect(got.dock.v).toBe(DOCK_VERSION);
    expect(win.__spaceDock).toBe(other);
    // Something else under the name, or a dock missing its methods, is not spoken either.
    for (const junk of ["x", 1, { v: DOCK_VERSION }, { v: DOCK_VERSION, register: () => {} }]) {
      const w: { __spaceDock?: unknown } = { __spaceDock: junk };
      expect(resolveDock(w, () => createDockCore()).shared).toBe(false);
      expect(w.__spaceDock).toBe(junk);
    }
  });
});

describe("dock: the page", () => {
  test("the button stays inside the window", () => {
    expect(clampPosition({ right: -50, bottom: 9999 }, 36, 375, 812)).toEqual({ right: 8, bottom: 812 - 36 - 8 });
    expect(clampPosition({ right: 16, bottom: 16 }, 44, 375, 812)).toEqual({ right: 16, bottom: 16 });
    expect(clampPosition({ right: 100, bottom: 100 }, 36, 20, 20)).toEqual({ right: 8, bottom: 8 });
  });

  test("a kept position is read back only when it is one", () => {
    expect(parsePosition('{"right":40,"bottom":120}')).toEqual({ right: 40, bottom: 120 });
    for (const raw of [null, "", "nope", "null", "[1,2]", '{"right":"4","bottom":1}', '{"right":1}']) expect(parsePosition(raw)).toBeNull();
  });

  test("the page's language", () => {
    expect(pageLang({ documentElement: { lang: "zh-Hans" } } as unknown as Document)).toBe("zh");
    expect(pageLang({ documentElement: { lang: "en-GB" } } as unknown as Document)).toBe("en");
  });
});

describe("out of the way", () => {
  // The button in its corner of a 375 x 812 window: 36 px, 16 px from the right and bottom.
  const button: Box = { left: 375 - 16 - 36, top: 812 - 16 - 36, width: 36, height: 36 };
  /** A page made of boxes: the first one under a point is the control there. */
  const page = (...boxes: Box[]) => (x: number, y: number) => boxes.find((b) => x >= b.left && x < b.left + b.width && y >= b.top && y < b.top + b.height) ?? null;

  test("nothing under the corner: it stays", () => {
    expect(liftAbove(button, 812, page())).toBe(0);
    expect(liftAbove(button, 812, page({ left: 0, top: 0, width: 100, height: 40 }))).toBe(0);
  });

  test("a send button under it: it rises above it, with the gap", () => {
    const send = { left: 320, top: 750, width: 44, height: 44 };
    const lift = liftAbove(button, 812, page(send));
    expect(lift).toBe(button.top + 36 + 8 - 750);
    expect(page(send)(button.left + 18, button.top - lift + 36 + 7)).toBeNull();
  });

  test("a stack of controls: it rises above all of them", () => {
    const save = { left: 250, top: 740, width: 110, height: 40 };
    const toast = { left: 200, top: 680, width: 170, height: 50 };
    expect(liftAbove(button, 812, page(save, toast))).toBe(button.top + 36 + 8 - 680);
  });

  test("a control taller than 40 % of the window, or a column too high to clear: it stays in the corner", () => {
    expect(liftAbove(button, 812, page({ left: 0, top: 300, width: 375, height: 500 }))).toBe(0);
    const rows = Array.from({ length: 12 }, (_, i) => ({ left: 0, top: 812 - (i + 1) * 60, width: 375, height: 60 }));
    expect(liftAbove(button, 812, page(...rows))).toBe(0);
  });
});
