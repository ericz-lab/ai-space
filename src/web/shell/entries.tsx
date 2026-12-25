/**
 * Everything the shell can open, one entry each (docs/unified-shell.md): apps, agents, dashboards,
 * the built-in tools, settings sections and conversations, with the icon that says which it is: a
 * square is an app or a tool, a circle an agent, a small grid a dashboard. The rail, Search and All
 * read the same list.
 */
import type { ConversationView } from "../../space/conversations/types.ts";
import { type DashboardView, boardTitle } from "../../space/dashboards/types.ts";
import type { BuiltinIcons } from "../../space/panel/builtin-icons.ts";
import type { AgentInfo, AppInfo } from "../api.ts";
import { type AgentGroup, groupAgents, groupKeyOf, preferredMachine } from "../agent-groups.ts";
import { Glyph } from "../Glyph.tsx";
import { type I18n, type Key, type Lang, keyTexts, localized, searchKeyText, searchText } from "../i18n.ts";
import { BUILTIN_PAGES, isBuiltin } from "../screens.ts";
import { SECTION_LABEL, SectionIcon, type SettingsSection } from "../SettingsNav.tsx";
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

/** An assistant the Space gives an app that declares no agent: part of its app, not an entry of its own. */
const isImplicit = (a: AgentInfo, apps: AppInfo[]) => a.name === "assistant" && a.app !== "space" && apps.some((x) => x.name === a.app && x.peer === a.peer && x.agents.length === 0);

/** The agents the shell lists, one per agent whatever the number of machines it runs on. */
export const listedAgents = (agents: AgentInfo[], apps: AppInfo[]): AgentGroup[] => groupAgents(agents.filter((a) => !isImplicit(a, apps)));

export const appEntry = (a: AppInfo, lang: Lang): Entry => ({ ref: `app:${a.id}`, kind: "app", id: a.id, title: localized(lang, a).title, ...said(a, a.id), route: { at: "app", id: a.id }, ...on(a), icon: a.icon, fallback: a.title.slice(0, 1) });

function agentEntry(g: AgentGroup, lang: Lang): Entry {
  const a = g.primary, open = preferredMachine(g);
  return { ref: `agent:${a.id}`, kind: "agent", id: a.id, title: localized(lang, a).title, ...said(a, a.id), route: { at: "start", agent: groupKeyOf(open), ...(open.peer ? { machine: open.peer } : {}) }, ...on(a), icon: a.avatar, fallback: a.title.slice(0, 1) };
}

const dashboardEntry = (d: DashboardView, lang: Lang): Entry => ({ ref: `dashboard:${d.id}`, kind: "dashboard", id: d.id, title: boardTitle(d, lang === "zh"), names: [boardTitle(d, true), boardTitle(d, false), d.id], text: `${boardTitle(d, true)} ${boardTitle(d, false)}`, route: { at: "dashboard", id: d.id }, icon: "", fallback: "" });

/** The tasks list has no tile in the old panel, so it is named here. */
const toolTitle = (name: Tool | "inbox" | "settings"): Key => (isBuiltin(name) ? BUILTIN_PAGES[name].title : "tasks.title");

export function toolEntry(name: Tool | "inbox" | "settings", builtins: BuiltinIcons, t: (k: Key) => string): Entry {
  const title = toolTitle(name);
  return { ref: `builtin:${name}`, kind: "tool", id: name, title: t(title), names: [...keyTexts(title), name], text: `${isBuiltin(name) ? searchKeyText(title, BUILTIN_PAGES[name].blurb) : searchKeyText(title)} ${name}`, route: name === "inbox" || name === "settings" ? { at: name } : { at: "tool", name }, icon: isBuiltin(name) ? builtins[name] : "", fallback: "" };
}

const settingsEntry = (s: SettingsSection, t: (k: Key) => string): Entry => ({ ref: `settings:${s}`, kind: "settings", id: s, title: t(SECTION_LABEL[s]), names: keyTexts(SECTION_LABEL[s]), text: searchKeyText(SECTION_LABEL[s], "settings.title"), route: { at: "settings", section: s }, icon: "", fallback: "" });

export const talkEntry = (c: ConversationView, untitled: string): Entry => ({ ref: `talk:${c.id}`, kind: "talk", id: c.id, title: talkTitle(c) || untitled, names: [c.title], text: `${c.title} ${c.agent} ${c.app ?? ""}`, route: { at: "talk", id: c.id }, ...(c.machine ? { peer: c.machine } : {}), icon: "", fallback: "" });

export type EntryLists = { apps: AppInfo[]; agents: AgentInfo[]; dashboards: DashboardView[]; builtins: BuiltinIcons };

/** What the rail can hold and All shows: apps, agents, dashboards and tools, the Inbox and Settings last (the rail's foot has them). */
export function entries(lists: EntryLists, lang: Lang, t: (k: Key) => string): Entry[] {
  return [
    ...lists.apps.map((a) => appEntry(a, lang)),
    ...listedAgents(lists.agents, lists.apps).map((g) => agentEntry(g, lang)),
    ...lists.dashboards.map((d) => dashboardEntry(d, lang)),
    ...TOOLS.map((x) => toolEntry(x, lists.builtins, t)),
    toolEntry("inbox", lists.builtins, t),
    toolEntry("settings", lists.builtins, t),
  ];
}

export const settingsEntries = (sections: SettingsSection[], t: (k: Key) => string) => sections.map((s) => settingsEntry(s, t));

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

/** A small page of cards, in the theme's own colours: every dashboard's mark. */
const DashboardMark = () => (
  <svg viewBox="0 0 24 24" aria-hidden="true">
    <rect x="4" y="5" width="9" height="6.5" rx="1.6" fill="var(--accent)" />
    <rect x="15" y="5" width="5" height="6.5" rx="1.6" fill="var(--warning)" />
    <rect x="4" y="13.5" width="5" height="5.5" rx="1.6" fill="var(--danger)" />
    <rect x="11" y="13.5" width="9" height="5.5" rx="1.6" fill="var(--success)" />
  </svg>
);

/** An entry's icon; its box's size is the place's (shell.css). Decorative: the name stands beside it. */
export function EntryIcon({ entry: e }: { entry: Pick<Entry, "kind" | "id" | "icon" | "fallback"> }) {
  return (
    <span className={`sh-icon ${e.kind}`} aria-hidden="true">
      {e.kind === "dashboard" ? <DashboardMark /> : e.kind === "talk" ? <Glyph name="topics" size={16} /> : e.kind === "settings" ? <SectionIcon name={e.id as SettingsSection} /> : e.icon ? <Icon icon={e.icon} fallback={e.fallback} /> : <Glyph name="plan" size={16} />}
    </span>
  );
}
