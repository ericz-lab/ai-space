import { groupAgents, primaryIds, type Variant } from "./agents.ts";
import { resolveUrl } from "./url.ts";

/**
 * The Space's catalogue as the client's main process reads it: `GET /api/apps`, `/api/agents` and
 * `/api/router`, decoded as the iPhone client does (mobile/ios/AISpace/Core/Catalogue.swift). Every
 * field the client can live without is optional and a malformed row is skipped, so an older or newer
 * server still decodes. The rest of the catalogue is the panel's to read.
 */

export type I18n = Record<string, { title?: string; description?: string }>;

/** Manifest text in the given language: the exact tag, then its primary subtag, then the base. */
export function pickText(base: string, i18n: I18n | undefined, key: "title" | "description", lang: string): string {
  if (!i18n) return base;
  const exact = i18n[lang]?.[key];
  if (exact) return exact;
  for (const [tag, text] of Object.entries(i18n)) if (tag.split("-")[0] === lang && text?.[key]) return text[key]!;
  return base;
}

export type EntryKind = "app" | "agent";

/** Whether an entry can be expected to answer (the iPhone's `Reach`). */
export type Reach = "up" | "down" | "unknown" | "link" | "peer-offline" | "paused";

/** One app or agent, keyed as the panel keys it (`app:<id>`, `agent:<id>`). */
export type Entry = {
  kind: EntryKind;
  ref: string;
  title: string;
  detail?: string;
  i18n?: I18n;
  /** An emoji, an http(s) URL, or a path on the Space. */
  icon?: string;
  peer?: string;
  /** An agent on several machines: every machine's name ("" for this one), the entry standing for them all. */
  machines?: string[];
  /** The page to open: the app's `url`, `{lang}` and `{accent}` not filled in yet. */
  link?: string;
  reach: Reach;
  /** A website added by its link, not an app of the Space's. */
  site?: true;
};

export const entryKey = (e: Pick<Entry, "kind" | "ref">) => `${e.kind}:${e.ref}`;

export type Catalogue = {
  apps: Entry[];
  /** One entry per agent, however many machines have it. */
  agents: Entry[];
  /** The id of every machine's variant of every agent, in the Space's order, each with the id of its entry in `agents`. */
  agentIds: Map<string, string>;
  domain?: string;
  /** Icons of the panel's own tiles (inbox, terminal, settings, ...). */
  builtinIcons: Record<string, string>;
};

export class NotASpaceError extends Error {
  constructor(readonly route: string) {
    super(`${route} did not answer as ai-space does`);
  }
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const i18nOf = (v: unknown): I18n | undefined => (isObj(v) ? (v as I18n) : undefined);

function rows(body: unknown, key: string, route: string): Obj[] {
  if (!isObj(body) || !Array.isArray(body[key])) throw new NotASpaceError(route);
  return (body[key] as unknown[]).filter(isObj);
}

export function decodeCatalogue(raw: { apps: unknown; agents: unknown; router?: unknown }): Catalogue {
  const apps: Entry[] = [];
  for (const a of rows(raw.apps, "apps", "/api/apps")) {
    const id = str(a.id), title = str(a.title), url = str(a.url);
    if (!id || title === undefined || a.hidden === true || a.status === "archived" || !url) continue;
    const peer = str(a.peer);
    const service = isObj(a.service) ? a.service : undefined;
    const reach: Reach =
      a.stale === true ? "peer-offline"
      : a.status === "paused" ? "paused"
      : service ? (service.health === "ok" ? "up" : service.health === "down" ? "down" : "unknown")
      : "link";
    apps.push({ kind: "app", ref: id, title, detail: str(a.description), i18n: i18nOf(a.i18n), icon: str(a.icon), peer, link: url, reach, ...(a.manifestOnly === true ? { site: true } : {}) });
  }

  const variants: (Variant & Pick<Entry, "title" | "detail" | "i18n" | "icon">)[] = [];
  for (const a of rows(raw.agents, "agents", "/api/agents")) {
    const id = str(a.id), app = str(a.app), name = str(a.name), title = str(a.title);
    if (!id || !app || !name || title === undefined) continue;
    variants.push({ id, app, name, title, detail: str(a.description), i18n: i18nOf(a.i18n), icon: str(a.avatar), peer: str(a.peer), stale: a.stale === true });
  }
  // The same agent on several machines is one entry (agents.ts).
  const groups = groupAgents(variants);
  const primaries = primaryIds(groups);
  const agents: Entry[] = groups.map(({ primary: a, machines }) => ({
    kind: "agent",
    ref: a.id,
    title: a.title,
    detail: a.detail,
    i18n: a.i18n,
    icon: a.icon,
    peer: a.peer,
    ...(machines.length > 1 ? { machines: machines.map((m) => m.peer ?? "") } : {}),
    reach: a.stale ? "peer-offline" : "unknown",
  }));

  const domain = isObj(raw.router) && typeof raw.router.domain === "string" && raw.router.domain ? raw.router.domain.toLowerCase() : undefined;
  const builtinIcons: Record<string, string> = {};
  if (isObj(raw.apps) && isObj(raw.apps.builtins)) for (const [k, v] of Object.entries(raw.apps.builtins)) if (typeof v === "string") builtinIcons[k] = v;

  return { apps, agents, agentIds: new Map(variants.map((a) => [a.id, primaries.get(a.id) ?? a.id])), ...(domain ? { domain } : {}), builtinIcons };
}

/**
 * Every entry by its key, an agent also under each of its machines' keys, so a section set
 * to one machine's variant shows the agent's single entry.
 */
export function entriesByKey(c: Catalogue): Map<string, Entry> {
  const byKey = new Map([...c.apps, ...c.agents].map((e) => [entryKey(e), e]));
  for (const [variant, primary] of c.agentIds) {
    const e = byKey.get(`agent:${primary}`);
    if (e && variant !== primary) byKey.set(`agent:${variant}`, e);
  }
  return byKey;
}

/**
 * The page of an app with `{lang}` filled in, resolved against the Space; http(s) only.
 * `{accent}` (docs/ui-kit.md#accent) is filled with nothing: this client follows the desktop's own
 * theme, not one of the panel's, so the page keeps the accent it saved or the kit's default.
 */
export function pageUrl(link: string | undefined, space: string, lang: string): string | undefined {
  if (!link) return undefined;
  const url = resolveUrl(link.replace(/\{lang\}/g, lang).replace(/\{accent\}|%7Baccent%7D/g, ""), space);
  return url && /^https?:\/\//i.test(url) ? url : undefined;
}
