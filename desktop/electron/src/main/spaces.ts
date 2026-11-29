/**
 * One Electron session per saved Space (docs/electron-desktop.md#signing-in), as the Mac client keeps
 * one WebKit data store per connection: `persist:space-<id>`. The person signs in on the Space's
 * own pages inside the window, the session keeps the cookies, and every request of the client to
 * that Space goes through it: the panel's (src/main/proxy.ts), the client's own
 * (src/main/space-client.ts), its apps' tabs (src/main/views.ts). No bearer token anywhere.
 *
 * The session's user agent carries `AISpaceDesktop/<v>` (src/shared/user-agent.ts). Permissions:
 * the microphone for a page of the Space's own origin once the system allows it, writing to the
 * clipboard, nothing else. Downloads go to the Downloads folder. Sign Out clears the partition.
 */
import { app, session as electronSession, type Session, systemPreferences } from "electron";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Connection } from "../../../linux/src/core/connections.ts";
import { grantsMicrophone } from "../../../linux/src/core/navigation.ts";
import { downloadName } from "../shared/app-view.ts";
import type { Platform } from "../shared/platform.ts";
import { userAgent } from "../shared/user-agent.ts";
import { FileCache } from "./files.ts";
import { SpaceMonitor } from "./monitor.ts";
import type { ProxyFetch } from "./proxy.ts";
import { sessionFetch } from "./session-fetch.ts";
import { SpaceClient } from "./space-client.ts";

export const partitionOf = (connId: string) => `persist:space-${connId.toLowerCase()}`;

export type Space = {
  conn: Connection;
  session: Session;
  fetch: ProxyFetch;
  client: SpaceClient;
  monitor: SpaceMonitor;
  cache: FileCache;
};

export type SpacesOptions = { platform: Platform; version: string; cacheDir: string; log: (line: string) => void; onChange: (connId: string) => void };

let fakeMicrophone = false;
/** A developer run with Chromium's made-up microphone (`--fake-media`): the system is not asked. */
export const useFakeMicrophone = () => void (fakeMicrophone = true);

/** The system's microphone permission, asked for on macOS the first time. */
export async function microphoneAllowed(platform: Platform): Promise<boolean> {
  if (platform === "linux" || fakeMicrophone) return true;
  try {
    const s = systemPreferences.getMediaAccessStatus("microphone");
    if (s === "granted") return true;
    if (s === "not-determined" && platform === "darwin") return systemPreferences.askForMediaAccess("microphone");
  } catch {}
  return false;
}

/** Permissions of a session: the microphone for `allowed` origins only, clipboard writes, nothing else. */
export function guardPermissions(ses: Session, platform: Platform, allowed: (requestingUrl: string) => boolean): void {
  ses.setPermissionRequestHandler((_wc, permission, cb, details) => {
    if (permission === "clipboard-sanitized-write") return cb(true);
    if (permission === "media") {
      const types = (details as { mediaTypes?: string[] }).mediaTypes ?? [];
      if (!types.length || types.some((t) => t !== "audio") || !allowed(details.requestingUrl ?? "")) return cb(false);
      void microphoneAllowed(platform).then(cb, () => cb(false));
      return;
    }
    cb(false);
  });
  ses.setPermissionCheckHandler((_wc, permission, requestingOrigin, details) => {
    if (permission === "clipboard-sanitized-write") return true;
    if (permission === "media" && (details as { mediaType?: string }).mediaType === "audio") return allowed(requestingOrigin);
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
    guardPermissions(ses, this.o.platform, (url) => grantsMicrophone("microphone", url, conn.url, conn.url));
    if (!had) {
      ses.on("will-download", (_e, item) => {
        const dir = app.getPath("downloads");
        item.setSavePath(join(dir, downloadName(item.getFilename(), (n) => existsSync(join(dir, n)))));
        this.o.log(`download to ${dir}`);
      });
    }
    const fetchImpl: ProxyFetch = sessionFetch(ses);
    const client = new SpaceClient(conn.url, fetchImpl);
    const cache = new FileCache(join(this.o.cacheDir, "panel", key));
    const space: Space = { conn, session: ses, fetch: fetchImpl, client, cache, monitor: new SpaceMonitor(client, { cache, onChange: () => this.o.onChange(conn.id) }) };
    this.spaces.set(key, space);
    return space;
  }

  /** Lets go of the Spaces no longer saved. */
  prune(saved: Connection[]): void {
    const keep = new Set(saved.map((c) => c.id.toLowerCase()));
    for (const k of [...this.spaces.keys()]) if (!keep.has(k)) this.spaces.delete(k);
  }

  /** Sign Out: the partition's cookies, storage and cache, and the panel's last answers, are removed. */
  async signOut(connId: string): Promise<void> {
    const ses = this.get(connId)?.session ?? electronSession.fromPartition(partitionOf(connId));
    await ses.clearStorageData();
    await ses.clearCache();
    await this.get(connId)?.cache.clear();
  }
}
