/**
 * One Electron session per saved Space (docs/electron-desktop.md#signing-in), `persist:space-<id>`. The person signs in on the Space's
 * own pages inside the window, the session keeps the cookies, and every request of the client to
 * that Space goes through it: the panel's (src/main/proxy.ts), the client's own
 * (src/main/space-client.ts), its apps' tabs (src/main/views.ts). No bearer token anywhere.
 *
 * The session's user agent carries `AISpaceDesktop/<v>` (src/shared/user-agent.ts). Permissions:
 * the microphone for a page of the Space's own origin once the system allows it, writing to the
 * clipboard, nothing else. Downloads are src/main/features/downloads.ts's (it takes each session's
 * `will-download`). Sign Out clears the partition, and so does removing the Space.
 */
import { session as electronSession, type Session, type WebContents } from "electron";
import { join } from "node:path";
import type { Connection } from "../core/connections.ts";
import { grantsMicrophone } from "../core/navigation.ts";
import { CREDENTIAL, type Credential } from "../core/pairing.ts";
import { origin } from "../core/url.ts";
import type { Platform } from "../shared/platform.ts";
import { userAgent } from "../shared/user-agent.ts";
import { AppFrames } from "./app-frames.ts";
import { FileCache } from "./files.ts";
import { microphoneAllowed } from "./microphone.ts";
import { SpaceMonitor } from "./monitor.ts";
import type { ProxyFetch } from "./proxy.ts";
import { sessionFetch, streamFetch, writeFetch } from "./session-fetch.ts";
import { SteadyFetch } from "./steady-fetch.ts";
import { SpaceClient } from "./space-client.ts";

export const partitionOf = (connId: string) => `persist:space-${connId.toLowerCase()}`;

export type Space = {
  conn: Connection;
  session: Session;
  fetch: ProxyFetch;
  /** The same, to have what waits asked again (main/index.ts `revive`). */
  steady: SteadyFetch;
  /** The fetch for the panel's long-lived streams, outside the session's connection pool (src/main/proxy.ts `longStream`). */
  stream: ProxyFetch;
  client: SpaceClient;
  monitor: SpaceMonitor;
  cache: FileCache;
  /** The apps on other sites in its shell. */
  frames: AppFrames;
};

export type SpacesOptions = {
  platform: Platform;
  version: string;
  cacheDir: string;
  log: (line: string) => void;
  onChange: (connId: string) => void;
  /** A page of the Space's session (the shell, an app) wrote to the Space's API. */
  onWrite?: (connId: string, path: string) => void;
  /** A tab's own origins (src/shared/app-view.ts `tabOrigins`), for its page and the windows it opened. */
  tabOrigins?: (wc: WebContents) => readonly string[] | undefined;
  /** The Space's shell a request came from, and what the client does for its frames changed (app-frames.ts). */
  shellById: (connId: string, id: number | undefined) => WebContents | undefined;
  onFrames: (connId: string) => void;
  /** An answer came only over a new connection: those of the Space's pages may be dead too. */
  onLost?: (connId: string) => void;
};

/** Permissions of a session: the microphone for `allowed` origins only, clipboard writes, HTML fullscreen, nothing else. */
export function guardPermissions(ses: Session, platform: Platform, allowed: (requestingUrl: string, wc: WebContents | null) => boolean): void {
  ses.setPermissionRequestHandler((wc, permission, cb, details) => {
    // HTML fullscreen (a slide show, a video): the page's own button; Escape always leaves it.
    if (permission === "clipboard-sanitized-write" || permission === "fullscreen") return cb(true);
    if (permission === "media") {
      const types = (details as { mediaTypes?: string[] }).mediaTypes ?? [];
      if (!types.length || types.some((t) => t !== "audio") || !allowed(details.requestingUrl ?? "", wc)) return cb(false);
      void microphoneAllowed(platform).then(cb, () => cb(false));
      return;
    }
    cb(false);
  });
  ses.setPermissionCheckHandler((wc, permission, requestingOrigin, details) => {
    if (permission === "clipboard-sanitized-write" || permission === "fullscreen") return true;
    if (permission === "media" && (details as { mediaType?: string }).mediaType === "audio") return allowed(requestingOrigin, wc);
    return false;
  });
  ses.setDevicePermissionHandler(() => false);
}

export class Spaces {
  private readonly spaces = new Map<string, Space>();
  constructor(private readonly o: SpacesOptions) {}

  get(id: string | undefined): Space | undefined {
    return id ? this.spaces.get(id.toLowerCase()) : undefined;
  }

  all(): Space[] {
    return [...this.spaces.values()];
  }

  /** The Space of a connection, made the first time and again when its address changed. */
  ensure(conn: Connection): Space {
    const key = conn.id.toLowerCase();
    const had = this.spaces.get(key);
    if (had && had.conn.url === conn.url) {
      had.conn = conn;
      return had;
    }
    const ses = electronSession.fromPartition(partitionOf(conn.id));
    ses.setUserAgent(userAgent(ses.getUserAgent(), this.o.version, this.o.platform));
    // The microphone for the Space's own pages and, in an app's tab, for that tab's own origins (an
    // app on its own host or loopback port, a package app on the origin the Space's gateway gave it).
    guardPermissions(ses, this.o.platform, (url, wc) => {
      const own = wc && this.o.tabOrigins?.(wc);
      return own?.length ? own.some((h) => grantsMicrophone("microphone", url, h, conn.url)) : grantsMicrophone("microphone", url, conn.url, conn.url);
    });
    // The bundled panel's writes go through the client (src/main/proxy.ts `onWrite`); a page's own are heard here.
    const at = origin(conn.url);
    if (at)
      ses.webRequest.onCompleted({ urls: [`${at}/api/*`] }, (d) => {
        if (d.webContentsId === undefined) return;
        // Not known there any more (a device removed on the computer): the next look says so.
        if (d.statusCode === 401 && this.get(conn.id)?.conn.paired) this.get(conn.id)?.monitor.nudge();
        if (d.method !== "GET" && d.method !== "HEAD" && d.statusCode < 400) this.o.onWrite?.(conn.id, new URL(d.url).pathname);
      });
    const steady = new SteadyFetch({ fetch: sessionFetch(ses), write: writeFetch(ses), on: () => !!this.get(conn.id)?.conn.paired, renew: () => ses.closeAllConnections(), onLost: () => this.o.onLost?.(conn.id) });
    const fetchImpl = steady.fetch;
    const client = new SpaceClient(conn.url, fetchImpl);
    const cache = this.cacheOf(key);
    const space: Space = { conn, session: ses, fetch: fetchImpl, steady, stream: streamFetch(ses), client, cache, monitor: new SpaceMonitor(client, { cache, onChange: () => this.o.onChange(conn.id) }), frames: new AppFrames({ session: ses, fetch: fetchImpl, shell: (id) => this.o.shellById(conn.id, id), changed: () => this.o.onFrames(conn.id), log: this.o.log }) };
    this.spaces.set(key, space);
    return space;
  }

  /** Lets go of the Spaces no longer saved. */
  prune(saved: Connection[]): void {
    const keep = new Set(saved.map((c) => c.id.toLowerCase()));
    for (const k of [...this.spaces.keys()]) if (!keep.has(k)) this.spaces.delete(k);
  }

  /** Sign Out, or the Space removed (also once it is let go of): the partition's cookies, storage and cache, and the panel's last answers, are removed. */
  async signOut(connId: string): Promise<void> {
    const ses = this.get(connId)?.session ?? electronSession.fromPartition(partitionOf(connId));
    await ses.clearStorageData();
    await ses.clearCache();
    await ses.closeAllConnections();
    await ses.cookies.flushStore();
    await (this.get(connId)?.cache ?? this.cacheOf(connId)).clear();
  }

  private cacheOf(connId: string): FileCache {
    return new FileCache(join(this.o.cacheDir, "panel", connId.toLowerCase()));
  }

  /**
   * Keeps the credential a pairing brought, in this Space's own session and nowhere else
   * (docs/electron-desktop.md#a-paired-space); false when the session did not keep it.
   */
  async keepCredential(connId: string, url: string, c: Credential): Promise<boolean> {
    const jar = electronSession.fromPartition(partitionOf(connId)).cookies;
    await jar.set({ url, name: CREDENTIAL, value: c.value, path: "/", secure: true, httpOnly: true, sameSite: "lax", expirationDate: c.until });
    await jar.flushStore();
    return (await jar.get({ url, name: CREDENTIAL })).some((x) => x.value === c.value);
  }
}
