/**
 * This computer's foreground use of a Space, as the iPhone reports its own (`DeviceUsageReporter` in
 * mobile/ios/AISpace/Shared/SpaceAPI.swift; docs/usage.md): while the client is the active app,
 * a beat every 30 seconds and on every navigation (`POST /api/panel/usage/device`
 * `{deviceId, client, session, active, app, sequence}`), an inactive beat when it stops or the
 * Space changes, and an app open (`/device/open {deviceId, client, key, eventId}`) when the tab on
 * show becomes another app. The web panel counts nothing itself inside this client: its
 * `startDeviceUsage` (src/web/device-usage.ts) stands down for an `AISpaceDesktop/` user agent and
 * leaves the count to the host app. Pure: the feature gives it the clock, the sending and the ids.
 */
import type { Platform } from "./platform.ts";

export const USAGE_EVERY_MS = 30_000;
export const BEAT_PATH = "/api/panel/usage/device";
export const OPEN_PATH = "/api/panel/usage/device/open";

/**
 * The `client` a Space accepts (src/space/usage/types.ts `DEVICE_CLIENTS`: web, ios, macos,
 * android). Only macOS has a name of its own there; on Windows and Linux nothing is sent until the
 * Space knows those clients.
 */
export const usageClient = (platform: Platform): "macos" | null => (platform === "darwin" ? "macos" : null);

/** The app a tab counts for: `app:<id>`; a built-in page or another page of the Space counts for none. */
export const appOfTab = (tabId: string | undefined): string | null => (tabId && tabId.startsWith("app:") && tabId.length > 4 ? tabId.slice(4) : null);

/** The app on show in the main window: its tab's, or the one the new shell shows inside (`shell`: its page's address). */
export function appShown(route: string, shell: string | undefined): string | null {
  if (route.startsWith("/app/")) return appOfTab(decodeURIComponent(route.slice(5)));
  const m = route === "/" && shell ? /#\/app\/([^/?]+)$/.exec(shell) : null;
  return m ? decodeURIComponent(m[1]!) : null;
}

/** What is on show: the Space (its address, the key its device id is kept under) and the app, if any. */
export type UsageContext = { space: string; app: string | null };

export type UsageOptions = {
  client: string;
  /** The device id of this computer for a Space, kept across runs. */
  identity: (space: string) => string;
  send: (space: string, path: string, body: Record<string, unknown>) => Promise<void> | void;
  newId: () => string;
  /** What is on show now; null when no Space is. */
  resolve: () => UsageContext | null;
  every?: (fn: () => void, ms: number) => () => void;
};

const defaultEvery = (fn: () => void, ms: number) => {
  const t = setInterval(fn, ms);
  (t as { unref?: () => void }).unref?.();
  return () => clearInterval(t);
};

export class DeviceUsage {
  private stopTimer: (() => void) | null = null;
  private current: { space: string; device: string; session: string; app: string | null } | null = null;
  private sequence = 0;
  active = false;

  constructor(private readonly o: UsageOptions) {}

  /** The client became the active app (true) or stopped being it (false). */
  setActive(active: boolean): void {
    if (active === this.active) return;
    this.active = active;
    this.stopTimer?.();
    this.stopTimer = null;
    this.close();
    if (!active) return;
    this.beat();
    this.stopTimer = (this.o.every ?? defaultEvery)(() => this.beat(), USAGE_EVERY_MS);
  }

  /** A navigation: sampled at once (the sequence numbers let the Space drop a late one). */
  refresh(): void {
    if (this.active) this.beat();
  }

  private payload(c: NonNullable<DeviceUsage["current"]>, active: boolean): Record<string, unknown> {
    this.sequence += 1;
    return { deviceId: c.device, client: this.o.client, session: c.session, active, app: c.app, sequence: this.sequence };
  }

  private close(): void {
    const c = this.current;
    if (!c) return;
    this.current = null;
    void this.o.send(c.space, BEAT_PATH, this.payload(c, false));
  }

  private beat(): void {
    if (!this.active) return;
    const ctx = this.o.resolve();
    if (this.current && this.current.space !== ctx?.space) this.close();
    if (!ctx) return;
    if (!this.current) this.current = { space: ctx.space, device: this.o.identity(ctx.space), session: this.o.newId(), app: null };
    const c = this.current;
    const opened = c.app !== ctx.app;
    c.app = ctx.app;
    if (opened && ctx.app) void this.o.send(ctx.space, OPEN_PATH, { deviceId: c.device, client: this.o.client, key: ctx.app, eventId: this.o.newId() });
    void this.o.send(ctx.space, BEAT_PATH, this.payload(c, true));
  }
}
