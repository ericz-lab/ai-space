/**
 * What the main process knows of one saved Space, kept current every 30 seconds while the client
 * runs: where it stands (core's
 * `classifyIdentity` and `classifyLayout`: ready, sign in, unreachable, incompatible), its apps (so a
 * link or an `aispace://open` finds its tab, and the tray lists them), and its live counts (unread
 * and open inbox threads, agents running) for the badge and the tray, and which front end the Space
 * has (`front`). The panel itself reads everything else on its own. No Electron here.
 */
import { classifyIdentity, classifyLayout, SpaceError, type Identity } from "../core/check.ts";
import { decodeCatalogue, type Entry } from "../core/catalogue.ts";
import { decodeLiveInbox, decodeRuns, EMPTY_LIVE, type LiveView } from "../shared/live.ts";
import type { SpaceStatus } from "../shared/state.ts";
import type { ProxyCache } from "./proxy.ts";
import type { SpaceClient } from "./space-client.ts";

/**
 * What the Space's own page is (docs/electron-desktop.md#the-shell): `shell`, it answers `/next` with
 * the new shell; `classic`, an older Server that has no such path, whose panel the client draws from
 * its own copy. Undefined while nothing has said.
 */
export type Front = "shell" | "classic";
const FRONT_PATH = "/next";

/** What an answer to `GET /next` says; undefined for one that says nothing (an access layer's redirect, an error on the way). */
export function frontOf(status: number, contentType: string): Front | undefined {
  if (status === 200 && /^text\/html\b/i.test(contentType)) return "shell";
  return status === 404 ? "classic" : undefined;
}

export type MonitorView = { front?: Front;  status: SpaceStatus; apps: Entry[]; domain?: string; identity?: Identity; live: LiveView };

/** The access layer (if any) lets this client through: the Space is ready, or asks for its own sign-in (the panel's card). */
export const pastAccess = (s: SpaceStatus): boolean => s.kind === "ready" || (s.kind === "signin" && s.via === "space");

export class SpaceMonitor {
  status: SpaceStatus = { kind: "connecting" };
  apps: Entry[] = [];
  domain?: string;
  /** The built-ins' icons the Space names (its icon pack's), for their tabs in the bar. */
  builtinIcons: Record<string, string> = {};
  identity?: Identity;
  live: LiveView = EMPTY_LIVE;
  front?: Front;
  /** The Server `front` was asked of: another version is asked again. */
  private frontAt?: string;
  private running: Promise<void> | null = null;

  constructor(
    readonly client: SpaceClient,
    private readonly o: { cache?: ProxyCache; onChange?: () => void; now?: () => number } = {},
  ) {}

  view(): MonitorView {
    return { ...(this.front ? { front: this.front } : {}), status: this.status, apps: this.apps, ...(this.domain ? { domain: this.domain } : {}), ...(this.identity ? { identity: this.identity } : {}), live: this.live };
  }

  private lastNudge = 0;
  /** A look soon, because a request of the panel failed or signed in: at most one per 5 seconds. */
  nudge(): void {
    const now = (this.o.now ?? Date.now)();
    if (now - this.lastNudge < 5000) return;
    this.lastNudge = now;
    void this.look();
  }

  private again: Promise<void> | null = null;
  /**
   * A look that starts after now, because something changed (a write of the panel's): a look under
   * way may have read before the change, so one more follows it (only one waits).
   */
  fresh(): Promise<void> {
    if (!this.running) return this.look();
    this.again ??= this.running.then(() => {
      this.again = null;
      return this.look();
    });
    return this.again;
  }

  /** One look; a look already under way is joined, not repeated. */
  look(): Promise<void> {
    this.running ??= this.lookOnce().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  private set(status: SpaceStatus): void {
    const changed = JSON.stringify(status) !== JSON.stringify(this.status);
    this.status = status;
    if (changed) this.o.onChange?.();
  }

  /** The Space's page answered as if it had no shell: asked again at the next look. */
  doubtFront(): void {
    this.frontAt = undefined;
    this.nudge();
  }

  /**
   * Asks the Space which front end it has, once per version of its Server (and at every look while it
   * has the older one: a Server deployed from a branch keeps its version). The answer is kept with the
   * panel's last answers, so the next start knows before the Space has answered.
   */
  private async askFront(): Promise<void> {
    if (this.front === "shell" && this.frontAt === (this.identity?.version ?? "")) return;
    const a = await this.client.answer("GET", FRONT_PATH).catch(() => undefined);
    const front = a && frontOf(a.status, a.contentType);
    if (!front) return;
    this.frontAt = this.identity?.version ?? "";
    if (front === this.front) return;
    this.front = front;
    await this.o.cache?.put(FRONT_PATH, { at: (this.o.now ?? Date.now)(), status: a.status, type: a.contentType, body: new Uint8Array() }).catch(() => {});
  }

  private async recallFront(): Promise<void> {
    if (this.front) return;
    const kept = await this.o.cache?.get(FRONT_PATH).catch(() => undefined);
    const front = kept && frontOf(kept.status, kept.type);
    if (!front || this.front) return;
    this.front = front;
    this.o.onChange?.();
  }

  private async lookOnce(): Promise<void> {
    const c = this.client;
    await this.recallFront();
    const before = JSON.stringify(this.view());
    try {
      const id = await c.answer("GET", "/api/space");
      const verdict = classifyIdentity(id.status, id.body);
      if ("state" in verdict && verdict.state.kind !== "signin") return this.set(verdict.state);
      // An access layer in front of the whole Space already turns /api/space away.
      if ("state" in verdict && id.status >= 300 && id.status < 400) return this.set({ kind: "signin", via: "access" });
      if ("identity" in verdict) this.identity = verdict.identity;
      await this.askFront();
      const layout = await c.answer("GET", "/api/panel/layout");
      const state = classifyLayout(layout.status, layout.contentType, layout.body);
      if (state.kind === "signin") return this.set({ kind: "signin", via: layout.status >= 300 && layout.status < 400 ? "access" : "space" });
      if (state.kind !== "ready") return this.set(state);
      const optional = (p: string) => c.get(p).catch(() => undefined);
      const [apps, router, inbox, runs] = await Promise.all([c.get("/api/apps"), optional("/api/router"), optional("/api/inbox?filter=open&limit=200"), optional("/api/agents/runs")]);
      this.readApps(apps, router);
      const counts = inbox ? decodeLiveInbox(inbox) : undefined;
      const inboxItems = counts?.items ?? this.live.inbox;
      this.live = { unread: counts?.unread ?? this.live.unread, open: counts?.open ?? this.live.open, running: decodeRuns(runs), ...(inboxItems ? { inbox: inboxItems } : {}), at: (this.o.now ?? Date.now)() };
      this.set({ kind: "ready", ...(this.identity ? { version: this.identity.version, edition: this.identity.edition, ...(this.identity.name ? { name: this.identity.name } : {}) } : {}) });
    } catch (e) {
      if (e instanceof SpaceError && e.kind === "signin") return this.set({ kind: "signin", via: e.status >= 300 && e.status < 400 ? "access" : "space" });
      const detail = e instanceof Error ? e.message : String(e);
      if (e instanceof SpaceError && (e.kind === "invalid" || e.kind === "http")) return this.set({ kind: "incompatible", detail });
      const last = await this.lastKnown();
      this.set({ kind: "unreachable", detail, ...(last ? { lastKnownAt: last } : {}) });
    } finally {
      if (JSON.stringify(this.view()) !== before) this.o.onChange?.();
    }
  }

  private readApps(apps: unknown, router: unknown): void {
    try {
      const c = decodeCatalogue({ apps, agents: { agents: [] }, widgets: { widgets: [] }, router });
      this.apps = c.apps;
      this.domain = c.domain;
      this.builtinIcons = c.builtinIcons;
    } catch {
      this.apps = [];
    }
  }

  /** When the Space cannot be reached: its apps as last read (the panel's cache), and when that was. */
  private async lastKnown(): Promise<number | undefined> {
    const hit = await this.o.cache?.get("/api/apps").catch(() => undefined);
    if (!hit) return undefined;
    try {
      if (!this.apps.length) this.readApps(JSON.parse(new TextDecoder().decode(hit.body)), undefined);
    } catch {}
    return hit.at;
  }
}
