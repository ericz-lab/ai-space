import { afterAll, expect, test } from "bun:test";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { DEFAULT_INTERFACE } from "../../space/interface/types.ts";
import { type Key, type Lang, LangContext, translate } from "../i18n.ts";
import { keyIsElsewhere, PageContext } from "../page-context.ts";
import { pagesSrc } from "../Pages.tsx";
import { Window } from "../Window.tsx";
import All from "./All.tsx";
import { BarItems } from "./AppBar.tsx";
import AppView from "./AppView.tsx";
import { type ShellApi, ShellContext } from "./context.ts";
import { HomeEmpty } from "./Dashboard.tsx";
import { entries } from "./entries.tsx";
import { clampShare, PANE } from "./Pane.tsx";
import { Rail, type RailProps } from "./Rail.tsx";
import { menuPlace } from "./RailMenu.tsx";
import { agent, app, shell, talk } from "./test-lists.ts";

const draw = (node: ReactNode, api: ShellApi = shell(), lang: Lang = "en") =>
  renderToStaticMarkup(
    <LangContext.Provider value={lang}>
      <ShellContext.Provider value={api}>{node}</ShellContext.Provider>
    </LangContext.Provider>,
  );
const noop = () => {};

// Browser globals a test here stands in for; other test files run in the same process without them.
const before = { location: Reflect.get(globalThis, "location"), Element: Reflect.get(globalThis, "Element") };
afterAll(() => void Object.assign(globalThis, before));

const list = (api: ShellApi) => entries({ apps: api.apps, agents: api.agents, dashboards: api.dashboards }, "en", (k: Key) => translate("en", k));
const rail = (over: Partial<RailProps> = {}) => (
  <Rail pins={[]} badges={{}} unread={0} narrow={false} onNarrow={noop} onNew={noop} onSearch={noop} onOpen={noop} entryMenu={() => []} talkMenu={() => []} openMenu={noop} patch={noop} renaming={null} onRenamed={noop} {...over} />
);

test("a rail row says its state in words and names a machine only when it is another one", () => {
  const html = draw(rail(), shell({ conversations: [talk("here", { state: "needs-you" }), talk("david/there", { machine: "david", state: "working" })], machines: [{ name: "david", online: false, heardAt: 1 }] }));
  expect(html).toContain('aria-label="Needs you"');
  expect(html.match(/sh-machine/g)).toHaveLength(1);
  expect(html).toContain('sh-row offline');
});

test("the rail starts with as many conversations as the interface says and offers more", () => {
  const { recent } = DEFAULT_INTERFACE.layout;
  const many = Array.from({ length: recent + 1 }, (_, i) => talk(`c${i}`));
  const more = translate("en", "shell.showMore");
  const html = draw(rail(), shell({ conversations: many }));
  expect(html.match(/class="sh-row"/g)).toHaveLength(recent);
  expect(html).toContain(more);
  expect(html.match(/class="sh-label" dir="auto"/g)).toHaveLength(recent);
  expect(draw(rail(), shell({ conversations: many.slice(1) }))).not.toContain(more);
  expect(draw(rail({ layout: { ...DEFAULT_INTERFACE.layout, recent: 3 } }), shell({ conversations: many })).match(/class="sh-row"/g)).toHaveLength(3);
});

test("a long list of pinned entries shows a part that scrolls and offers all; a short one is whole, a narrow rail's only scrolls", () => {
  const names = Array.from({ length: 12 }, (_, i) => `app${i}`);
  const api = shell({ apps: names.map((n) => app(n)), rail: names.map((n) => `app:${n}`) });
  const pins = list(api).filter((e) => e.ref.startsWith("app:"));
  const all = translate("en", "shell.showAll", { n: 12 });
  const long = draw(rail({ pins }), api);
  expect(long).toContain("sh-rows folded");
  expect(long).toContain(all);
  // Every row is there: the part is scrolled, and the keyboard and a screen reader reach them all.
  expect(long).toContain("#/app/app11");
  const short = draw(rail({ pins: pins.slice(0, 8) }), api);
  expect(short).not.toContain("folded");
  expect(short).not.toContain(all);
  const narrow = draw(rail({ pins, narrow: true }), api);
  expect(narrow).toContain("sh-rows folded");
  expect(narrow).toContain("#/app/app11");
  expect(narrow).not.toContain(all);
});

test("a narrow rail keeps the pins, hides the conversations and shows that one waits", () => {
  const api = shell({ apps: [app("todo")], rail: ["app:todo"], conversations: [talk("c1", { state: "needs-you" })] });
  const html = draw(rail({ narrow: true, pins: list(api).filter((e) => e.ref === "app:todo") }), api);
  expect(html).toContain("#/app/todo");
  expect(html).not.toContain("#/talk/c1");
  expect(html).toContain("sh-dot");
});

test("what the rail hides leaves it, New, Search and Settings never do, and a hidden conversation that waits marks Search", () => {
  const layout = { ...DEFAULT_INTERFACE.layout, hide: ["recent" as const, "all" as const, "inbox" as const] };
  const html = draw(rail({ layout, unread: 2 }), shell({ conversations: [talk("c1", { state: "needs-you" })] }));
  for (const gone of ["#/talk/c1", "#/all", "#/inbox"]) expect(html).not.toContain(`"${gone}"`);
  for (const key of ["shell.new", "shell.search", "settings.title"] as const) expect(html).toContain(translate("en", key));
  expect(html).toContain("sh-dot");
});

test("All shows a section per kind, new app and dashboard first, and filters every section at once", () => {
  const api = shell({ apps: [app("gems", { title: "Gems" }), app("todo", { title: "To-do" })], agents: [agent("space/director")], rail: ["app:todo"] });
  const page = (initialQuery: string) => draw(<All entries={list(api)} badges={{}} onOpen={noop} onPin={noop} entryMenu={() => []} openMenu={noop} onNewApp={noop} onNewDashboard={noop} initialQuery={initialQuery} />, api);
  const whole = page("");
  for (const k of ["shell.apps", "shell.agents", "shell.dashboards", "shell.tools"] as const) expect(whole).toContain(`<h2>${translate("en", k)}<`);
  expect(whole.indexOf(translate("en", "shell.newApp"))).toBeLessThan(whole.indexOf("#/app/gems"));
  const some = page("gem");
  expect(some).toContain("#/app/gems");
  expect(some).not.toContain("#/app/todo");
  expect(some).not.toContain(translate("en", "shell.newApp"));
});

test("All: the assistants a person talks to are tiles; the ones that help in the background are a list that says what each does", () => {
  const api = shell({ agents: [agent("space/assistant"), agent("todo/planner"), agent("space/page-editor"), agent("space/ui-fixer"), agent("space/engineer", { description: "Changes an app." }), agent("space/director"), agent("david/space/engineer", { peer: "david" })], rail: ["agent:space/engineer"] });
  const page = (q = "") => draw(<All entries={list(api)} badges={{ "agent:space/director": 2 }} onOpen={noop} onPin={noop} entryMenu={() => []} openMenu={noop} onNewApp={noop} onNewDashboard={noop} initialQuery={q} />, api);
  const [tiles = "", helpers = ""] = page().split(translate("en", "shell.helpers").split(" · ")[0]!);
  for (const a of ["space%2Fassistant", "todo%2Fplanner"]) expect([tiles.includes(a), helpers.includes(`${a}"`)]).toEqual([true, false]);
  const rows = [...helpers.matchAll(/<li class="sh-helper".*?<\/li>/g)].map((m) => m[0]);
  expect(rows.map((r) => /space%2F([a-z-]+)/.exec(r)?.[1])).toEqual(["director", "engineer", "ui-fixer", "page-editor"]);
  expect(rows[1]).toContain("Changes an app.");
  expect(rows[0]).toContain('<b class="sh-count">2</b>');
  // Only the Director and the Engineer are offered for the sidebar.
  expect(rows.map((r) => /<button.*?>([^<]+)<\/button>/.exec(r)?.[1])).toEqual([translate("en", "shell.toRail"), translate("en", "shell.fromRail"), undefined, undefined]);
  expect(page("planner")).not.toContain("sh-helper");
  expect(page("engineer")).toContain("sh-helper");
});

const view = (over: Parameters<typeof app>[1], api: Partial<ShellApi> = {}) => {
  Object.assign(globalThis, { location: new URL("https://hub.example.com/next") });
  const a = app("todo", { title: "To-do", ...over });
  return draw(<AppView id="todo" onTalk={noop} />, shell({ apps: [a], appUrl: () => a.url, ...api }));
};

test("an app is framed; one that refuses frames offers a tab in one line, and never a dead frame", () => {
  expect(view({})).toContain('<iframe name="space-bar light" class="sh-frame" src="https://todo.example.com/"');
  // An installed package goes through its framed entry, in a sandbox that cannot send this page elsewhere; its tab keeps the plain one.
  const packaged = view({ url: "/_space/apps/todo?lang=en" });
  expect(packaged).toContain('src="/_space/apps/todo?lang=en&amp;frame=1"');
  expect(packaged).toContain('href="/_space/apps/todo?lang=en" target="_blank"');
  expect(packaged.match(/sandbox="([^"]*)"/)?.[1]).not.toContain("top-navigation");
  expect(packaged.match(/ allow="([^"]*)"/)?.[1]).toBe("clipboard-write *; fullscreen *");
  const own = view({ url: "/_space/open/todo" });
  expect(own).not.toContain("<iframe");
  expect(own).toContain('href="/_space/open/todo" target="_blank"');
  expect(own).toContain(translate("en", "shell.app.ownTab", { name: "To-do" }));
});

test("an app has a way back once the shell was somewhere else before it", () => {
  const was = Reflect.get(globalThis, "navigation"), entry = (hash: string, index: number) => ({ url: `https://hub.example.com/${hash}`, key: hash, index });
  const entries = [entry("#/app/signal-desk", 0), entry("#/app/todo", 1)];
  try {
    Object.assign(globalThis, { navigation: { currentEntry: entries[1], entries: () => entries } });
    expect(view({})).toContain("sh-back");
    Object.assign(globalThis, { navigation: { currentEntry: entries[0], entries: () => entries } });
    expect(view({})).not.toContain("sh-back");
  } finally {
    Object.assign(globalThis, { navigation: was });
  }
});

test("an app missing from the lists is looked for again before it is called gone, and an unreachable machine is named", () => {
  const gone = translate("en", "shell.app.gone");
  expect(view({}, { apps: [], loaded: true })).not.toContain(gone);
  expect(view({}, { apps: [], loaded: false })).not.toContain(gone);
  expect(view({ peer: "david", stale: true })).toContain(translate("en", "shell.app.offline", { name: "david" }));
});

test("the pane's edge stops where both sides are still usable", () => {
  expect([0, 0.5, 1, Number.NaN].map(clampShare)).toEqual([PANE.min, 0.5, PANE.max, PANE.share]);
});

test("a menu stays on the page: moved left at the right edge, above the pointer at the foot", () => {
  const box = { w: 200, h: 180 }, page = { w: 1000, h: 800 };
  expect(menuPlace({ x: 100, y: 100 }, box, page)).toEqual({ left: 100, top: 100 });
  expect(menuPlace({ x: 990, y: 790 }, box, page)).toEqual({ left: 792, top: 610 });
});

test("an embedded window leaves the keys of the shell around it alone", () => {
  class El {
    body: El | null = null;
    get ownerDocument() {
      return { body: this.body };
    }
  }
  Object.assign(globalThis, { Element: El });
  const target = new El() as unknown as Element, own = { contains: () => true }, other = { contains: () => false };
  expect(keyIsElsewhere({ page: "orders", embedded: true }, other, target)).toBe(true);
  expect(keyIsElsewhere({ page: "orders", embedded: true }, own, target)).toBe(false);
  expect(keyIsElsewhere({ page: "orders" }, other, target)).toBe(false);
});

test("the system bar draws an app's controls in its own order: the way back, words, places, search, then actions", () => {
  const html = draw(
    <BarItems
      send={noop}
      items={[
        { id: "add", kind: "button", label: "Add", text: "Add", role: "main" },
        { id: "q", kind: "search", label: "Find" },
        { id: "view", kind: "tabs", label: "", options: [{ id: "a", label: "All", on: true }, { id: "b", label: "Done", on: false }] },
        { id: "where", kind: "note", label: "<Kyoto>" },
        { id: "out", kind: "button", label: "Library", role: "back" },
        { id: "site", kind: "button", label: "Site", text: "Site", href: "javascript:alert(1)" },
      ]}
    />,
  );
  const at = ['aria-label="Library"', "&lt;Kyoto&gt;", 'aria-pressed="true"', 'type="search"', "primary"].map((s) => html.indexOf(s));
  expect(at.every((n) => n > 0)).toBe(true);
  expect([...at].sort((a, b) => a - b)).toEqual(at);
  expect(html).not.toContain("javascript:");
  expect(draw(<BarItems send={noop} items={[]} />)).toBe("");
});

test("a built-in page has its icon, name and controls in one head", () => {
  const shown = draw(
    <PageContext.Provider value={{ page: "pages", embedded: true, icon: <i id="mark" /> }}>
      <Window open onClose={noop} size="xl" title="W-Pages" bar={<i id="controls" />}>
        <p />
      </Window>
    </PageContext.Provider>,
  );
  expect(shown.match(/id="(mark|controls)"|<h2/g)).toEqual(['id="mark"', "<h2", 'id="controls"']);
  expect(pagesSrc({ lang: "en", scheme: "dark", accent: "x", shell: true })).toContain("shell=1");
  expect(pagesSrc({ lang: "en", scheme: "dark", accent: "x" })).not.toContain("shell=1");
});

test("an empty Home names where its first card comes from, and offers what is here only when something is", () => {
  const say = (k: Key) => translate("en", k);
  const html = draw(<HomeEmpty fills={false} />);
  for (const k of ["board.home.title", "board.home.text", "board.home.store", "board.home.ask"] as const) expect(html).toContain(say(k).replace("'", "&#x27;"));
  expect(html).not.toContain(say("board.home.add"));
  expect(draw(<HomeEmpty fills={false} onAdd={noop} />)).toContain(say("board.home.add"));
  // Said only where it is so: not on a Home the person emptied.
  expect(html).not.toContain(say("board.home.fills"));
  expect(draw(<HomeEmpty fills />)).toContain(say("board.home.fills"));
});
