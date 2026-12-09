/**
 * Quick Order's rules (src/shared/quick-order.ts): the shortcut's choices and that none of them is
 * another shortcut of the client's, its settings, where the box goes, whether the Space takes orders,
 * the request for each case and what follows a failed try. Pure; no Electron, no Space.
 */
import { describe, expect, test } from "bun:test";
import { SpaceError } from "../core/check.ts";
import type { CaptureTarget } from "./dictation.ts";
import { accelerators, buildMenu } from "./menu.ts";
import { accelerator } from "./platform.ts";
import { SHORTCUTS, shortcutAccelerator } from "./quick-chat.ts";
import {
  canSend,
  clampOrderHeight,
  DEFAULT_ORDER_SHORTCUT,
  fitQuickOrder,
  MAX_ORDER,
  ORDER_SHORTCUTS,
  type OrderFile,
  orderAccelerator,
  orderRequest,
  orderShortcutText,
  ordersTarget,
  parseQuickOrderSettings,
  placeQuickOrder,
  QUICK_ORDER,
  sendOrder,
  statusOf,
  statusOfFailure,
} from "./quick-order.ts";

const PLATFORMS = ["darwin", "win32", "linux"] as const;
const ORDERS: CaptureTarget = { id: "space/order", title: "Orders", kinds: ["text", "image"] };
const ID = "6f1c2b9e-3d4a-4f5b-8c7d-0e1f2a3b4c5d";
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);

describe("quick order: the shortcut", () => {
  test("its choices: Off, ⇧⌘A by default, ⌃⌘A, ⇧⌘2; Ctrl elsewhere; Off registers nothing", () => {
    expect(ORDER_SHORTCUTS).toEqual(["off", "mod-shift-a", "ctrl-mod-a", "mod-shift-2"]);
    expect(DEFAULT_ORDER_SHORTCUT).toBe("mod-shift-a");
    expect(orderAccelerator("mod-shift-a", "darwin")).toBe("Command+Shift+A");
    expect(orderAccelerator("mod-shift-a", "win32")).toBe("Control+Shift+A");
    expect(orderAccelerator("ctrl-mod-a", "darwin")).toBe("Control+Command+A");
    expect(orderAccelerator("ctrl-mod-a", "linux")).toBe("Control+Alt+A");
    expect(orderAccelerator("mod-shift-2", "darwin")).toBe("Command+Shift+2");
    expect(orderAccelerator("mod-shift-2", "win32")).toBe("Control+Shift+2");
    expect(orderAccelerator("off", "darwin")).toBeNull();
    expect(orderShortcutText("mod-shift-a", "darwin")).toBe("⇧⌘ A");
    expect(orderShortcutText("ctrl-mod-a", "darwin")).toBe("⌃⌘ A");
    expect(orderShortcutText("ctrl-mod-a", "win32")).toBe("Ctrl+Alt+A");
    expect(orderShortcutText("mod-shift-2", "linux")).toBe("Ctrl+Shift+2");
    expect(orderShortcutText("off", "linux")).toBe("");
  });

  for (const platform of PLATFORMS)
    test(`no choice is Quick Chat's, a menu's or another choice's (${platform})`, () => {
      const mine = ORDER_SHORTCUTS.map((id) => orderAccelerator(id, platform)).filter((a): a is string => !!a);
      expect(new Set(mine).size).toBe(mine.length);
      const chat = SHORTCUTS.map((id) => shortcutAccelerator(id, platform)).filter((a): a is string => !!a);
      const menus = accelerators(buildMenu({ brand: "AI Space", platform, lang: "en", connections: [{ id: "A", name: "One" }, { id: "B", name: "Two" }], selected: "A", hasSpace: true, devtools: true }));
      // Quick Chat's own item in the Space menu (src/main/features/quick-chat.ts).
      const taken = new Set([...chat, ...menus, accelerator("Mod+K", platform)].map((a) => a.toLowerCase()));
      for (const a of mine) expect(taken.has(a.toLowerCase())).toBe(false);
    });

  test("its settings are read leniently: an unknown shortcut falls back to the default", () => {
    expect(parseQuickOrderSettings(undefined)).toEqual({ shortcut: "mod-shift-a" });
    expect(parseQuickOrderSettings({ shortcut: "f13" })).toEqual({ shortcut: "mod-shift-a" });
    expect(parseQuickOrderSettings({ shortcut: "off" })).toEqual({ shortcut: "off" });
    expect(parseQuickOrderSettings([1, 2])).toEqual({ shortcut: "mod-shift-a" });
  });
});

describe("quick order: the box's place", () => {
  const work = { x: 0, y: 25, width: 1440, height: 875 };
  test("in the upper middle of the work area under the pointer, 420 wide, its top 12 % down", () => {
    const r = placeQuickOrder({ work, height: 300 });
    expect(r).toEqual({ x: 510, y: Math.round(25 + 875 * 0.12), width: QUICK_ORDER.width, height: 300 });
    // On a second display to the left.
    expect(placeQuickOrder({ work: { x: -1920, y: 0, width: 1920, height: 1080 }, height: 200 }).x).toBe(-1920 + 750);
  });
  test("it grows downward, its top kept, never past the work area's bottom; heights are clamped", () => {
    const cur = { x: 510, y: 130, width: 420, height: 200 };
    expect(fitQuickOrder(cur, 340, work)).toEqual({ x: 510, y: 130, width: 420, height: 340 });
    expect(fitQuickOrder({ ...cur, y: 700 }, 340, work).y).toBe(25 + 875 - 340 - 8);
    expect(clampOrderHeight(4000)).toBe(QUICK_ORDER.maxHeight);
    expect(clampOrderHeight(10)).toBe(QUICK_ORDER.minHeight);
    expect(clampOrderHeight(Number.NaN)).toBe(QUICK_ORDER.minHeight);
  });
});

describe("quick order: the Space", () => {
  test("no Space, one to sign in to, one out of reach; a connected one is asked", () => {
    expect(statusOf(undefined)).toBe("no-space");
    expect(statusOf({ status: "signin" })).toBe("signin");
    expect(statusOf({ status: "unreachable" })).toBe("offline");
    expect(statusOf({ status: "connecting" })).toBe("offline");
    expect(statusOf({ status: "ready" })).toBe("checking");
    expect(statusOfFailure(new SpaceError("signin", "sign in required", 401))).toBe("signin");
    expect(statusOfFailure(new SpaceError("network", "refused"))).toBe("offline");
  });
  test("it takes orders when GET /api/capture lists space/order among the text targets", () => {
    const body = { ok: true, textTargets: [{ id: "notes/keep", title: "Notes", kinds: ["text"] }, { id: "space/order", title: "Orders", kinds: ["text", "image"] }] };
    expect(ordersTarget(body)?.kinds).toEqual(["text", "image"]);
    expect(ordersTarget({ ok: true, textTargets: [{ id: "notes/keep", title: "Notes" }] })).toBeUndefined();
    // A peer's Orders is that machine's, not this Space's.
    expect(ordersTarget({ textTargets: [{ id: "david/space/order", title: "Orders" }] })).toBeUndefined();
    expect(ordersTarget({ ok: true })).toBeUndefined();
    expect(ordersTarget("nope")).toBeUndefined();
  });
});

describe("quick order: the request", () => {
  test("picture and words: multipart file screen.jpg, text, via screenshot, the id", () => {
    const r = orderRequest("image", { text: "  Fix the header  ", picture: JPEG, id: ID });
    expect(r).toEqual({ route: "image", path: "/api/capture/image?to=space%2Forder", fields: { id: ID, text: "Fix the header", via: "screenshot" }, file: { field: "file", name: "screen.jpg", type: "image/jpeg", data: JPEG } });
  });
  test("the picture removed: JSON on the text route, via type, the same id", () => {
    expect(orderRequest("image", { text: "Fix the header", picture: null, id: ID })).toEqual({ route: "text", path: "/api/capture/text?to=space%2Forder", body: { text: "Fix the header", via: "type", id: ID } });
    expect(orderRequest("text", { text: "Fix it", picture: JPEG, id: ID })?.route).toBe("text");
  });
  test("no words: nothing to send (Orders refuses a picture alone); long words are cut", () => {
    expect(orderRequest("image", { text: "  \n ", picture: JPEG, id: ID })).toBeNull();
    const long = orderRequest("text", { text: "x".repeat(MAX_ORDER + 50), picture: null, id: ID });
    expect(long?.route === "text" && long.body.text.length).toBe(MAX_ORDER);
  });
  test("Send is offered with words, on a Space that takes orders, while nothing is on its way", () => {
    expect(canSend({ status: "ready", phase: "idle", text: "Go" })).toBe(true);
    expect(canSend({ status: "ready", phase: "failed", text: "Go" })).toBe(true);
    expect(canSend({ status: "ready", phase: "idle", text: "   " })).toBe(false);
    expect(canSend({ status: "ready", phase: "sending", text: "Go" })).toBe(false);
    expect(canSend({ status: "ready", phase: "kept", text: "Go" })).toBe(false);
    expect(canSend({ status: "checking", phase: "idle", text: "Go" })).toBe(false);
    expect(canSend({ status: "no-orders", phase: "idle", text: "Go" })).toBe(false);
  });
});

describe("quick order: sending", () => {
  type Call = { route: "image" | "text"; path: string; body: unknown };
  /** A stand-in Space: each call takes the next answer (a value, or an error to throw). */
  function deps(answers: unknown[]) {
    const calls: Call[] = [];
    const next = () => {
      const a = answers.shift();
      if (a instanceof Error) throw a;
      return a ?? { ok: true };
    };
    return {
      calls,
      d: {
        postJson: async (path: string, body: unknown) => (calls.push({ route: "text", path, body }), next()),
        postForm: async (path: string, fields: Record<string, string>, file: OrderFile) => (calls.push({ route: "image", path, body: { ...fields, bytes: file.data.length, type: file.type } }), next()),
        refused: "the Space did not keep it",
      },
    };
  }

  test("kept with the picture: the answer's label and link", async () => {
    const { calls, d } = deps([{ ok: true, url: "/#order=12", label: "Order #12" }]);
    expect(await sendOrder(d, { text: "Fix it", picture: JPEG, id: ID, target: ORDERS })).toEqual({ ok: true, route: "image", label: "Order #12", url: "/#order=12" });
    expect(calls).toEqual([{ route: "image", path: "/api/capture/image?to=space%2Forder", body: { id: ID, text: "Fix it", via: "screenshot", bytes: JPEG.length, type: "image/jpeg" } }]);
  });

  test("the picture refused (413, 400, 404): the words once on the text route, the same id", async () => {
    for (const status of [413, 400, 404]) {
      const { calls, d } = deps([new SpaceError("http", "too large", status), { ok: true, label: "Order #13" }]);
      expect(await sendOrder(d, { text: "Fix it", picture: JPEG, id: ID, target: ORDERS })).toMatchObject({ ok: true, route: "text", label: "Order #13" });
      expect(calls.map((c) => c.route)).toEqual(["image", "text"]);
      expect(calls[1]!.body).toEqual({ text: "Fix it", via: "type", id: ID });
    }
  });

  test("a network error: the same route once more, then it fails with the reason", async () => {
    const net = () => new SpaceError("network", "connection reset");
    const again = deps([net(), { ok: true }]);
    expect(await sendOrder(again.d, { text: "Fix it", picture: JPEG, id: ID, target: ORDERS })).toEqual({ ok: true, route: "image" });
    expect(again.calls.map((c) => c.route)).toEqual(["image", "image"]);
    const twice = deps([net(), net(), { ok: true }]);
    expect(await sendOrder(twice.d, { text: "Fix it", picture: null, id: ID, target: ORDERS })).toEqual({ ok: false, reason: "connection reset" });
    expect(twice.calls.length).toBe(2);
  });

  test("a server error or an answer that says no: not sent, the reason kept for the box", async () => {
    const locked = deps([new SpaceError("http", "database is locked.", 500)]);
    expect(await sendOrder(locked.d, { text: "Fix it", picture: JPEG, id: ID, target: ORDERS })).toEqual({ ok: false, reason: "database is locked" });
    expect(locked.calls.length).toBe(1);
    const no = deps([{ ok: false, error: "nope" }]);
    expect(await sendOrder(no.d, { text: "Fix it", picture: null, id: ID, target: ORDERS })).toEqual({ ok: false, reason: "the Space did not keep it" });
  });

  test("a target that takes words only gets the words, even with a picture", async () => {
    const { calls, d } = deps([{ ok: true }]);
    await sendOrder(d, { text: "Fix it", picture: JPEG, id: ID, target: { ...ORDERS, kinds: ["text"] } });
    expect(calls.map((c) => c.route)).toEqual(["text"]);
  });
});
