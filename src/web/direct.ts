import { createContext, useContext, useEffect, useMemo, useState } from "react";
import { withLang, type Lang } from "./i18n.ts";
import { type KV, browserStorage } from "./storage.ts";
import { withAccent } from "./theme.ts";

/**
 * Opening the apps of this computer directly (docs/router.md#the-direct-origin). A Space with the
 * direct origin on gives each of its apps a `direct` site, an https name that resolves to 127.0.0.1
 * and so reaches that machine only from a browser on it. When this browser opted in, the panel asks
 * one direct site per Space for `/_space/direct`; a Space whose answer carries its own id is the
 * machine this browser runs on, and its app links go to the direct origin instead of out through the
 * tunnel and back. A shared package of that Space opens with `?local=1`, so its owner issues the
 * ticket on its own direct origin. Off by default: the probe makes Chromium ask once for access to
 * the local network, which must not surprise a viewer on another device.
 *
 * The mesh road (docs/router.md#the-mesh-origin) works the same way, with its own opt-in: a Space with the mesh origin up
 * gives its packages a `mesh` site, a name that resolves to that machine's mesh address and so reaches it only from a device
 * on the mesh. The panel asks one per Space for `/_space/mesh`; a package entry of a Space whose answer carries its own id
 * gets `mesh=1`, so its owner issues the ticket on its mesh origin. A Space confirmed as this very machine by the direct probe
 * keeps `local=1` and gets no `mesh=1`.
 */

/** `open`: this panel's entry that opens the app signed in on its direct origin, for its assistant (one of this panel's own Space's apps only). */
export type DirectSite = { url: string; space: string; open?: string };
/** A package's site on its Space's mesh origin and that Space's id (api.ts `AppInfo.mesh`). */
export type MeshSite = { url: string; space: string };
/** What the module reads of an app view (api.ts `AppInfo`). */
export type DirectApp = { url?: string; peer?: string; connection?: string; spaceId?: string; direct?: DirectSite; mesh?: MeshSite };

export const DIRECT_KEY = "space-direct-open";
export const MESH_KEY = "space-mesh-open";
/** How long a probe's answer holds; after that a tab that becomes visible asks again. */
export const PROBE_TTL_MS = 5 * 60_000;
const PROBE_TIMEOUT_MS = 3000;

const store = (): KV | undefined => browserStorage() ?? undefined;

/** This browser's choice (`key`: the direct or the mesh setting); off when unset or when storage is blocked. */
export function loadDirectOpen(kv: KV | undefined = store(), key = DIRECT_KEY): boolean {
  try {
    return kv?.getItem(key) === "on";
  } catch {
    return false;
  }
}
export function saveDirectOpen(on: boolean, kv: KV | undefined = store(), key = DIRECT_KEY): void {
  try {
    if (on) kv?.setItem(key, "on");
    else kv?.removeItem(key);
  } catch {
    /* storage blocked: the choice lasts for this page only */
  }
}
export const loadMeshOpen = (kv: KV | undefined = store()): boolean => loadDirectOpen(kv, MESH_KEY);
export const saveMeshOpen = (on: boolean, kv: KV | undefined = store()): void => saveDirectOpen(on, kv, MESH_KEY);

const LOOPBACK = /^(localhost|.*\.localhost|127(\.\d{1,3}){3}|\[::1\])$/i;

/** A page that may probe: https (a direct site is https, and http would be mixed content), and not already on loopback, which opens apps there itself. */
export function probeAllowed(loc: { protocol: string; hostname: string }): boolean {
  return loc.protocol === "https:" && !LOOPBACK.test(loc.hostname);
}

/** The probe's path on each road's sites. */
export type Road = "direct" | "mesh";
const PROBE_PATH: Record<Road, string> = { direct: "/_space/direct", mesh: "/_space/mesh" };

/** One direct (or mesh) url per Space: the first app's. */
export function probeTargets(apps: DirectApp[], road: Road = "direct"): Map<string, string> {
  const out = new Map<string, string>();
  for (const a of apps) {
    const site = road === "mesh" ? a.mesh : a.direct;
    if (site && !out.has(site.space)) out.set(site.space, site.url);
  }
  return out;
}

/** True when the direct (or mesh) site at `url` answers `space`'s id; any failure (a refusal, no answer, another Space) is false. */
export async function probeSpace(space: string, url: string, fetchImpl: typeof fetch = fetch, road: Road = "direct"): Promise<boolean> {
  try {
    const r = await fetchImpl(new URL(PROBE_PATH[road], url), { cache: "no-store", signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
    if (!r.ok) return false;
    const body = (await r.json()) as { spaceId?: unknown } | null;
    return body?.spaceId === space;
  } catch {
    return false;
  }
}

const ORIGIN = /^(https?:\/\/[^/?#]*)(.*)$/is;
const originOf = (s: string): string | undefined => {
  try {
    return new URL(s).origin;
  } catch {
    return undefined;
  }
};
/** `url` with `name=1` in its query (before any hash), unless it is there already. */
const withFlag = (url: string, name: "local" | "mesh"): string => {
  const hash = url.indexOf("#");
  const [head, tail] = hash < 0 ? [url, ""] : [url.slice(0, hash), url.slice(hash)];
  return new RegExp(`[?&]${name}=1(&|$)`).test(head) ? url : `${head}${head.includes("?") ? "&" : "?"}${name}=1${tail}`;
};
const withLocal = (url: string): string => withFlag(url, "local");
/** The connection id of a package entry of a connected Space (`/_space/connections/<id>/apps/…`), else undefined. */
const entryConnection = (url: string): string | undefined => {
  const c = /^\/_space\/connections\/([^/?#]+)\/apps\//.exec(url);
  return c ? decodeURIComponent(c[1]!) : undefined;
};

/**
 * The link rewriter for the Spaces `confirmed` as this browser's machine: a url on the public origin of one of
 * their apps moves to that app's direct origin, the rest of it (path, query, placeholders) unchanged; a package's
 * entry (`/_space/connections/<id>/apps/…` of a connection to such a Space, or `/_space/apps/…` when it is this
 * panel's own Space) gets `local=1`. An app of this panel's own Space whose view names an `open` entry (it has an
 * assistant, docs/assistant.md#signing-in-on-the-direct-origin) goes through that entry instead, which signs this browser
 * in on the direct origin; a peer's app has none, and opens on its direct origin without the assistant. Everything else
 * is returned as it is.
 */
export function directLinks(apps: DirectApp[], confirmed: ReadonlySet<string>): (url: string) => string {
  if (!confirmed.size) return (url) => url;
  const origins = new Map<string, string>();
  const opens = new Map<string, string>();
  const connections = new Set<string>();
  let own = false;
  for (const a of apps) {
    if (a.direct && confirmed.has(a.direct.space) && a.url) {
      const from = originOf(a.url), to = originOf(a.direct.url);
      if (from && to && from !== to) origins.set(from, to);
      if (!a.peer && !a.connection) own = true;
      if (from && !a.peer && !a.connection && a.direct.open?.startsWith("/_space/open/") && !opens.has(from)) opens.set(from, a.direct.open);
    }
    if (a.connection && a.spaceId && confirmed.has(a.spaceId)) connections.add(a.connection);
  }
  return (url) => {
    const m = ORIGIN.exec(url);
    if (m) {
      const from = originOf(m[1]!);
      const open = from ? opens.get(from) : undefined;
      if (open) {
        const rest = m[2] || "/";
        return `${open}?path=${encodeURIComponent(rest.startsWith("/") ? rest : `/${rest}`)}`;
      }
      const to = from ? origins.get(from) : undefined;
      return to ? to + m[2] : url;
    }
    const c = entryConnection(url);
    if (c !== undefined ? connections.has(c) : own && url.startsWith("/_space/apps/")) return withLocal(url);
    return url;
  };
}

/**
 * The link rewriter for the Spaces `confirmed` reachable over the mesh: a package's entry (`/_space/connections/<id>/apps/…`
 * of a connection to such a Space, or `/_space/apps/…` when it is this panel's own Space) gets `mesh=1`. Not for a Space in
 * `local` (confirmed as this machine by the direct probe), and not for an entry that already has `local=1`: the direct
 * origin wins. Everything else is returned as it is.
 */
export function meshLinks(apps: DirectApp[], confirmed: ReadonlySet<string>, local: ReadonlySet<string> = new Set()): (url: string) => string {
  const reach = (space: string | undefined) => space !== undefined && confirmed.has(space) && !local.has(space);
  const connections = new Set<string>();
  let own = false;
  for (const a of apps) {
    if (a.mesh && !a.peer && !a.connection && reach(a.mesh.space)) own = true;
    if (a.connection && reach(a.spaceId)) connections.add(a.connection);
  }
  if (!own && !connections.size) return (url) => url;
  return (url) => {
    if (/[?&]local=1(&|#|$)/.test(url)) return url;
    const c = entryConnection(url);
    return (c !== undefined ? connections.has(c) : own && url.startsWith("/_space/apps/")) ? withFlag(url, "mesh") : url;
  };
}

/** An app link as the panel renders it: the direct origin when it applies, then `{lang}` and `{accent}` filled. */
export function appHref(url: string, opts: { lang: Lang; accent: string; direct?: (url: string) => string }): string {
  return withAccent(withLang(opts.direct ? opts.direct(url) : url, opts.lang), opts.accent);
}

type Probe = { ok: boolean; at: number };
/** Per road and Space, for this tab: the last answer and when. */
const probed: Record<Road, Map<string, Probe>> = { direct: new Map(), mesh: new Map() };

/**
 * The Spaces confirmed as this browser's machine (`road` direct) or reachable over the mesh (`mesh`), as state: probes run
 * when `on`, the page may probe and the app list names a Space not asked within `PROBE_TTL_MS`, and again when the tab
 * becomes visible after that.
 */
export function useDirectSpaces(apps: DirectApp[], on: boolean, fetchImpl: typeof fetch = fetch, road: Road = "direct"): ReadonlySet<string> {
  const probes = probed[road];
  const targets = useMemo(() => probeTargets(apps, road), [apps, road]);
  const key = [...targets].map(([s, u]) => `${s} ${u}`).join("\n");
  const [confirmed, setConfirmed] = useState<ReadonlySet<string>>(() => new Set());
  useEffect(() => {
    const allowed = on && typeof location !== "undefined" && probeAllowed(location);
    let live = true;
    const publish = () => {
      if (!live) return;
      const next = allowed ? [...targets.keys()].filter((s) => probes.get(s)?.ok) : [];
      setConfirmed((cur) => (cur.size === next.length && next.every((s) => cur.has(s)) ? cur : new Set(next)));
    };
    const run = () => {
      if (!allowed) return publish();
      const now = Date.now();
      const due = [...targets].filter(([s]) => now - (probes.get(s)?.at ?? -Infinity) >= PROBE_TTL_MS);
      publish();
      for (const [space, url] of due) {
        probes.set(space, { ok: probes.get(space)?.ok ?? false, at: now });
        void probeSpace(space, url, fetchImpl, road).then((ok) => {
          probes.set(space, { ok, at: Date.now() });
          publish();
        });
      }
    };
    run();
    const visible = () => {
      if (document.visibilityState === "visible") run();
    };
    if (typeof document !== "undefined") document.addEventListener("visibilitychange", visible);
    return () => {
      live = false;
      if (typeof document !== "undefined") document.removeEventListener("visibilitychange", visible);
    };
    // `key` stands for `targets`: a new list with the same Spaces and urls changes nothing.
  }, [key, on, fetchImpl, road]);
  return confirmed;
}

/** The rewriter the panel's links go through; the identity outside a provider (widget previews, tests). */
export const DirectContext = createContext<(url: string) => string>((url) => url);
export const useDirectHref = () => useContext(DirectContext);
