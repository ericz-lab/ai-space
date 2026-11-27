/**
 * The 定时 and 应用 pages' data, read through the main process like everything else:
 *
 *   GET   /api/tasks              the scheduler's tasks (src/space/scheduler/api.ts), with their state
 *   PATCH /api/tasks/:id          { enabled }: switch one on or off (the operator's)
 *   GET   /api/apps               the apps the panel shows (src/space/panel/api.ts), icons as paths
 *   GET   /api/apps/:app/icon …   an icon, handed to the page as a data: URL (its CSP allows no other)
 *
 * A 404 on the list means this Space has no such route: "not supported yet". No Electron here.
 */
import { type AppEntry, type AppTile, iconSource, isLoopbackHost, listedApps, localizedApp, windowAddress } from "../shared/apps.ts";
import type { Lang } from "../shared/i18n.ts";
import type { TaskView } from "../shared/schedule.ts";
import type { Result } from "../shared/types.ts";
import type { SpaceClient } from "./space-client.ts";

const ICON_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif", "image/svg+xml"]);
const MAX_ICON = 512 * 1024;

export class CatalogService {
  /** Icons by path, kept for the session (an app's icon rarely changes; a restart reads them again). */
  private icons = new Map<string, string | null>();
  /** The addresses of the tiles listed last, by tile id: the page opens by id, never by URL. */
  private addresses = new Map<string, string>();
  /** The tiles listed last, by id (the app view's bar shows the icon and the name). */
  private tiles = new Map<string, AppTile>();

  /** The apps' titles by id in a language, read at most once a minute (a thread's capability calls name them). */
  private titleCache: { at: number; lang: Lang; titles: Record<string, string> } | null = null;

  constructor(
    private readonly client: SpaceClient,
    private readonly now: () => number = Date.now,
  ) {}

  /** App id → title in the language; {} when the Space cannot list its apps. */
  async appTitles(lang: Lang): Promise<Record<string, string>> {
    const c = this.titleCache;
    if (c && c.lang === lang && this.now() - c.at < 60_000) return c.titles;
    const r = await this.client.json<{ apps?: unknown }>("GET", "/api/apps");
    const titles: Record<string, string> = {};
    if (r.ok && Array.isArray(r.data.apps)) for (const a of r.data.apps.filter(isApp)) titles[a.id] = localizedApp(a, lang).title;
    this.titleCache = { at: this.now(), lang, titles };
    return titles;
  }

  async tasks(): Promise<Result<TaskView[]>> {
    const r = await this.client.json<{ tasks?: unknown }>("GET", "/api/tasks", undefined, { orders: true });
    if (!r.ok) {
      if (r.problem.kind === "unsupported") {
        const id = await this.client.identify();
        if (!id.ok) return id;
      }
      return r;
    }
    const list = Array.isArray(r.data.tasks) ? r.data.tasks.filter(isTask) : [];
    return { ok: true, data: list };
  }

  async setTaskEnabled(id: string, enabled: boolean): Promise<Result<true>> {
    const r = await this.client.json("PATCH", `/api/tasks/${encodeURIComponent(id)}`, { enabled });
    return r.ok ? { ok: true, data: true } : r;
  }

  async apps(lang: Lang): Promise<Result<AppTile[]>> {
    const r = await this.client.json<{ apps?: unknown }>("GET", "/api/apps", undefined, { orders: true });
    if (!r.ok) {
      if (r.problem.kind === "unsupported") {
        const id = await this.client.identify();
        if (!id.ok) return id;
      }
      return r;
    }
    const apps = listedApps((Array.isArray(r.data.apps) ? r.data.apps : []).filter(isApp), lang);
    this.addresses.clear();
    this.tiles.clear();
    const tiles: AppTile[] = [];
    for (const a of apps) {
      // On this computer's Space an app with its own server opens on it, not on its public hostname.
      const base = this.client.baseUrl;
      const local = this.client.connection.local || isLoopbackHost(new URL(base).hostname);
      const address = windowAddress(a, base, lang, local)?.address ?? null;
      if (address) this.addresses.set(a.id, address);
      const { title, description } = localizedApp(a, lang);
      const icon = await this.icon(a.icon);
      const tile: AppTile = { id: a.id, title, ...(description ? { description } : {}), ...(icon ? { icon } : {}), openable: !!address };
      this.tiles.set(a.id, tile);
      tiles.push(tile);
    }
    return { ok: true, data: tiles };
  }

  /** A tile and its address, listing the apps first when the last list did not have it (a reload on the app page). */
  async app(id: string, lang: Lang): Promise<Result<{ tile: AppTile; address: string }>> {
    if (!this.addresses.has(id)) {
      const r = await this.apps(lang);
      if (!r.ok) return r;
    }
    const tile = this.tiles.get(id);
    const address = this.addresses.get(id);
    return tile && address ? { ok: true, data: { tile, address } } : { ok: false, problem: { kind: "gone" } };
  }

  /** The address of a tile the last list showed. */
  addressOf(id: string): string | undefined {
    return this.addresses.get(id);
  }

  private async icon(raw: string): Promise<AppTile["icon"] | undefined> {
    const src = iconSource(raw);
    if (!src) return undefined;
    if (src.kind === "emoji") return { kind: "emoji", text: src.text };
    if (!this.icons.has(src.path)) {
      const b = await this.client.bytes(src.path, MAX_ICON);
      this.icons.set(src.path, b.ok && ICON_TYPES.has(b.data.mime) ? `data:${b.data.mime};base64,${Buffer.from(b.data.data).toString("base64")}` : null);
    }
    const data = this.icons.get(src.path);
    return data ? { kind: "image", src: data } : undefined;
  }
}

function isTask(t: unknown): t is TaskView {
  if (!t || typeof t !== "object") return false;
  const o = t as Record<string, unknown>;
  if (typeof o.id !== "string" || typeof o.name !== "string" || typeof o.app !== "string" || typeof o.enabled !== "boolean") return false;
  if (!o.schedule || typeof o.schedule !== "object" || typeof (o.schedule as { kind?: unknown }).kind !== "string") return false;
  if (!o.state || typeof o.state !== "object") o.state = {};
  return true;
}

function isApp(a: unknown): a is AppEntry {
  if (!a || typeof a !== "object") return false;
  const o = a as Record<string, unknown>;
  if (typeof o.id !== "string" || typeof o.title !== "string") return false;
  if (typeof o.icon !== "string") o.icon = "";
  return true;
}
