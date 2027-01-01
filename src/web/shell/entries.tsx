/**
 * Everything the shell can open, one entry each (docs/unified-shell.md): apps, agents, dashboards,
 * the built-in tools, settings sections and conversations, with an icon each: the panel's own are line
 * drawings, an app has its picture. The rail, Search and All read the same list.
 */
import type { ConversationView } from "../../space/conversations/types.ts";
import { type DashboardView, boardTitle } from "../../space/dashboards/types.ts";
import { BUILTIN_MARKS, markOfIcon } from "../../space/agents/builtin-marks.ts";
import type { AgentInfo, AppInfo } from "../api.ts";
import { type AgentGroup, groupAgents, groupKeyOf, preferredMachine } from "../agent-groups.ts";
import { Glyph, type GlyphName } from "../Glyph.tsx";
import { type I18n, type Key, type Lang, keyTexts, localized, searchKeyText, searchText } from "../i18n.ts";
import { BUILTIN_PAGES, isBuiltin } from "../screens.ts";
import { type HostGroup, hostKey } from "../settings-host.ts";
import { SECTION_LABEL, SectionIcon, type SettingsSection, hostIcon } from "../SettingsNav.tsx";
import { Icon } from "../Tiles.tsx";
import { type Route, TOOLS, type Tool } from "./route.ts";
import { talkTitle } from "./talk-title.ts";

export type EntryKind = "app" | "agent" | "dashboard" | "tool" | "settings" | "talk";

export type Entry = {
  /** `app:<id>`, `agent:<id>`, `dashboard:<id>`, `builtin:<name>`: what the rail keeps; `settings:<section>` and `talk:<id>` for Search only. */
  ref: string;
  kind: EntryKind;
  id: string;
  title: string;
  /** What an agent does, in a line. */
  about?: string;
  /** Its names in every language and its id, and all a search reads (shortcuts/ranking.ts). */
  names: string[];
  text: string;
  /** Where it opens. */
  route: Route;
  /** The machine it is on, when that is another one. */
  peer?: string;
  /** That machine does not answer. */
  stale?: boolean;
  icon: string;
  fallback: string;
};

const titles = (x: { title: string; i18n?: I18n }) => [x.title, ...Object.values(x.i18n ?? {}).map((e) => e.title)].filter((n): n is string => !!n);
const said = (x: { title: string; description?: string; i18n?: I18n }, id: string) => ({ names: [...titles(x), id], text: `${searchText(x)} ${id}` });
const on = (x: { peer?: string; stale?: boolean }) => ({ ...(x.peer ? { peer: x.peer } : {}), ...(x.stale ? { stale: true } : {}) });

/** An app's own agent: the first it declares, else its assistant (docs/unified-shell.md, `<app>/assistant`). */
export function appAgent(app: AppInfo): { at: "start"; agent: string; machine?: string } {
  return { at: "start", agent: `${app.name}/${app.agents[0]?.name ?? "assistant"}`, ...(app.peer ? { machine: app.peer } : {}) };
}

/**
 * Whether a conversation can begin with the app's agent. An app another Space shares lists one only while that Space lets
 * this one talk with it (peers/serve.ts `talksWith`); a shared page alone has none.
 */
export const canTalk = (app: AppInfo, agents: AgentInfo[]): boolean => !app.connection || agents.some((a) => a.app === app.name && a.peer !== undefined && a.peer === app.peer);

/** An assistant the Space gives an app that declares no agent: part of its app, not an entry of its own. */
const isImplicit = (a: AgentInfo, apps: AppInfo[]) => a.name === "assistant" && a.app !== "space" && apps.some((x) => x.name === a.app && x.peer === a.peer && x.agents.length === 0);

/** The agents the shell lists, one per agent whatever the number of machines it runs on. */
export const listedAgents = (agents: AgentInfo[], apps: AppInfo[]): AgentGroup[] => groupAgents(agents.filter((a) => !a.away && !isImplicit(a, apps)));

export const appEntry = (a: AppInfo, lang: Lang): Entry => ({ ref: `app:${a.id}`, kind: "app", id: a.id, title: localized(lang, a).title, ...said(a, a.id), route: { at: "app", id: a.id }, ...on(a), icon: a.icon, fallback: a.title.slice(0, 1) });

function agentEntry(g: AgentGroup, lang: Lang): Entry {
  const a = g.primary, open = preferredMachine(g), { title, description } = localized(lang, a);
  return { ref: `agent:${a.id}`, kind: "agent", id: a.id, title, ...(description ? { about: description } : {}), ...said(a, a.id), route: { at: "start", agent: groupKeyOf(open), ...(open.peer ? { machine: open.peer } : {}) }, ...on(a), icon: a.avatar, fallback: a.title.slice(0, 1) };
}

const dashboardEntry = (d: DashboardView, lang: Lang): Entry => ({ ref: `dashboard:${d.id}`, kind: "dashboard", id: d.id, title: boardTitle(d, lang === "zh"), names: [boardTitle(d, true), boardTitle(d, false), d.id], text: `${boardTitle(d, true)} ${boardTitle(d, false)}`, route: { at: "dashboard", id: d.id }, icon: "", fallback: "" });

/** The tasks list has no tile in the old panel, so it is named here. */
const toolTitle = (name: Tool | "inbox" | "settings"): Key => (isBuiltin(name) ? BUILTIN_PAGES[name].title : "tasks.title");

export function toolEntry(name: Tool | "inbox" | "settings", t: (k: Key) => string): Entry {
  const title = toolTitle(name);
  return { ref: `builtin:${name}`, kind: "tool", id: name, title: t(title), names: [...keyTexts(title), name], text: `${isBuiltin(name) ? searchKeyText(title, BUILTIN_PAGES[name].blurb) : searchKeyText(title)} ${name}`, route: name === "inbox" || name === "settings" ? { at: name } : { at: "tool", name }, icon: "", fallback: "" };
}

const settingsEntry = (s: SettingsSection, t: (k: Key) => string): Entry => ({ ref: `settings:${s}`, kind: "settings", id: s, title: t(SECTION_LABEL[s]), names: keyTexts(SECTION_LABEL[s]), text: searchKeyText(SECTION_LABEL[s], "settings.title"), route: { at: "settings", section: s }, icon: "", fallback: "" });

/** All itself, which Search can reach and the shell can open on; All does not list it. */
export const pageOfAll = (t: (k: Key) => string): Entry => ({ ref: "builtin:all", kind: "tool", id: "all", title: t("shell.all"), names: [...keyTexts("shell.all"), "all"], text: searchKeyText("shell.all"), route: { at: "all" }, icon: "", fallback: "" });

/** The work on every machine (docs/work.md), found by Search; the rail has a row of its own for it. */
export const pageOfWork = (t: (k: Key) => string): Entry => ({ ref: "builtin:work", kind: "tool", id: "work", title: t("work.title"), names: [...keyTexts("work.title"), "work"], text: searchKeyText("work.title", "work.waiting", "work.running"), route: { at: "work" }, icon: "", fallback: "" });

export const talkEntry = (c: ConversationView, untitled: string): Entry => ({ ref: `talk:${c.id}`, kind: "talk", id: c.id, title: talkTitle(c) || untitled, names: [c.title], text: `${c.title} ${c.agent} ${c.app ?? ""}`, route: { at: "talk", id: c.id }, ...(c.machine ? { peer: c.machine } : {}), icon: "", fallback: "" });

export type EntryLists = { apps: AppInfo[]; agents: AgentInfo[]; dashboards: DashboardView[] };

/** What the rail can hold and All shows: apps, agents, dashboards and tools, the Inbox and Settings last (the rail's foot has them). */
export function entries(lists: EntryLists, lang: Lang, t: (k: Key) => string): Entry[] {
  return [
    ...lists.apps.map((a) => appEntry(a, lang)),
    ...listedAgents(lists.agents, lists.apps).map((g) => agentEntry(g, lang)),
    ...lists.dashboards.map((d) => dashboardEntry(d, lang)),
    ...TOOLS.map((x) => toolEntry(x, t)),
    toolEntry("inbox", t),
    toolEntry("settings", t),
  ];
}

export const settingsEntries = (sections: SettingsSection[], t: (k: Key) => string) => sections.map((s) => settingsEntry(s, t));

/** The desktop client's own sections, found as the Space's are. */
export const clientEntries = (g: HostGroup): Entry[] => g.items.map((i) => ({ ref: `settings:${hostKey(g.id, i.id)}`, kind: "settings", id: hostKey(g.id, i.id), title: i.title, names: [i.title, i.id], text: `${i.title} ${g.title} ${i.id} ${searchKeyText("settings.desktopClient", "settings.title")}`, route: { at: "settings", section: hostKey(g.id, i.id) }, icon: i.icon ?? "", fallback: "" }));

/** The rail's refs as entries, in order; one whose app, agent or dashboard is gone is left out (and kept in the list, for a machine that comes back). */
export function pinnedEntries(rail: string[], all: Entry[], agents: AgentInfo[]): Entry[] {
  const byRef = new Map(all.map((e) => [e.ref, e]));
  // An agent pinned as another machine's variant is the one entry that stands for the agent.
  const variant = (ref: string) => {
    const a = agents.find((x) => `agent:${x.id}` === ref);
    return a && all.find((e) => e.kind === "agent" && agents.some((x) => x.id === e.id && groupKeyOf(x) === groupKeyOf(a)));
  };
  return rail.flatMap((ref) => {
    const e = byRef.get(ref) ?? variant(ref);
    return e ? [e.ref === ref ? e : { ...e, ref }] : [];
  });
}

/** Whether an entry is the page shown: the rail's and All's `aria-current`. */
export function isCurrent(e: Entry, r: Route): boolean {
  if (e.route.at !== r.at) return false;
  if (r.at === "start") return !!r.agent && e.route.at === "start" && e.route.agent === r.agent;
  if (r.at === "tool") return e.route.at === "tool" && e.route.name === r.name;
  return !("id" in r) || ("id" in e.route && e.route.id === r.id);
}

/** A built-in agent's mark in the text's colour. */
export const AgentGlyph = ({ name }: { name: string }) => (
  // The drawings are constants of ours (builtin-marks.ts), never a person's or an app's.
  <svg className="sh-glyph" viewBox="4 4 56 56" fill="none" stroke="currentColor" strokeWidth="4.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" dangerouslySetInnerHTML={{ __html: BUILTIN_MARKS[name] ?? "" }} />
);

const TOOL_GLYPHS: Record<Tool | "inbox" | "settings" | "all" | "work", GlyphName> = { all: "grid", work: "task", store: "store", orders: "goal", develop: "branch", pages: "web", shortcuts: "keyboard", terminal: "bash", desktop: "screen", tasks: "calendar", inbox: "inbox", settings: "sliders" };
/** Always the drawing, whatever the icon pack holds: a pack that covers two tools of eight would set those two apart. */
const toolGlyph = (id: string): GlyphName | undefined => Object.entries(TOOL_GLYPHS).find(([k]) => k === id)?.[1];

/** The panel's own things (dashboards, tools, built-in agents) are line drawings in the text's colour; only an app brings a picture. */
function Drawing({ entry: e }: { entry: Pick<Entry, "kind" | "id" | "icon" | "fallback"> }) {
  if (e.kind === "dashboard") return <Glyph name="dashboard" size={16} weight={1.3} />;
  if (e.kind === "talk") return <Glyph name="topics" size={16} />;
  if (e.kind === "settings" && e.id.includes(":")) return hostIcon(e.icon);
  if (e.kind === "settings") return <SectionIcon name={e.id as SettingsSection} />;
  const tool = e.kind === "tool" ? toolGlyph(e.id) : undefined;
  if (tool) return <Glyph name={tool} size={16} weight={1.3} />;
  const mark = e.kind === "agent" ? markOfIcon(e.icon) : undefined;
  return mark ? <AgentGlyph name={mark} /> : null;
}

/** An entry's icon; its box's size is the place's (shell.css). Decorative: the name stands beside it. */
export function EntryIcon({ entry: e }: { entry: Pick<Entry, "kind" | "id" | "icon" | "fallback"> }) {
  const drawing = Drawing({ entry: e });
  return (
    <span className={`sh-icon ${e.kind}${drawing ? " drawn" : ""}`} aria-hidden="true">
      {drawing ?? (e.icon ? <Icon icon={e.icon} fallback={e.fallback} /> : <Glyph name="plan" size={16} />)}
    </span>
  );
}
