/**
 * What a connected Space may do through this one's `/api/peer/*` routes (docs/app-packages.md#peer-scopes).
 * Like an app grant, a scope is granted by the Space that serves: it says what THIS Space lets the other
 * do here, whichever side dialed. A connection grants none by default; `fullTrust` grants every scope,
 * those added in a later version included (the equivalent of a hub holding this Space's `SPACE_HUB_TOKEN`).
 *
 *   panel     the snapshot (apps, services, widgets, agents, capabilities, model info, CLIs), app icons
 *             and colours, agent avatars, widget embeds: what the hub's lists show, nothing that runs
 *   agents    chat turns, runs (list, events, stop, steer, approvals), sessions, watch streams, the conversation list
 *             with what each one asks and the answer to it,
 *             and what a Developer's chat needs before its first turn: the Develop projects, the folders a new one
 *             is chosen from or made in, a session in one; the level a conversation begins with here; and
 *             looking again whether anything here can answer. And for an app's agent that runs there instead of here, what
 *             the app tells it and the commands it runs here (agents/away-serve.ts), no more than a turn here may. Of an installed package only where the connection
 *             grants that app as well (serve.ts `talksWith`)
 *   events    the event mirror and bus calls into this Space's apps (`x-space-caller` names the caller)
 *   model     answers and pictures from the runtimes `SPACE_PEER_MODEL` offers, cancelling them, the
 *             model ledger (usage and calls) and the app-model rows
 *   tasks     scheduled tasks, their runs, the models a task can run on, a task's model
 *   terminal  the terminal's sessions and their sockets, when `SPACE_TERMINAL_ENABLED` is on here
 *   desktop   the desktop's sessions and their sockets (the screen and its input), when `SPACE_DESKTOP_ENABLED` is on here
 *   browser   the pages agents work in: the list, and seeing and touching one as the person, when `SPACE_BROWSER_ENABLED` is on here;
 *             not what an agent does with a page
 *   apps      the app API proxy: GET on any spec-1 app's `/api/` and its sockets (one app at a time is
 *             what a connection's app grant is for; this is the legacy peer's every-app proxy)
 *   memory    the workspace memory's facts: list them with their hashes, read, write and delete one (the
 *             hub's memory sync, agents/memory-sync.ts); never `local/`, never the generated index
 *   pages     W-Pages, read only: the pages, their versions and files, their comments (docs/pages.md)
 *   manage    what changes this Space: uninstalling an app, an app's model override, the feedback
 *             settings and rows, and a feedback fix (which runs the Fix Engineer and deploys here)
 *
 * Every route `/api/peer/*` serves is in `PEER_ROUTES` with exactly one scope; scopes.test.ts walks the
 * route table against it, and a route missing here is refused over a connection. The routes of the legacy
 * channel alone are listed apart, in `LEGACY_ONLY_ROUTES`.
 *
 * What applies on top of a scope applies over HTTPS too (serve.ts `createPeerServeHandlers`): a route the
 * peer does not serve is 404 (`terminal` without `SPACE_TERMINAL_ENABLED`, `desktop` without `SPACE_DESKTOP_ENABLED`, `browser` without `SPACE_BROWSER_ENABLED`, `model/run` and `model/image`
 * without `SPACE_PEER_MODEL`), installed packages stay out, and the hub's own rules (`SPACE_AGENT_CALLERS`,
 * its hidden apps) are the hub's.
 */

export const PEER_SCOPES = ["panel", "agents", "events", "model", "tasks", "terminal", "desktop", "browser", "apps", "memory", "pages", "manage"] as const;
export type PeerScope = (typeof PEER_SCOPES)[number];
export type PeerMethod = "GET" | "POST" | "PATCH" | "PUT" | "DELETE";

/** Every `/api/peer/*` route (as serve.ts names it) with its method and scope. Static paths before parameters of the same length. */
export const PEER_ROUTES: readonly { method: PeerMethod; path: string; scope: PeerScope }[] = [
  { method: "GET", path: "/api/peer/snapshot", scope: "panel" },
  { method: "GET", path: "/api/peer/apps/:app/icon", scope: "panel" },
  { method: "GET", path: "/api/peer/agents/:app/:agent/avatar", scope: "panel" },
  { method: "GET", path: "/api/peer/widgets/:app/:name/embed", scope: "panel" },

  { method: "GET", path: "/api/peer/agents/runs", scope: "agents" },
  { method: "POST", path: "/api/peer/agents/cards/state", scope: "agents" },
  { method: "POST", path: "/api/peer/agents/cards/action", scope: "agents" },
  { method: "POST", path: "/api/peer/agents/:app/:agent/chat", scope: "agents" },
  { method: "POST", path: "/api/peer/agents/:app/:agent/warm", scope: "agents" },
  { method: "GET", path: "/api/peer/agents/:app/:agent/sessions", scope: "agents" },
  { method: "GET", path: "/api/peer/agents/:app/:agent/sessions/:sid", scope: "agents" },
  { method: "GET", path: "/api/peer/agents/:app/:agent/sessions/:sid/image", scope: "agents" },
  { method: "GET", path: "/api/peer/agents/:app/:agent/sessions/:sid/file", scope: "agents" },
  { method: "GET", path: "/api/peer/agents/:app/:agent/runs", scope: "agents" },
  { method: "GET", path: "/api/peer/agents/:app/:agent/runs/:id", scope: "agents" },
  { method: "GET", path: "/api/peer/agents/:app/:agent/runs/:id/events", scope: "agents" },
  { method: "POST", path: "/api/peer/agents/:app/:agent/runs/:id/stop", scope: "agents" },
  { method: "POST", path: "/api/peer/agents/:app/:agent/runs/:id/steer", scope: "agents" },
  { method: "POST", path: "/api/peer/agents/:app/:agent/runs/:id/approvals/:rid", scope: "agents" },
  { method: "GET", path: "/api/peer/agents/:app/:agent/watch", scope: "agents" },
  { method: "GET", path: "/api/peer/agents/:app/:agent/brief", scope: "agents" },
  { method: "POST", path: "/api/peer/agents/:app/:agent/exec", scope: "agents" },
  { method: "GET", path: "/api/peer/conversations", scope: "agents" },
  { method: "PATCH", path: "/api/peer/conversations/:id", scope: "agents" },
  { method: "GET", path: "/api/peer/conversations/:id/asks", scope: "agents" },
  { method: "POST", path: "/api/peer/conversations/:id/answer", scope: "agents" },
  { method: "GET", path: "/api/peer/develop/projects", scope: "agents" },
  { method: "POST", path: "/api/peer/develop/projects", scope: "agents" },
  { method: "GET", path: "/api/peer/develop/dirs", scope: "agents" },
  { method: "POST", path: "/api/peer/develop/sessions", scope: "agents" },
  { method: "POST", path: "/api/peer/model/readiness", scope: "agents" },
  { method: "GET", path: "/api/peer/permissions/resolve", scope: "agents" },

  { method: "GET", path: "/api/peer/events", scope: "events" },
  { method: "POST", path: "/api/peer/call/:app/:capability", scope: "events" },

  { method: "POST", path: "/api/peer/model/run", scope: "model" },
  { method: "POST", path: "/api/peer/model/image", scope: "model" },
  { method: "POST", path: "/api/peer/model/runs/:ref/cancel", scope: "model" },
  { method: "GET", path: "/api/peer/model/usage", scope: "model" },
  { method: "GET", path: "/api/peer/model/calls", scope: "model" },
  { method: "GET", path: "/api/peer/model/apps", scope: "model" },

  { method: "GET", path: "/api/peer/tasks", scope: "tasks" },
  { method: "GET", path: "/api/peer/tasks/models", scope: "tasks" },
  { method: "GET", path: "/api/peer/tasks/:id/runs", scope: "tasks" },
  { method: "PATCH", path: "/api/peer/tasks/:id/model", scope: "tasks" },

  { method: "GET", path: "/api/peer/terminal", scope: "terminal" },
  { method: "POST", path: "/api/peer/terminal/sessions", scope: "terminal" },
  { method: "POST", path: "/api/peer/terminal/sessions/:id/resume", scope: "terminal" },
  { method: "DELETE", path: "/api/peer/terminal/sessions/:id", scope: "terminal" },
  { method: "GET", path: "/api/peer/terminal/ws", scope: "terminal" },

  { method: "GET", path: "/api/peer/desktop", scope: "desktop" },
  { method: "POST", path: "/api/peer/desktop/sessions", scope: "desktop" },
  { method: "DELETE", path: "/api/peer/desktop/sessions/:id", scope: "desktop" },
  { method: "GET", path: "/api/peer/desktop/ws", scope: "desktop" },

  { method: "GET", path: "/api/peer/browser", scope: "browser" },
  { method: "POST", path: "/api/peer/browser/tasks/:id/view", scope: "browser" },
  { method: "GET", path: "/api/peer/browser/ws", scope: "browser" },

  { method: "GET", path: "/api/peer/apps/:app/proxy/*", scope: "apps" },

  { method: "GET", path: "/api/peer/memory", scope: "memory" },
  { method: "GET", path: "/api/peer/memory/:file", scope: "memory" },
  { method: "PUT", path: "/api/peer/memory/:file", scope: "memory" },
  { method: "DELETE", path: "/api/peer/memory/:file", scope: "memory" },

  { method: "GET", path: "/api/peer/pages/sites", scope: "pages" },
  { method: "GET", path: "/api/peer/pages/sites/:name/versions", scope: "pages" },
  { method: "GET", path: "/api/peer/pages/sites/:name/chat", scope: "pages" },
  { method: "GET", path: "/api/peer/pages/sites/:name/view", scope: "pages" },
  { method: "GET", path: "/api/peer/pages/sites/:name/live", scope: "pages" },
  { method: "GET", path: "/api/peer/pages/preview/*", scope: "pages" },

  { method: "DELETE", path: "/api/peer/apps/:app", scope: "manage" },
  { method: "PATCH", path: "/api/peer/apps/:app/model", scope: "manage" },
  { method: "GET", path: "/api/peer/feedback/settings", scope: "manage" },
  { method: "PUT", path: "/api/peer/feedback/settings", scope: "manage" },
  { method: "GET", path: "/api/peer/feedback", scope: "manage" },
  { method: "POST", path: "/api/peer/feedback/fix", scope: "manage" },
];

/**
 * The `/api/peer/*` routes of the legacy channel alone: served over HTTPS behind `SPACE_HUB_TOKEN`, never over a
 * connection, whatever it grants, full trust included. They are not in `PEER_ROUTES`, so `peerRouteOf` finds
 * none and connection-serve.ts refuses them; scopes.test.ts checks both. `connections/adopt` is how a hub on
 * the legacy channel moves this Space onto a connection (adopt.ts); over a connection there is nothing to move.
 */
export const LEGACY_ONLY_ROUTES: readonly { method: PeerMethod; path: string }[] = [
  { method: "POST", path: "/api/peer/connections/adopt" },
];

export type PeerRouteMatch ={ method: PeerMethod; path: string; scope: PeerScope; params: Record<string, string> };

const compiled = PEER_ROUTES.map((r) => ({ ...r, parts: r.path.split("/").slice(1) }));

/**
 * The route a request path falls under (its pattern, scope and parameters), as Bun's router would pick it:
 * a segment is `:name` or literal, a trailing `*` takes the rest. Undefined: no `/api/peer/*` route.
 */
export function peerRouteOf(method: string, pathname: string): PeerRouteMatch | undefined {
  if (!pathname.startsWith("/api/peer/") || pathname.includes("//")) return undefined;
  const segs = pathname.split("/").slice(1);
  let best: (PeerRouteMatch & { literal: number }) | undefined;
  for (const r of compiled) {
    if (r.method !== method) continue;
    const params: Record<string, string> = {};
    const wild = r.parts[r.parts.length - 1] === "*";
    const fixed = wild ? r.parts.slice(0, -1) : r.parts;
    if (wild ? segs.length <= fixed.length : segs.length !== fixed.length) continue;
    let ok = true, literal = 0;
    for (let i = 0; i < fixed.length && ok; i++) {
      const p = fixed[i]!, s = segs[i]!;
      if (p.startsWith(":")) {
        let v: string;
        try { v = decodeURIComponent(s); } catch { ok = false; break; }
        if (!v || v.includes("/")) ok = false;
        else params[p.slice(1)] = v;
      } else if (p === s) literal++;
      else ok = false;
    }
    if (ok && (!best || literal > best.literal)) best = { method: r.method, path: r.path, scope: r.scope, params, literal };
  }
  if (!best) return undefined;
  const { literal: _, ...match } = best;
  return match;
}

/** A scope list from outside: known names only, each once, in the table's order. */
export function parseScopes(raw: unknown): PeerScope[] {
  if (!Array.isArray(raw)) throw new Error(`scopes must be a list of ${PEER_SCOPES.join(", ")}`);
  for (const s of raw) if (typeof s !== "string" || !(PEER_SCOPES as readonly string[]).includes(s)) throw new Error(`unknown scope ${JSON.stringify(s)}; scopes are ${PEER_SCOPES.join(", ")}`);
  if (new Set(raw).size !== raw.length) throw new Error("duplicate scope");
  return PEER_SCOPES.filter((s) => raw.includes(s));
}
