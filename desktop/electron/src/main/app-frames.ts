/**
 * The frames of apps on another site in the shell (docs/electron-desktop.md#apps-of-other-machines), signed in as their
 * own tabs are. Chromium sends a frame there no `SameSite` cookie and keeps none it is given. For the origins of the
 * Space's own apps alone, and only for requests of the app's page in the shell (src/shared/app-frames.ts `asOwnTab`), the
 * session's cookies for the address go along and those of the answer are kept, each with its own limits. Any other
 * page, and a frame of another site inside an app, gets what a browser gives it.
 *
 * An access layer sends a page without its cookie to its sign-in, which refuses frames. While the person is signed in to
 * the layer itself, that way ends at the app again with a new cookie: the client goes it, each step a request of its own,
 * and loads the frame again. Where it ends at a sign-in the load is cancelled and the page told, and it offers the
 * app's tab; once that tab has shown the app, the frame is loaded.
 */
import type { OnBeforeSendHeadersListenerDetails, OnHeadersReceivedListenerDetails, Session, WebContents } from "electron";
import { SHELL_HEADER } from "../../../../src/space/app-bar.ts";
import { asOwnTab, framePatterns, leadsAway, pageOrigin, readSetCookie, type ShellFrames, withCookies } from "../shared/app-frames.ts";
import type { ProxyFetch } from "./proxy.ts";

const MAX_STEPS = 12;
const STEP_MS = 10_000;
/** A frame sent to a sign-in again this soon after the way was gone: the cookie does not hold. */
const AGAIN_MS = 5000;

export type AppFramesOptions = {
  session: Session;
  /** The session's requests, a redirect answered as it is (session-fetch.ts). */
  fetch: ProxyFetch;
  /** The page of the shell a request came from, by its `webContentsId`; undefined for any other page. */
  shell: (id: number | undefined) => WebContents | undefined;
  /** What the page is told changed. */
  changed: () => void;
  log: (line: string) => void;
};

type Details = Pick<OnBeforeSendHeadersListenerDetails | OnHeadersReceivedListenerDetails, "url" | "method" | "resourceType" | "frame" | "webContentsId">;

export class AppFrames {
  private origins: string[] = [];
  private readonly waiting = new Set<string>();
  private readonly went = new Map<string, number>();
  constructor(private readonly o: AppFramesOptions) {}

  get state(): ShellFrames {
    return { open: this.origins, signIn: [...this.waiting].sort() };
  }

  /** The origins to help now: `helpedOrigins` of the Space's apps. */
  take(origins: string[]): void {
    if (origins.join() === this.origins.join()) return;
    this.origins = origins;
    for (const o of this.waiting) if (!origins.includes(o)) this.waiting.delete(o);
    this.listen();
    this.o.changed();
  }

  /** A page of the Space's session was shown: an app that waited for a sign-in has it. True when one did. */
  shown(url: string, status: number): boolean {
    if (status >= 400 || !this.waiting.delete(pageOrigin(url))) return false;
    this.went.delete(pageOrigin(url));
    this.o.changed();
    return true;
  }

  private listen(): void {
    const { webRequest, cookies } = this.o.session;
    if (!this.origins.length) {
      webRequest.onBeforeSendHeaders(null);
      webRequest.onHeadersReceived(null);
      return;
    }
    const filter = { urls: framePatterns(this.origins) };
    webRequest.onBeforeSendHeaders(filter, (d, done) => {
      const h = d.requestHeaders;
      const shell = this.shellOf(d, h.Origin ?? h.origin);
      if (!shell) return done({});
      const key = Object.keys(h).find((k) => k.toLowerCase() === "cookie") ?? "Cookie";
      const mark: Record<string, string> = new URL(d.url).pathname.startsWith("/_space/") ? { [SHELL_HEADER]: shell } : {};
      cookies.get({ url: d.url.replace(/^ws/i, "http") }).then(
        (jar) => {
          const cookie = withCookies(h[key], jar);
          done({ requestHeaders: { ...h, ...mark, ...(cookie ? { [key]: cookie } : {}) } });
        },
        () => done({}),
      );
    });
    webRequest.onHeadersReceived(filter, (d, done) => {
      const h = d.responseHeaders ?? {};
      if (!this.shellOf(d, pageOrigin(d.url))) return done({});
      const location = Object.entries(h).find(([k]) => k.toLowerCase() === "location")?.[1]?.[0];
      if (d.resourceType === "subFrame" && d.method === "GET" && leadsAway(d.statusCode, location, d.url)) {
        void this.signIn(d.url).then((ok) => done(ok ? { statusLine: "HTTP/1.1 302 Found", responseHeaders: { location: [d.url], "cache-control": ["no-store"] } } : { cancel: true }));
        return;
      }
      const lines = Object.entries(h).flatMap(([k, v]) => (k.toLowerCase() === "set-cookie" ? v : []));
      if (!lines.length) return done({});
      // In the jar before the page has the answer: its next request may need them.
      void Promise.all(lines.map((line) => this.keep(line, d.url))).then(() => done({}));
    });
  }

  /** Keeps a cookie of an answer as the app's own tab would; one the jar refuses is left out, as there. */
  private async keep(line: string, url: string): Promise<void> {
    const c = readSetCookie(line, url.replace(/^ws/i, "http"), Date.now());
    if (!c) return;
    const { gone, ...cookie } = c;
    const { cookies } = this.o.session;
    await (gone ? cookies.remove(cookie.url, cookie.name) : cookies.set(cookie)).catch((e: Error) => this.o.log(`frames: ${pageOrigin(url)} cookie ${cookie.name}: ${e.message}`));
  }

  /** The origin of the shell's page this request belongs to as an app's own; null for any other request. */
  private shellOf(d: Details, from: string | undefined): string | null {
    const wc = this.o.shell(d.webContentsId);
    if (!wc) return null;
    try {
      // A frame may be gone by now.
      return asOwnTab({ url: d.url, method: d.method, type: d.resourceType, from }, d.frame, wc.mainFrame) ? wc.mainFrame.origin : null;
    } catch {
      return null;
    }
  }

  /** The way through the access layer to `url`; false, and said to the page, when it ends elsewhere. */
  private async signIn(url: string): Promise<boolean> {
    const app = pageOrigin(url);
    const again = Date.now() - (this.went.get(app) ?? 0) < AGAIN_MS;
    const ok = !again && (await this.reach(url, app));
    this.o.log(`frames: ${app} ${ok ? "signed in again" : "waits for a sign-in"}`);
    if (ok) this.went.set(app, Date.now());
    else if (!this.waiting.has(app)) {
      this.waiting.add(app);
      this.o.changed();
    }
    return ok;
  }

  private async reach(url: string, app: string): Promise<boolean> {
    let at = url;
    try {
      for (let i = 0; i < MAX_STEPS; i++) {
        const r = await this.o.fetch(at, { method: "GET", headers: { accept: "text/html" }, signal: AbortSignal.timeout(STEP_MS) });
        void r.body?.cancel().catch(() => {});
        const to = r.headers.get("location");
        if (r.status < 300 || r.status > 399 || !to) return pageOrigin(at) === app && r.status !== 401 && r.status !== 403;
        at = new URL(to, at).href;
        if (!at.startsWith("https:")) return false;
      }
    } catch (e) {
      this.o.log(`frames: ${app}: ${(e as Error).message}`);
    }
    return false;
  }
}
