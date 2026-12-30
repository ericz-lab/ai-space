import { expect, test } from "bun:test";
import type { AgentInfo } from "./api.ts";
import { linkedAgent, MAX_DRAFT, chatHref, classicAddress, orderPageHref, pageAgent, pageHref, pageOrder, pageSection, pageSession, parsePageLink, parsePanelLink, parsePanelPage, withDraft } from "./panel-link.ts";

const agent = (id: string, app: string, name: string, extra: Partial<AgentInfo> = {}): AgentInfo => ({ id, app, name, title: name, avatar: "", appIcon: "", runtime: "claude", ...extra });

test("a fragment opens one of the panel's windows", () => {
  expect(parsePanelLink("#inbox")).toEqual({ open: "inbox" });
  expect(parsePanelLink("terminal")).toEqual({ open: "terminal" });
  expect(parsePanelLink("#settings")).toEqual({ open: "settings" });
  expect(parsePanelLink("#shortcuts")).toEqual({ open: "shortcuts" });
  expect(parsePanelLink("#orders")).toEqual({ open: "orders" });
});

test("a settings link may name a section, a Space's or a host's; a malformed one is left alone", () => {
  expect(parsePanelLink("#settings=models")).toEqual({ open: "settings", section: "models" });
  expect(parsePanelLink("#settings=client%3Avoice")).toEqual({ open: "settings", section: "client:voice" });
  expect(parsePanelLink("#settings=client:voice")).toEqual({ open: "settings", section: "client:voice" });
  expect(parsePanelLink("#settings=Models")).toBeNull();
  expect(parsePanelLink("#settings=a:b:c")).toBeNull();
  expect(parsePanelLink("#settings=<x>")).toBeNull();
});

test("a Settings page's address may name its section", () => {
  expect(pageSection("?page=settings&section=client:voice")).toBe("client:voice");
  expect(pageSection("?page=settings&section=gateway")).toBe("gateway");
  expect(pageSection("?page=settings")).toBeNull();
  // A section's earlier name.
  expect(pageSection("?page=settings&section=phone")).toBe("devices");
  expect(parsePanelLink("#settings=phone")).toEqual({ open: "settings", section: "devices" });
  expect(pageSection("?page=inbox&section=gateway")).toBeNull();
  expect(pageSection("?page=settings&section=javascript:alert(1)")).toBeNull();
});

test("a Develop link opens the page, on a session when it names one; a bad id is left alone", () => {
  expect(parsePanelLink("#develop")).toEqual({ open: "develop" });
  expect(parsePanelLink("#develop=7")).toEqual({ open: "develop", session: 7 });
  expect(parsePanelLink("#develop=0")).toBeNull();
  expect(parsePanelLink("#develop=../x")).toBeNull();
  expect(parsePanelPage("?page=develop")).toBe("develop");
});

test("an order's link opens Orders on that order; a bad id is left alone", () => {
  expect(parsePanelLink("#order=12")).toEqual({ open: "orders", order: 12 });
  expect(parsePanelLink("#order=0")).toBeNull();
  expect(parsePanelLink("#order=abc")).toBeNull();
  expect(parsePanelLink("#group=4")).toEqual({ open: "orders", group: 4 });
  expect(parsePanelLink("#group=x")).toBeNull();
  expect(parsePanelLink("#order=")).toBeNull();
});

test("`#orders=<topic>` opens Orders as `#orders` does", () => {
  expect(parsePanelLink("#orders=5")).toEqual({ open: "orders" });
  expect(parsePanelLink("#orders=")).toEqual({ open: "orders" });
});

test("an Orders page's address may name an order or a group", () => {
  expect(orderPageHref({ order: 12 })).toBe("/?page=orders&order=12");
  expect(orderPageHref({ group: 3 })).toBe("/?page=orders&group=3");
  expect(orderPageHref({})).toBe("/?page=orders");
  expect(pageOrder(orderPageHref({ order: 12 }).slice(1))).toEqual({ order: 12 });
  expect(pageOrder(orderPageHref({ group: 3 }).slice(1))).toEqual({ group: 3 });
  expect(pageOrder("?page=orders")).toBeNull();
  for (const q of ["?page=orders&order=0", "?page=orders&order=abc", "?page=orders&order=1.5", "?page=orders&group=-2", "?page=orders&order="]) expect(pageOrder(q)).toBeNull();
  expect(pageOrder("?page=inbox&order=12")).toBeNull();
});

test("any other fragment is left alone", () => {
  expect(parsePanelLink("")).toBeNull();
  expect(parsePanelLink("#")).toBeNull();
  expect(parsePanelLink("#top")).toBeNull();
  expect(parsePanelLink("#inbox=all")).toBeNull();
  expect(parsePanelLink("#text=hi&chat")).toBeNull();
});

test("a chat link names the agent and a draft, both decoded", () => {
  expect(parsePanelLink("#chat")).toEqual({ open: "chat", agent: null, text: "" });
  expect(parsePanelLink("#chat=space%2Fassistant")).toEqual({ open: "chat", agent: "space/assistant", text: "" });
  expect(parsePanelLink("#chat=notes%2Fwriter&text=%E4%BD%A0%E5%A5%BD%0Aline%202")).toEqual({ open: "chat", agent: "notes/writer", text: "你好\nline 2" });
  expect(parsePanelLink("#chat=&text=hi")).toEqual({ open: "chat", agent: null, text: "hi" });
});

test("a chat link's draft is capped", () => {
  const link = parsePanelLink(`#chat&text=${"a".repeat(MAX_DRAFT + 10)}`);
  expect(link?.open === "chat" && link.text.length).toBe(MAX_DRAFT);
});

test("a link's agent is found by id or by app and name, the local machine first", () => {
  const local = agent("notes/writer", "notes", "writer");
  const peer = agent("peer:box/notes/writer", "notes", "writer", { peer: "box" });
  const other = agent("space/assistant", "space", "assistant");
  expect(linkedAgent([peer, local, other], "notes/writer")).toBe(local);
  expect(linkedAgent([peer, local], "peer:box/notes/writer")).toBe(peer);
  expect(linkedAgent([peer, other], "notes/writer")).toBe(peer);
  expect(linkedAgent([other], "notes/writer")).toBeNull();
});

test("a draft joins what the field holds", () => {
  expect(withDraft("", "hi")).toBe("hi");
  expect(withDraft("  ", "hi")).toBe("hi");
  expect(withDraft("first", "hi")).toBe("first\n\nhi");
});

test("a page address names one built-in window, and nothing else", () => {
  for (const name of ["inbox", "terminal", "settings", "shortcuts", "store", "orders", "develop"] as const) expect(parsePanelPage(pageHref(name).slice(1))).toBe(name);
  expect(parsePanelPage("?lang=zh&page=terminal")).toBe("terminal");
  expect(parsePanelPage("")).toBeNull();
  expect(parsePanelPage("?page=tasks")).toBeNull();
  expect(parsePanelPage("?page=")).toBeNull();
});

test("a chat page names its agent", () => {
  const search = chatHref("david/notes/writer").slice(1);
  expect(parsePanelPage(search)).toBe("chat");
  expect(pageAgent(search)).toBe("david/notes/writer");
  expect(pageAgent("?page=chat")).toBeNull();
  expect(pageAgent("?page=inbox&agent=space/assistant")).toBeNull();
  expect(pageSession(search)).toBeNull();
  const resumed = chatHref("notes/writer", "s 1&x").slice(1);
  expect(pageAgent(resumed)).toBe("notes/writer");
  expect(pageSession(resumed)).toBe("s 1&x");
});

test("page links name the library, a screen by its number, the last screen, or a new one", () => {
  expect(parsePageLink("#library")).toEqual({ to: "library" });
  expect(parsePageLink("#screen=1")).toEqual({ to: "screen", n: 1 });
  expect(parsePageLink("screen=12")).toEqual({ to: "screen", n: 12 });
  expect(parsePageLink("#screen")).toEqual({ to: "screen", n: null });
  expect(parsePageLink("#new-screen")).toEqual({ to: "new-screen" });
  for (const h of ["", "#", "#screen=0", "#screen=x", "#screen=1&x=2", "#libraryx", "#inbox"]) expect(parsePageLink(h)).toBeNull();
  // The window links stay as they were.
  expect(parsePanelLink("#library")).toBeNull();
});

test("inside the panel at /classic a link made for / stays there; any other address is left alone", () => {
  const at = (href: string) => classicAddress(href, "https://hub.example.com");
  expect(at("/#order=12")).toBe("/classic#order=12");
  expect(at("https://hub.example.com/?page=chat&agent=space%2Fdirector&session=s1")).toBe("/classic?page=chat&agent=space%2Fdirector&session=s1");
  expect(at("/#screen=2")).toBe("/classic#screen=2");
  for (const href of ["/", "/#/inbox", "/next", "/pages/", "https://other.example.com/#inbox", "javascript:void 0"]) expect(at(href), href).toBeNull();
});
