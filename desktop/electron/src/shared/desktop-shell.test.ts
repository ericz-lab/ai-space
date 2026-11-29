/**
 * The desktop-shell rules: Quick Chat (shortcuts, placement, what callers may hand it), inbox
 * notifications (seen record, content, clicks, marks, the badge count), the device-usage
 * heartbeat and the tray icon's dot. Pure; no Electron.
 */
import { describe, expect, test } from "bun:test";
import type { InboxItem } from "../../../linux/src/core/desktop.ts";
import { appOfTab, BEAT_PATH, DeviceUsage, OPEN_PATH, usageClient, type UsageContext } from "./device-usage.ts";
import { decodeLiveInbox, decodeRuns } from "./live.ts";
import { clickTarget, markBody, noticeContent, parseNotifySettings, parseSeenFile, SeenRecord, totalUnread } from "./notifications.ts";
import {
  clampHeight,
  DEFAULT_SHORTCUT,
  fitQuickChat,
  MAX_DRAFT,
  parseOpen,
  parseQuickChatSettings,
  pickAgent,
  placeQuickChat,
  QUICK_CHAT,
  SHORTCUTS,
  shortcutAccelerator,
  shortcutText,
} from "./quick-chat.ts";
import { dotBitmap, withDot } from "./tray-icon.ts";

const work = { x: 0, y: 25, width: 1440, height: 875 };

describe("quick chat", () => {
  test("the shortcut's choices are the Mac's, Alt+Space by default, Off registers nothing", () => {
    expect(SHORTCUTS).toEqual(["off", "alt-space", "ctrl-alt-space", "mod-shift-space"]);
    expect(DEFAULT_SHORTCUT).toBe("alt-space");
    expect(shortcutAccelerator("alt-space", "darwin")).toBe("Option+Space");
    expect(shortcutAccelerator("alt-space", "win32")).toBe("Alt+Space");
    expect(shortcutAccelerator("mod-shift-space", "darwin")).toBe("Command+Shift+Space");
    expect(shortcutAccelerator("mod-shift-space", "linux")).toBe("Control+Shift+Space");
    expect(shortcutAccelerator("off", "darwin")).toBeNull();
    expect(shortcutText("ctrl-alt-space", "darwin")).toBe("⌃⌥ Space");
    expect(shortcutText("ctrl-alt-space", "win32")).toBe("Ctrl+Alt+Space");
  });

  test("its settings are read leniently: a wrong shortcut falls back, bad agent ids are dropped", () => {
    expect(parseQuickChatSettings(undefined)).toEqual({ shortcut: "alt-space", lastAgent: {} });
    expect(parseQuickChatSettings({ shortcut: "f13", lastAgent: { "ABC-1": "space/assistant", x: 3, "bad id!": "a/b", y: "<script>" } })).toEqual({ shortcut: "alt-space", lastAgent: { "abc-1": "space/assistant" } });
    expect(parseQuickChatSettings({ shortcut: "off" }).shortcut).toBe("off");
  });

  test("from the shortcut it opens in the upper middle, its bottom where the tallest one would end", () => {
    const r = placeQuickChat({ work, height: 96 });
    expect(r.width).toBe(QUICK_CHAT.width);
    expect(r.x).toBe(530);
    expect(r.y + r.height).toBe(Math.round(25 + 875 * 0.12 + 420));
    // Grown to the full height, the top is the same place the bottom-anchored window reaches.
    expect(placeQuickChat({ work, height: 420 }).y).toBe(Math.round(25 + 875 * 0.12));
  });

  test("beside an anchor (the floating ball): on its left with room, else its right; kept on the work area", () => {
    const ball = { x: 1300, y: 600, width: 52, height: 52 };
    const left = placeQuickChat({ work, height: 120, anchor: ball });
    expect(left.x).toBe(1300 - 12 - 380);
    expect(left.y + left.height).toBe(600 + 26 + 48);
    const atEdge = placeQuickChat({ work, height: 120, anchor: { x: 20, y: 840, width: 52, height: 52 } });
    expect(atEdge.x).toBe(20 + 52 + 12);
    expect(atEdge.y + atEdge.height).toBeLessThanOrEqual(25 + 875 - 8);
  });

  test("it grows upward: the bottom stays, the top stays under the work area's top", () => {
    const cur = { x: 530, y: 500, width: 380, height: 96 };
    expect(fitQuickChat(cur, 300, work)).toEqual({ x: 530, y: 296, width: 380, height: 300 });
    expect(fitQuickChat({ ...cur, y: 60 }, 420, work).y).toBe(33);
    expect(clampHeight(2000)).toBe(420);
    expect(clampHeight(10)).toBe(96);
    expect(clampHeight(Number.NaN)).toBe(96);
  });

  test("an open request keeps what passes and drops the rest", () => {
    const png = "iVBORw0KGgo=";
    const o = parseOpen({
      spaceId: "5F0E8C2A-1B7D",
      agent: "notes/writer",
      text: "x".repeat(MAX_DRAFT + 50),
      images: [{ data: png, mediaType: "image/png" }, { path: "/tmp/shot.jpeg" }, { path: "/etc/passwd" }, { data: "not base64!", mediaType: "image/png" }, { data: png, mediaType: "text/html" }],
      anchor: { x: 1, y: 2, width: 3, height: 4 },
    });
    expect(o.spaceId).toBe("5F0E8C2A-1B7D");
    expect(o.agent).toBe("notes/writer");
    expect(o.text!.length).toBe(MAX_DRAFT);
    expect(o.images).toEqual([{ name: "image.png", mediaType: "image/png", data: png }, { path: "/tmp/shot.jpeg" }]);
    expect(o.anchor).toEqual({ x: 1, y: 2, width: 3, height: 4 });
    expect(parseOpen({ agent: "<b>", anchor: { x: "1" }, spaceId: "../x" })).toEqual({});
    expect(parseOpen(undefined)).toEqual({});
  });

  test("the agent shown: the one asked for, else the last one, else the Space's assistant, else the first", () => {
    const agents = [
      { id: "notes/writer", app: "notes" },
      { id: "space/assistant", app: "space" },
    ];
    const find = (ref: string) => agents.find((a) => a.id === ref) ?? null;
    expect(pickAgent(agents, find, "notes/writer")?.id).toBe("notes/writer");
    expect(pickAgent(agents, find, "gone/agent", "notes/writer")?.id).toBe("notes/writer");
    expect(pickAgent(agents, find, undefined, "gone/agent")?.id).toBe("space/assistant");
    expect(pickAgent([{ id: "a/b", app: "a" }], () => null)?.id).toBe("a/b");
    expect(pickAgent([], () => null)).toBeNull();
  });
});

const item = (thread: string, lastAt: string, o: Partial<InboxItem> = {}): InboxItem => ({ thread, app: "notes", level: "info", text: `text ${thread}`, count: 1, lastAt, unread: true, done: false, ...o });

describe("inbox notifications", () => {
  test("the first look at a Space only records; later looks bring new and changed unread threads", () => {
    const seen = new SeenRecord();
    expect(seen.fresh("A", [item("t1", "1"), item("t2", "1")])).toEqual([]);
    expect(seen.fresh("A", [item("t1", "1"), item("t2", "2"), item("t3", "1")]).map((i) => i.thread)).toEqual(["t2", "t3"]);
    expect(seen.fresh("A", [item("t1", "1"), item("t2", "2"), item("t3", "1")])).toEqual([]);
    // Another Space is looked at for the first time on its own.
    expect(seen.fresh("B", [item("t9", "1")])).toEqual([]);
  });

  test("the record is per Space, survives a restart through its file, and forgets removed Spaces", () => {
    const seen = new SeenRecord();
    seen.fresh("ABC", [item("t1", "1")]);
    seen.fresh("Gone", [item("t1", "1")]);
    seen.keepOnly(["abc"]);
    const file = JSON.parse(JSON.stringify(seen.toFile()));
    expect(Object.keys(file)).toEqual(["abc"]);
    const again = new SeenRecord(parseSeenFile(JSON.stringify(file)));
    expect(again.fresh("abc", [item("t1", "1")])).toEqual([]);
    expect(again.fresh("abc", [item("t1", "2")]).length).toBe(1);
    expect(parseSeenFile("not json")).toEqual({});
    expect(parseSeenFile(JSON.stringify({ x: { lastAt: { a: 1, b: "2" }, seeded: true } }))).toEqual({ x: { lastAt: { b: "2" }, seeded: true } });
  });

  test("what a notification says, where its click leads, and what its buttons send", () => {
    const space = { id: "S1", name: "Studio" };
    expect(noticeContent(item("t1", "1", { title: "Shared", level: "warn" }), space, true)).toEqual({ title: "Shared", subtitle: "notes · Studio", body: "text t1", sound: true, tag: "S1/t1" });
    expect(noticeContent(item("t1", "1", { text: "y".repeat(900) }), space, false)).toMatchObject({ title: "notes", subtitle: "notes", sound: false });
    expect(noticeContent(item("t1", "1", { text: "y".repeat(900) }), space, false).body.length).toBe(400);
    expect(clickTarget({ url: "/apps/notes/#1" }, "https://space.example/")).toEqual({ kind: "url", url: "https://space.example/apps/notes/#1" });
    expect(clickTarget({}, "https://space.example/")).toEqual({ kind: "inbox" });
    expect(markBody("t1", "read")).toEqual({ threads: ["t1"], read: true });
    expect(markBody("t1", "done")).toEqual({ threads: ["t1"], read: true, done: true });
  });

  test("on by default; the badge counts every Space", () => {
    expect(parseNotifySettings(undefined).enabled).toBe(true);
    expect(parseNotifySettings({ enabled: false }).enabled).toBe(false);
    expect(totalUnread([{ unread: 2, open: 3, running: [] }, undefined, { unread: 5, open: 5, running: [] }])).toBe(7);
  });

  test("the live state keeps the unread threads and what each running turn was asked", () => {
    const inbox = decodeLiveInbox({ items: [item("a", "1"), item("b", "1", { unread: false }), item("c", "1", { done: true })], summary: { unread: 1, open: 2 } });
    expect(inbox.items.map((i) => i.thread)).toEqual(["a"]);
    expect(decodeRuns({ runs: [{ id: "r1", agent: "notes/writer", status: "running", message: "Tidy the notes", sessionId: "s1", sid: null }] })).toEqual([{ id: "r1", agent: "notes/writer", message: "Tidy the notes", session: "s1" }]);
  });
});

describe("device usage", () => {
  test("only macOS has a client name a Space accepts; an app tab counts, a built-in page does not", () => {
    expect(usageClient("darwin")).toBe("macos");
    expect(usageClient("win32")).toBeNull();
    expect(usageClient("linux")).toBeNull();
    expect(appOfTab("app:notes")).toBe("notes");
    expect(appOfTab("builtin:chat")).toBeNull();
    expect(appOfTab("app:")).toBeNull();
    expect(appOfTab(undefined)).toBeNull();
  });

  test("beats while active, an open when the app changes, an inactive beat on leaving or another Space", () => {
    const sent: { space: string; path: string; body: Record<string, unknown> }[] = [];
    let tick: (() => void) | null = null;
    let n = 0;
    let ctx: UsageContext | null = { space: "A", app: null };
    const u = new DeviceUsage({
      client: "macos",
      identity: (s) => `device-${s}-0001`,
      send: (space, path, body) => void sent.push({ space, path, body }),
      newId: () => `id-${String(++n).padStart(6, "0")}`,
      resolve: () => ctx,
      every: (fn, ms) => {
        expect(ms).toBe(30_000);
        tick = fn;
        return () => (tick = null);
      },
    });
    u.setActive(true);
    expect(sent).toEqual([{ space: "A", path: BEAT_PATH, body: { deviceId: "device-A-0001", client: "macos", session: "id-000001", active: true, app: null, sequence: 1 } }]);
    ctx = { space: "A", app: "notes" };
    u.refresh();
    expect(sent.slice(1).map((s) => s.path)).toEqual([OPEN_PATH, BEAT_PATH]);
    expect(sent[1]!.body).toMatchObject({ key: "notes", client: "macos", deviceId: "device-A-0001" });
    expect(sent[2]!.body).toMatchObject({ app: "notes", active: true, sequence: 2, session: "id-000001" });
    tick!();
    expect(sent.length).toBe(4);
    expect(sent[3]!.path).toBe(BEAT_PATH);
    ctx = { space: "B", app: null };
    u.refresh();
    expect(sent[4]).toMatchObject({ space: "A", body: { active: false } });
    expect(sent[5]).toMatchObject({ space: "B", body: { active: true, deviceId: "device-B-0001" } });
    u.setActive(false);
    expect(sent[6]).toMatchObject({ space: "B", body: { active: false } });
    expect(tick).toBeNull();
    const before = sent.length;
    u.refresh();
    expect(sent.length).toBe(before);
    // Nothing on show: nothing sent.
    ctx = null;
    u.setActive(true);
    expect(sent.length).toBe(before);
  });
});

describe("tray icon", () => {
  test("the working dot sits in the lower right corner, cut free by a clear ring; the rest is unchanged", () => {
    const w = 16;
    const solid = new Uint8Array(w * w * 4).fill(200);
    const out = withDot(solid, w, w, [1, 2, 3, 255]);
    const px = (x: number, y: number) => Array.from(out.slice((y * w + x) * 4, (y * w + x) * 4 + 4));
    expect(px(w - 3, w - 3)).toEqual([1, 2, 3, 255]);
    expect(px(0, 0)).toEqual([200, 200, 200, 200]);
    expect(out.some((v, i) => i % 4 === 3 && v === 0)).toBe(true);
    expect(solid[0]).toBe(200);
    const dot = dotBitmap(16, [9, 9, 9, 255]);
    expect(Array.from(dot.slice((8 * 16 + 8) * 4, (8 * 16 + 8) * 4 + 4))).toEqual([9, 9, 9, 255]);
    expect(dot[3]).toBe(0);
  });
});
