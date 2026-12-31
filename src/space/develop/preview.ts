import type { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { realpath } from "node:fs/promises";
import { basename, dirname, join, resolve, sep } from "node:path";
import { git } from "../worktrees/git.ts";
import { TOKEN_RE, originOf } from "./preview-protocol.ts";
import { type FrameVerdict, checkAddress, framingVerdict } from "./preview-rules.ts";
import { DevelopError } from "./service.ts";
import type { DevelopSession } from "./store.ts";

/**
 * The Server's side of the Develop page's Preview tab (docs/develop.md#preview): the address kept per
 * session, the app a session's directory is the source of (its page offered first), the tokens that
 * let a page in the tab's frame trust the panel's messages, and a look at a page's headers to tell
 * whether it lets itself be framed. It carries no page's traffic: the browser loads the page itself.
 */

const SCHEMA = `
CREATE TABLE IF NOT EXISTS develop_preview (
  session_id  INTEGER PRIMARY KEY,
  address     TEXT NOT NULL,
  updated_at  INTEGER NOT NULL
);
CREATE TRIGGER IF NOT EXISTS develop_preview_gone AFTER DELETE ON develop_sessions BEGIN DELETE FROM develop_preview WHERE session_id = OLD.id; END;
`;

/** How long a token is good for; the tab asks for a new one well before. */
export const TOKEN_TTL_MS = 2 * 60 * 60_000;
/** Tokens kept at once; the oldest goes first. */
const TOKENS_MAX = 200;
/** A header look gives up after this, and follows at most this many redirects. */
export const PROBE_TIMEOUT_MS = 4_000;
const PROBE_HOPS = 3;

export type PreviewApp = { name: string; title: string; url: string };
export type PreviewView = { address: string | null; app: PreviewApp | null; spacePorts: number[] };
export type ProbeResult = (FrameVerdict & { url: string; status: number }) | { frame: "unknown"; url: string; error: string };

export type PreviewServiceOptions = {
  db: Database;
  /** The session, or a DevelopError 404. */
  session: (id: number) => DevelopSession;
  /** The workspace root: an app's source checkout is `<home>/app-src/<app>/`. */
  home: string;
  /** The apps installed here, with their address as this viewer gets it (`local`: a viewer at this machine). */
  apps: (local: boolean) => { name: string; title: string; url: string | undefined }[];
  /** The Space's own ports, never shown on loopback (`SPACE_PORT`). */
  spacePorts: () => number[];
  now?: () => number;
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
};

export class PreviewService {
  private readonly now: () => number;
  private readonly tokens = new Map<string, { session: number; origin: string; expires: number }>();

  constructor(private readonly opts: PreviewServiceOptions) {
    opts.db.exec(SCHEMA);
    this.now = opts.now ?? Date.now;
  }

  /** What the tab opens with: the address kept for the session, the app its directory is the source of, the ports refused. */
  async view(id: number, local: boolean): Promise<PreviewView> {
    const session = this.opts.session(id);
    const row = this.opts.db.query<{ address: string }, [number]>("SELECT address FROM develop_preview WHERE session_id = ?").get(id);
    return { address: row?.address ?? null, app: await this.appOf(session, local), spacePorts: this.opts.spacePorts() };
  }

  /** Keep the session's address (checked as the tab checks it), or forget it with null. */
  setAddress(id: number, raw: string | null): string | null {
    this.opts.session(id);
    if (raw === null || raw === "") {
      this.opts.db.query("DELETE FROM develop_preview WHERE session_id = ?").run(id);
      return null;
    }
    const c = checkAddress(raw, { spacePorts: this.opts.spacePorts() });
    if (!c.ok) throw new DevelopError(400, `not an address the Preview tab shows (${c.reason})`);
    this.opts.db.query("INSERT INTO develop_preview (session_id, address, updated_at) VALUES (?, ?, ?) ON CONFLICT(session_id) DO UPDATE SET address = excluded.address, updated_at = excluded.updated_at").run(id, c.url, this.now());
    return c.url;
  }

  /**
   * The app whose source the session works in: its directory, or the main checkout of the repository
   * it is a worktree of, is `<home>/app-src/<app>/` or inside it, and the app is installed here with
   * an http(s) address.
   */
  async appOf(session: DevelopSession, local: boolean): Promise<PreviewApp | null> {
    const here = await real(session.cwd);
    if (!here) return null;
    const places = [here];
    const common = await git(here, ["rev-parse", "--git-common-dir"], 5_000);
    if (common.code === 0 && common.out) {
      const gitDir = resolve(here, common.out.trim());
      if (basename(gitDir) === ".git") places.push(dirname(gitDir));
    }
    for (const app of this.opts.apps(local)) {
      if (!app.url || !/^https?:\/\//i.test(app.url)) continue;
      const src = await real(join(this.opts.home, "app-src", app.name));
      if (!src) continue;
      if (places.some((p) => p === src || p.startsWith(src + sep))) return { name: app.name, title: app.title, url: app.url };
    }
    return null;
  }

  // ------------------------------------------------------------------ tokens

  /** A token for the session's frame, bound to the panel's origin, good for `TOKEN_TTL_MS`. */
  issue(id: number, origin: string): { token: string; expiresAt: string } {
    this.opts.session(id);
    const o = originOf(origin);
    if (!o) throw new DevelopError(400, "origin must be the panel's http(s) origin");
    const now = this.now();
    for (const [k, v] of this.tokens) if (v.expires <= now) this.tokens.delete(k);
    while (this.tokens.size >= TOKENS_MAX) this.tokens.delete(this.tokens.keys().next().value!);
    const token = randomBytes(32).toString("base64url");
    const expires = now + TOKEN_TTL_MS;
    this.tokens.set(token, { session: id, origin: o, expires });
    return { token, expiresAt: new Date(expires).toISOString() };
  }

  /** The panel origin a live token belongs to, or null. */
  check(token: string): string | null {
    if (!TOKEN_RE.test(token)) return null;
    const t = this.tokens.get(token);
    if (!t) return null;
    if (t.expires <= this.now()) {
      this.tokens.delete(token);
      return null;
    }
    return t.origin;
  }

  // ------------------------------------------------------------------ may it be framed

  /**
   * Ask the page at `url` from this machine, without credentials, and read whether its headers let the
   * panel at `panelOrigin` frame it: redirects followed (each hop checked like a typed address), the
   * body never read. `unknown` when it does not answer in time, or at all.
   */
  async probe(id: number, url: string, panelOrigin: string): Promise<ProbeResult> {
    this.opts.session(id);
    const origin = originOf(panelOrigin);
    if (!origin) throw new DevelopError(400, "origin must be the panel's http(s) origin");
    const fetchImpl = this.opts.fetch ?? ((u: string, init: RequestInit) => fetch(u, init));
    let at = url;
    for (let hop = 0; hop <= PROBE_HOPS; hop++) {
      const c = checkAddress(at, { spacePorts: this.opts.spacePorts() });
      if (!c.ok) throw new DevelopError(400, `not an address the Preview tab shows (${c.reason})`);
      let res: Response;
      try {
        res = await fetchImpl(c.url, { method: "GET", redirect: "manual", headers: { accept: "text/html,*/*;q=0.5" }, signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
      } catch (e) {
        return { frame: "unknown", url: c.url, error: (e as Error).name === "TimeoutError" ? "no answer in time" : (e as Error).message || String(e) };
      }
      void res.body?.cancel().catch(() => {});
      const next = res.status >= 300 && res.status < 400 ? res.headers.get("location") : null;
      if (next) {
        const to = URL.parse(next, c.url);
        if (!to) return { frame: "unknown", url: c.url, error: "redirects to an address that cannot be read" };
        at = to.toString();
        continue;
      }
      return { ...framingVerdict({ xfo: res.headers.get("x-frame-options"), csp: res.headers.get("content-security-policy") }, c.url, origin), url: c.url, status: res.status };
    }
    return { frame: "unknown", url: at, error: "too many redirects" };
  }
}

async function real(path: string): Promise<string | null> {
  try {
    return await realpath(path);
  } catch {
    return null;
  }
}
