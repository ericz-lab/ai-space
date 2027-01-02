import { expect, test } from "bun:test";
import { DecodeError, decodeValue } from "../../space/decode.ts";
import { type Led, MAX_PANES, NO_PANE, type PaneState, type Panes, alonePane, besideApp, canFrame, frameHref, isPackage, markOf, mergeRail, moveRef, namesChat, oldAddress, orderFocus, paneKey, panes, railConversations, railRows, saysStay, somethingWaits, startWith, talkPane, withBegun, withPane, withTab, withoutTab } from "./shell-rules.ts";
import { BUILTINS } from "../screens.ts";
import { parseRoute, routeHash } from "./route.ts";
import { agent, talk } from "./test-lists.ts";

/** The rail's rows as [id, depth], a fold as [what it says, depth]. */
const drawn = (all: Parameters<typeof railRows>[0], families = 99, at?: Parameters<typeof railRows>[2]) =>
  railRows(all, families, at).rows.map((r) => ("under" in r ? [r.open ? "less" : `+${r.hidden} ${r.mark}`, r.depth] : [r.talk.id, r.depth]));

test("recent suggestions list pinned roots first, the rail nests children", () => {
  const all = [
    talk("old", { lastActiveAt: 1 }),
    talk("new", { lastActiveAt: 9 }),
    talk("kept", { pinned: true }),
    talk("gone", { archived: true, lastActiveAt: 20 }),
    talk("child", { parentId: "old", lastActiveAt: 30 }),
    talk("orphan", { parentId: "not-listed", lastActiveAt: 5 }),
  ];
  expect(drawn(all)).toEqual([["kept", 0], ["old", 0], ["child", 1], ["new", 0], ["orphan", 0]]);
  expect(railConversations(all).map((c) => c.id)).toEqual(["kept", "new", "orphan", "old"]);
  // Search reads the archived ones too: a child of one is still suggested.
  expect(railConversations([talk("gone", { archived: true }), talk("left", { parentId: "gone" })]).map((c) => c.id)).toEqual(["left"]);
});

test("nested delegations across machines stay together and cycles terminate", () => {
  const rows = drawn([
    talk("local", { railParentId: "mac/root", lastActiveAt: 10 }),
    talk("grand", { parentId: "local" }),
    talk("mac/root", { machine: "mac" }),
    talk("x", { parentId: "y" }), talk("y", { parentId: "x" }),
    talk("hidden", { archived: true }), talk("visible", { parentId: "hidden" }),
  ]);
  expect(rows).toEqual([["mac/root", 0], ["local", 1], ["grand", 2], ["x", 0], ["y", 1], ["visible", 0]]);
});

test("many children fold into one row that counts them and says what waits there; the current, waiting and working ones stay", () => {
  const kid = (n: number, over: Parameters<typeof talk>[1] = {}) => talk(`k${n}`, { parentId: "p", lastActiveAt: 100 - n, ...over });
  const four = [talk("p"), kid(1), kid(2), kid(3), kid(4)];
  expect(drawn(four)).toEqual([["p", 0], ["k1", 1], ["k2", 1], ["k3", 1], ["k4", 1]]);
  const many = [...four, kid(5, { state: "working" }), kid(6), kid(7, { state: "failed", unread: true }), talk("under-6", { parentId: "k6", state: "needs-you" }), talk("other", { lastActiveAt: -1 })];
  expect(drawn(many)).toEqual([["p", 0], ["k5", 1], ["k6", 1], ["under-6", 2], ["k7", 1], ["+4 null", 1], ["other", 0]]);
  expect(drawn(many, 99, { current: "k4" })).toEqual([["p", 0], ["k4", 1], ["k5", 1], ["k6", 1], ["under-6", 2], ["+4 failed", 1], ["other", 0]]);
  expect(drawn(many, 99, { open: new Set(["p"]) }).slice(-3)).toEqual([["k7", 1], ["less", 1], ["other", 0]]);
});

test("the rail's length counts families: none is cut, and a parent older than the cut comes with its child", () => {
  const all = [talk("old", { lastActiveAt: 1 }), talk("c1", { parentId: "old", lastActiveAt: 50 }), talk("c2", { parentId: "old", lastActiveAt: 40 }), talk("b", { lastActiveAt: 30 }), talk("a", { lastActiveAt: 20 })];
  expect(drawn(all, 2)).toEqual([["old", 0], ["c1", 1], ["c2", 1], ["b", 0]]);
  expect(railRows(all, 2).more).toBe(true);
  expect(railRows(all, 3).more).toBe(false);
});

test("a peer's child is found under its parent, whose id carries the machine", () => {
  const all = [talk("david/p", { machine: "david" }), talk("david/c", { machine: "david", parentId: "p", state: "needs-you" })];
  expect(railConversations(all).map((c) => c.id)).toEqual(["david/p"]);
  expect(markOf(all[0]!, all)).toBe("needs-you");
});

test("one mark per row: waiting before working and failed, then news, then nothing", () => {
  const mark = (over: Parameters<typeof talk>[1]) => markOf(talk("a", over), []);
  expect(mark({ state: "needs-you", unread: true })).toBe("needs-you");
  expect(mark({ state: "working", unread: true })).toBe("working");
  expect(mark({ state: "failed", unread: true })).toBe("failed");
  expect(mark({ state: "failed" })).toBeNull();
  expect(mark({ state: "done" })).toBe("new");
  expect(mark({ state: "idle", unread: true })).toBe("new");
  expect(mark({})).toBeNull();
  const waiting = [talk("p", { state: "working" }), talk("c", { parentId: "p", state: "needs-you" })];
  expect(markOf(waiting[0]!, waiting)).toBe("needs-you");
});

test("an archived conversation waits for nobody", () => {
  expect(somethingWaits([talk("a", { state: "needs-you", archived: true })])).toBe(false);
  expect(somethingWaits([talk("a", { state: "needs-you" })])).toBe(true);
});

test("a pin moves up, down and no further than the ends; a move to its own place changes nothing", () => {
  const refs = ["a", "b", "c"];
  expect(moveRef(refs, "c", 0)).toEqual(["c", "a", "b"]);
  expect(moveRef(refs, "a", 1)).toEqual(["b", "a", "c"]);
  expect(moveRef(refs, "a", 99)).toEqual(["b", "c", "a"]);
  expect(moveRef(refs, "b", 1)).toBe(refs);
  expect(moveRef(refs, "x", 0)).toBe(refs);
});

test("a changed rail is saved over the Server's: what another window did stays done", () => {
  expect(mergeRail(["a", "b"], ["b", "a"], ["a", "b"])).toEqual(["b", "a"]);
  expect(mergeRail(["a", "b"], ["a", "b", "c"], ["a", "b", "new"])).toEqual(["a", "b", "c", "new"]);
  expect(mergeRail(["a", "b"], ["b", "a", "c"], ["b"])).toEqual(["b", "c"]);
  expect(mergeRail(["a", "b"], ["b"], ["a", "b"])).toEqual(["b"]);
  // The rail was never read here: a pin adds to it, and empties nothing.
  expect(mergeRail([], ["c"], ["a", "b"])).toEqual(["c", "a", "b"]);
});

test("a tab opens once; closing the one in front shows its neighbour", () => {
  const two = withTab(withTab(NO_PANE, { kind: "app", id: "todo" }), { kind: "files", session: 3 });
  expect(two.at).toBe(1);
  const again = withTab(two, { kind: "app", id: "todo" });
  expect(again).toEqual({ tabs: two.tabs, at: 0 });
  expect(withoutTab(two, 1)).toEqual({ tabs: [{ kind: "app", id: "todo" }], at: 0 });
  expect(withoutTab(two, 0)).toEqual({ tabs: [{ kind: "files", session: 3 }], at: 0 });
  expect(withoutTab(withoutTab(two, 0), 0)).toEqual(NO_PANE);
});

test("the kept panes are read back, and anything else is refused", () => {
  const kept: Panes = { c1: { tabs: [{ kind: "app", id: "todo" }, { kind: "preview", session: 2 }], at: 1 } };
  expect(decodeValue(JSON.parse(JSON.stringify(kept)), panes, "panes")).toEqual(kept);
  expect(() => decodeValue({ c1: { tabs: [{ kind: "movie", id: "x" }], at: 0 } }, panes, "panes")).toThrow(DecodeError);
});

test("a page without tabs is forgotten, and the page used longest ago makes room", () => {
  const one = { tabs: [{ kind: "app" as const, id: "todo" }], at: 0 };
  let all: Panes = {};
  for (let i = 0; i <= MAX_PANES; i++) all = withPane(all, `c${i}`, one);
  expect(Object.keys(all)).toHaveLength(MAX_PANES);
  expect(all.c0).toBeUndefined();
  expect(withPane(all, "c5", NO_PANE).c5).toBeUndefined();
  expect(paneKey({ at: "talk", id: "david/3" })).toBe("david/3");
  expect(paneKey({ at: "start", agent: "space/director" })).toBe("start");
});

test("a conversation of an app opens beside the app, unless the person left it as the page", () => {
  const self = { kind: "talk" as const, id: "c1" }, app = { kind: "app" as const, id: "todo" }, files = { kind: "files" as const, session: 3 };
  const at = (kept: PaneState | undefined, fits = true) => talkPane(kept, "c1", "todo", fits);
  expect(at(undefined)).toEqual({ tabs: [self], at: 0 });
  expect(besideApp(at(undefined), "c1")).toBe(true);
  // Kept with the app as its tab, by this browser before or by opening the app beside it: the two change places.
  expect(at({ tabs: [app], at: 0 })).toEqual({ tabs: [self], at: 0 });
  expect(at({ tabs: [files, app], at: 1 })).toEqual({ tabs: [files, self], at: 1 });
  expect(at({ tabs: [self, files, app], at: 2 })).toEqual({ tabs: [self, files], at: 0 });
  expect(at({ tabs: [app, files], at: 1 })).toEqual({ tabs: [self, files], at: 1 });
  // Alone, or with something else beside it: it stays the page.
  expect(at(NO_PANE)).toEqual(NO_PANE);
  expect(besideApp(at({ tabs: [files], at: 0 }), "c1")).toBe(false);
  expect(withPane({}, "c1", NO_PANE, true).c1).toEqual(NO_PANE);
  expect(alonePane({ tabs: [self, files], at: 1 }, "c1", "todo")).toEqual({ tabs: [files], at: 0 });
});

test("without room, or an app that can be shown, the conversation is the page", () => {
  const self = { kind: "talk" as const, id: "c1" }, app = { kind: "app" as const, id: "todo" };
  expect(talkPane(undefined, "c1", "todo", false)).toEqual(NO_PANE);
  expect(talkPane({ tabs: [self], at: 0 }, "c1", "todo", false)).toEqual(NO_PANE);
  expect(talkPane({ tabs: [self, app], at: 1 }, "c1", "todo", false)).toEqual({ tabs: [app], at: 0 });
  // One of no app keeps its tabs as they are.
  expect(talkPane({ tabs: [app], at: 0 }, "c1", null, true)).toEqual({ tabs: [app], at: 0 });
});

const agents = [agent("space/director"), agent("david/space/engineer", { peer: "david" })];

const origin = "https://hub.example.com";
const led = (href: string) => oldAddress(href, origin, agents, [talk("c1", { sid: "s-1" }), talk("david/c2", { sid: "s-2", machine: "david" })]);
const orders = (ref?: string): Led => ({ route: { at: "tool", name: "orders", ...(ref ? { ref } : {}) } });

test("the old panel's fragments lead to their pages here", () => {
  expect(led("/#order=12")).toEqual(orders("12"));
  expect(led("https://hub.example.com/#group=3")).toEqual(orders("group-3"));
  expect(led("/#orders=7")).toEqual(orders());
  expect(led("/#develop=3")).toEqual({ route: { at: "tool", name: "develop", ref: "3" } });
  expect(led("/#inbox")).toEqual({ route: { at: "inbox" } });
  expect(led("/#settings=models")).toEqual({ route: { at: "settings", section: "models" } });
  expect(led("/#chat=space/director&text=hi")).toEqual({ route: { at: "start", agent: "space/director" }, text: "hi" });
  expect(led("/#library")).toEqual({ route: { at: "all" } });
  // The fragment says more than the page it is on.
  expect(led("/?page=develop#develop=3")).toEqual({ route: { at: "tool", name: "develop", ref: "3" } });
});

test("every built-in page of the old panel has a page here", () => {
  for (const name of BUILTINS) {
    for (const href of [`/?page=${name}`, `/#${name}`, `/#page=${name}`]) {
      const to = led(href);
      expect(to && "route" in to ? parseRoute(routeHash(to.route)) : null, href).toEqual(name === "inbox" || name === "settings" ? { at: name } : { at: "tool", name });
    }
  }
  expect(led("/?page=orders&order=12")).toEqual(orders("12"));
  expect(led("/next#page=orders&order=12")).toEqual(orders("12"));
  expect(led("/?page=orders&group=3")).toEqual(orders("group-3"));
  expect(led("/?page=settings&section=gateway")).toEqual({ route: { at: "settings", section: "gateway" } });
  expect(led("/?page=shortcuts&run=12*12")).toEqual({ route: { at: "tool", name: "shortcuts" }, run: "12*12" });
});

test("a chat's address opens its conversation, whichever machine holds it, else a new one with its agent", () => {
  expect(led("/?page=chat&agent=space%2Fdirector&session=s-1")).toEqual({ route: { at: "talk", id: "c1" } });
  expect(led("/#page=chat&agent=space%2Fdirector&session=s-1")).toEqual({ route: { at: "talk", id: "c1" } });
  expect(led("/?page=chat&agent=david%2Fnotes%2Fwriter&session=s-2")).toEqual({ route: { at: "talk", id: "david/c2" } });
  expect(led("/?page=chat&agent=space%2Fdirector")).toEqual({ route: { at: "start", agent: "space/director" } });
  expect(["/?page=chat&agent=a", "/#chat", "/#page=chat&agent=a", "/?page=orders", "/#/talk/c1"].map((h) => namesChat(h, origin))).toEqual([true, true, true, false, false]);
});

test("a host showing the panel, or closing a tab the shell never had, leaves the page as it is", () => {
  expect(["#screen", "#page-close=builtin:inbox", "#page-reload=builtin:inbox", "#screen=2", "#page=inbox", "#/inbox"].map(saysStay)).toEqual([true, true, true, false, false, false]);
});

test("what has no page here leads to the old panel, with its address", () => {
  expect(led("/?page=chat&agent=space%2Fdirector&session=gone")).toEqual({ classic: "/classic?page=chat&agent=space%2Fdirector&session=gone" });
  expect(led("/#screen=2")).toEqual({ classic: "/classic#screen=2" });
  expect(led("/#new-screen")).toEqual({ classic: "/classic#new-screen" });
});

test("an address that is not the old panel's leads nowhere", () => {
  for (const href of ["/", "/#/inbox", "/#section-2", "/?page=movies", "/docs?page=inbox", "/classic?page=inbox", "https://other.example.com/?page=inbox", "mailto:a@b.c"]) expect(led(href), href).toBeNull();
});

test("an Orders address names an order or a group", () => {
  expect(orderFocus("12")).toEqual({ order: 12 });
  expect(orderFocus("group-3")).toEqual({ group: 3 });
  for (const bad of [undefined, "", "0", "group-", "1x"]) expect(orderFocus(bad)).toBeNull();
});

test("a frame shows the person's own apps on this site or this machine, and nothing that would stay blank", () => {
  const own = { manifestOnly: false }, https = { origin: "https://hub.example.com" }, http = { origin: "http://127.0.0.1:8700" };
  expect(canFrame(own, "https://todo.example.com/", https)).toBe(true);
  expect(canFrame(own, "/p/notes/", https)).toBe(true);
  expect(canFrame(own, "http://todo.localhost:8701/", https)).toBe(true);
  expect(canFrame(own, "http://127.0.0.1:9000/", http)).toBe(true);
  // A peer's app on another domain, plain http inside https, and the other way round.
  expect(canFrame(own, "https://todo.other.net/", https)).toBe(false);
  expect(canFrame(own, "http://todo.example.com/", https)).toBe(false);
  // The desktop client signs these in (client-frames.ts); a website added by its link stays out.
  expect(canFrame(own, "https://todo.other.net/x", http, ["https://todo.other.net"])).toBe(true);
  expect(canFrame({ manifestOnly: true }, "https://todo.other.net/", http, ["https://todo.other.net"])).toBe(false);
  expect(canFrame(own, "https://todo.example.com/", http)).toBe(false);
  // A website added by its link, an address that is no page, and the entry that signs in on the direct origin.
  expect(canFrame({ manifestOnly: true }, "https://todo.example.com/", https)).toBe(false);
  expect(canFrame(own, "javascript:alert(1)", https)).toBe(false);
  expect(canFrame(own, "/_space/open/x", http)).toBe(false);
  // An installed package, where the browser keeps a frame's session: a secure page, never the desktop client's own scheme.
  for (const p of ["/_space/apps/todo?lang=en", "/_space/connections/c/apps/todo"]) {
    for (const origin of [https.origin, http.origin, "http://localhost:8700"]) expect(canFrame(own, p, { origin })).toBe(true);
    for (const origin of ["http://192.168.3.48:8700", "http://[::1]:8700", "space://panel", "null"]) expect(canFrame(own, p, { origin })).toBe(false);
  }
});

test("a package's frame has an entry of its own, which keeps the page asked for", () => {
  expect(frameHref("/_space/apps/todo?lang=en&accent=8b5cf6.a394ff&local=1")).toBe("/_space/apps/todo?lang=en&accent=8b5cf6.a394ff&local=1&frame=1");
  expect(frameHref("/_space/connections/c/apps/todo?path=%2Fold&lang=en", "/day/3?x=1&y=2")).toBe("/_space/connections/c/apps/todo?path=%2Fday%2F3%3Fx%3D1%26y%3D2&lang=en&frame=1");
  expect(frameHref("/_space/apps/todo?lang=en&accent=8b5cf6.a394ff&mesh=1", "/_space/package-frame")).toBe("/_space/apps/todo?mesh=1&frame=1&path=%2F_space%2Fpackage-frame");
  expect(["/_space/apps/a", "/_space/connections/c/apps/a", "/_space/open/a", "https://a.example/_space/apps/a", "/_space/connections/c"].map(isPackage)).toEqual([true, true, false, false, false]);
});

test("a new conversation beside an app becomes its tab once it has an id", () => {
  const p = withTab(withTab(NO_PANE, { kind: "files", session: 3 }), { kind: "start", id: "todo" });
  expect(withBegun(p, { kind: "start", id: "todo" }, "c1")).toEqual({ tabs: [{ kind: "files", session: 3 }, { kind: "talk", id: "c1" }], at: 1 });
});

test("a link that names an app alone starts with its first agent here", () => {
  const agents = [{ id: "hub/todo/x", app: "todo", name: "x", peer: "hub" }, { id: "todo/planner", app: "todo", name: "planner" }, { id: "todo/other", app: "todo", name: "other" }] as unknown as Parameters<typeof startWith>[0];
  expect(startWith(agents, "todo")).toEqual({ at: "start", agent: "todo/planner" });
});
