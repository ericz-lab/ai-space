/**
 * The smallest Chrome DevTools Protocol client verify-app.ts needs: find a Chrome, start it headless
 * on a throwaway profile, and talk to it over one browser WebSocket with flat sessions. Bun only, no
 * imports from outside this folder (the skill is linked into workspaces on other machines). The
 * repository's verify-space CLI (.claude/skills/verify-space/control-space.ts) shares the client,
 * connected to one page target; `onClose`, `closed` and the connect timeout are there for it.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const MAC_CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
export const PATH_CHROMES = ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser"];

/** `CHROME`, then the macOS app, then the usual names on PATH; undefined when there is none. */
export async function findChrome(env: Record<string, string | undefined> = process.env, which: (cmd: string) => string | null = (c) => Bun.which(c)): Promise<string | undefined> {
  if (env.CHROME) return (await Bun.file(env.CHROME).exists()) ? env.CHROME : undefined;
  if (await Bun.file(MAC_CHROME).exists()) return MAC_CHROME;
  for (const name of PATH_CHROMES) {
    const p = which(name);
    if (p) return p;
  }
  return undefined;
}

type Pending = { resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void; method: string };
export type CdpEvent = { method: string; params: Record<string, unknown>; sessionId?: string };

export class Cdp {
  private next = 1;
  private pending = new Map<number, Pending>();
  private listeners = new Set<(e: CdpEvent) => void>();
  private closers = new Set<() => void>();
  private isClosed = false;
  private constructor(private ws: WebSocket) {
    ws.onmessage = (m) => {
      const msg = JSON.parse(String(m.data)) as { id?: number; result?: Record<string, unknown>; error?: { message: string }; method?: string; params?: Record<string, unknown>; sessionId?: string };
      if (msg.id !== undefined) {
        const p = this.pending.get(msg.id);
        if (!p) return;
        this.pending.delete(msg.id);
        if (msg.error) p.reject(new Error(`${p.method}: ${msg.error.message}`));
        else p.resolve(msg.result ?? {});
      } else if (msg.method) {
        for (const l of this.listeners) l({ method: msg.method, params: msg.params ?? {}, ...(msg.sessionId ? { sessionId: msg.sessionId } : {}) });
      }
    };
    ws.onclose = () => {
      this.isClosed = true;
      for (const p of this.pending.values()) p.reject(new Error(`${p.method}: Chrome closed the DevTools connection`));
      this.pending.clear();
      for (const f of this.closers) f();
    };
  }

  /** `url` is the browser's socket, or one page's (`ws://…/devtools/page/<id>`); rejects after `timeoutMs`. */
  static connect(url: string, timeoutMs = 10_000): Promise<Cdp> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      const timer = setTimeout(() => {
        ws.close();
        reject(new Error(`no DevTools connection to ${url} within ${timeoutMs} ms`));
      }, timeoutMs);
      ws.onopen = () => { clearTimeout(timer); resolve(new Cdp(ws)); };
      ws.onerror = () => { clearTimeout(timer); reject(new Error(`could not open the DevTools socket ${url}`)); };
    });
  }

  get closed(): boolean {
    return this.isClosed;
  }

  /** Called once when the socket closes (Chrome exited, or `close`). Returns the unsubscribe. */
  onClose(fn: () => void): () => void {
    this.closers.add(fn);
    return () => this.closers.delete(fn);
  }

  send<T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}, sessionId?: string, timeoutMs = 30_000): Promise<T> {
    if (this.isClosed) return Promise.reject(new Error(`${method}: the DevTools connection is closed`));
    const id = this.next++;
    this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} did not answer in ${timeoutMs} ms`));
      }, timeoutMs);
      this.pending.set(id, {
        method,
        resolve: (v) => { clearTimeout(timer); resolve(v as T); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
    });
  }

  on(listener: (e: CdpEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  close(): void {
    try { this.ws.close(); } catch { /* already closed */ }
  }
}

export type Browser = { cdp: Cdp; close(): Promise<void>; pid: number };

/**
 * Flags that keep a throwaway Chrome off this machine's own state; both tools pass them.
 * `--disable-updater-scheduler` is the one that matters on macOS: without it Google Chrome, about
 * 20 s after start, runs its bundled `GoogleUpdater --install` and then `--wake-all`, which work in
 * the real ~/Library/Application Support/Google/GoogleUpdater whatever HOME and --user-data-dir say
 * (observed with Chrome 158; none of the other flags here stopped it). The rest is hygiene.
 */
export const QUIET_CHROME_FLAGS = [
  "--use-mock-keychain", "--no-first-run", "--no-default-browser-check",
  "--disable-background-networking", "--disable-component-update", "--disable-sync", "--disable-updater-scheduler",
];

/** The command line `launch` starts Chrome with (minus the binary). */
export function launchArgs(profile: string): string[] {
  return [
    "--headless=new", ...QUIET_CHROME_FLAGS,
    `--user-data-dir=${profile}`, "--remote-debugging-port=0", "--hide-scrollbars", "--mute-audio", "--disable-extensions",
    ...(process.platform === "linux" ? ["--disable-dev-shm-usage", ...(process.getuid?.() === 0 ? ["--no-sandbox"] : [])] : []),
    "about:blank",
  ];
}

/** Start Chrome headless on a temporary profile and connect to it; `close` stops only that process and removes the profile. */
export async function launch(chrome: string, opts: { timeoutMs?: number } = {}): Promise<Browser> {
  const profile = mkdtempSync(join(tmpdir(), "verify-app-chrome-"));
  const args = launchArgs(profile);
  // stderr to a file: Chrome is chatty, and an unread pipe fills up and stalls it.
  const logFile = join(profile, "chrome.log");
  const proc = Bun.spawn([chrome, ...args], { stdout: "ignore", stderr: Bun.file(logFile) });
  const stop = async () => {
    if (proc.exitCode === null) {
      proc.kill();
      const gone = await Promise.race([proc.exited.then(() => true), Bun.sleep(3000).then(() => false)]);
      if (!gone) proc.kill(9);
      await proc.exited;
    }
    rmSync(profile, { recursive: true, force: true });
  };
  // node:fs, not Bun.file: a BunFile made before the file exists keeps saying it does not.
  const portFile = join(profile, "DevToolsActivePort");
  const deadline = Date.now() + (opts.timeoutMs ?? 20_000);
  while (!existsSync(portFile)) {
    if (proc.exitCode !== null || Date.now() > deadline) {
      const log = await Bun.file(logFile).text().catch(() => "");
      const err = proc.exitCode !== null ? `exit ${proc.exitCode}: ${log.trim().split("\n").slice(-3).join(" | ")}` : "no DevToolsActivePort file in time";
      await stop();
      throw new Error(`Chrome did not start (${chrome}): ${err}`);
    }
    await Bun.sleep(50);
  }
  let lines: string[] = [];
  while (!lines[1]) {
    lines = readFileSync(portFile, "utf8").trim().split("\n");
    if (lines[1]) break;
    if (Date.now() > deadline) {
      await stop();
      throw new Error("Chrome wrote no DevTools address");
    }
    await Bun.sleep(20);
  }
  try {
    const cdp = await Cdp.connect(`ws://127.0.0.1:${lines[0]}${lines[1]}`);
    return { cdp, pid: proc.pid, close: async () => { cdp.close(); await stop(); } };
  } catch (e) {
    await stop();
    throw e;
  }
}
