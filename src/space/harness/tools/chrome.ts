import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { decode, type Fields, fieldsOrNull, integer, object, optional, string, unknown } from "../../decode.ts";
import { clip } from "../../text.ts";
import { beginGroup, OWN_GROUP, signalGroup } from "../process-group.ts";

/**
 * A headless Chrome for one look at a page (screenshot.ts): found on the machine, started on an empty profile of
 * its own, spoken to over the DevTools protocol, and ended with all it started. Nothing of the person's browser is
 * in it: no sign-ins, no extensions, no history.
 */

type Env = Record<string, string | undefined>;

const MAC_APPS = ["Google Chrome", "Chromium", "Microsoft Edge", "Brave Browser"];
const NAMES = ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "microsoft-edge", "brave-browser"];
const WINDOWS_APPS = ["Google/Chrome/Application/chrome.exe", "Microsoft/Edge/Application/msedge.exe", "BraveSoftware/Brave-Browser/Application/brave.exe"];
/** Where Playwright keeps the ones it brings along. */
const BROUGHT = "{chromium,chromium_headless_shell}-*/chrome-*/{chrome,headless_shell,chrome-headless-shell,*.app/Contents/MacOS/*,chrome.exe}";

/**
 * The browser to start; undefined when the machine has none. `env` is this process's own environment: a project's
 * settings must not name a program that then runs outside the sandbox.
 */
export async function findChrome(env: Env = process.env): Promise<string | undefined> {
  if (env.CHROME) return existsSync(env.CHROME) ? env.CHROME : undefined;
  const home = env.HOME || homedir();
  const usual =
    process.platform === "darwin"
      ? ["/Applications", join(home, "Applications")].flatMap((dir) => MAC_APPS.map((app) => join(dir, `${app}.app`, "Contents", "MacOS", app)))
      : process.platform === "win32"
        ? [env.PROGRAMFILES, env["PROGRAMFILES(X86)"], env.LOCALAPPDATA].flatMap((dir) => (dir ? WINDOWS_APPS.map((app) => join(dir, app)) : []))
        : NAMES.flatMap((name) => Bun.which(name, { PATH: env.PATH ?? "" }) ?? []);
  const found = usual.find((path) => existsSync(path));
  if (found) return found;
  const kept = env.PLAYWRIGHT_BROWSERS_PATH || (process.platform === "darwin" ? join(home, "Library", "Caches", "ms-playwright") : process.platform === "win32" ? join(env.LOCALAPPDATA ?? home, "ms-playwright") : join(home, ".cache", "ms-playwright"));
  if (!existsSync(kept)) return undefined;
  const brought = await Array.fromAsync(new Bun.Glob(BROUGHT).scan({ cwd: kept, onlyFiles: true }));
  const version = (path: string) => Number(/-(\d+)/.exec(path)?.[1]);
  return brought.sort((a, b) => version(b) - version(a)).map((path) => join(kept, path))[0];
}

/** What a browser needs of the environment; the keys and tokens in it are not a page's business. */
const PASSED = /^(HOME|PATH|TMPDIR|TEMP|TMP|LANG|LC_\w+|TZ|DISPLAY|WAYLAND_DISPLAY|XDG_RUNTIME_DIR|XAUTHORITY|FONTCONFIG_\w+|SYSTEMROOT|WINDIR|LOCALAPPDATA|APPDATA|USERPROFILE|PROGRAMFILES.*|HTTPS?_PROXY|ALL_PROXY|NO_PROXY)$/i;

/** What a page may reach: nothing but files, this machine too, or the internet. Names and addresses alike, for every kind of connection. */
export type Reach = "files" | "machine" | "internet";
const LOCAL = ["localhost", "*.localhost", "127.0.0.1", "[::1]"];
const reachRule = (reach: Reach) => (reach === "internet" ? [] : [`--host-resolver-rules=${["MAP * ~NOTFOUND", ...(reach === "machine" ? LOCAL.map((host) => `EXCLUDE ${host}`) : [])].join(", ")}`]);

const chromeArgs = (profile: string, reach: Reach) => [
  "--headless=new", `--user-data-dir=${profile}`, "--remote-debugging-port=0",
  // Off the person's own state: without `--disable-updater-scheduler` Chrome on macOS starts the updater of their real one.
  "--use-mock-keychain", "--no-first-run", "--no-default-browser-check", "--disable-background-networking", "--disable-component-update", "--disable-sync", "--disable-updater-scheduler", "--disable-breakpad", "--disable-extensions",
  "--hide-scrollbars", "--mute-audio", "--force-color-profile=srgb", "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
  ...reachRule(reach),
  ...(process.platform === "linux" ? ["--disable-dev-shm-usage", ...(process.getuid?.() === 0 ? ["--no-sandbox"] : [])] : []),
  "about:blank",
];

const message = object({ id: optional(integer), method: optional(string), params: unknown, result: unknown, error: unknown, sessionId: optional(string) });

export type Chrome = {
  send(method: string, params?: Fields, session?: string): Promise<Fields>;
  on(listener: (method: string, params: Fields) => void): void;
  ended(): boolean;
  close(): Promise<void>;
};

/** The first start after a machine's own takes far longer than the next ones: over 20 seconds on a Windows runner. */
const START_MS = 40_000;

/** Starts the browser; when `signal` says so it is ended at once, and what waits for it fails. */
export async function startChrome(path: string, reach: Reach, signal: AbortSignal): Promise<Chrome> {
  const profile = await mkdtemp(join(tmpdir(), "space-look-"));
  const log = join(profile, "chrome.log");
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => PASSED.test(name)));
  const proc = Bun.spawn([path, ...chromeArgs(profile, reach)], { ...OWN_GROUP, env, cwd: profile, stdin: "ignore", stdout: "ignore", stderr: Bun.file(log) });
  beginGroup(proc.pid);
  let socket: WebSocket | undefined;
  const end = async () => {
    signal.removeEventListener("abort", stop);
    socket?.close();
    signalGroup(proc.pid, "SIGKILL");
    await proc.exited;
    // Its helpers may still be writing there for a moment.
    await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {});
  };
  const stop = () => void signalGroup(proc.pid, "SIGKILL");
  signal.addEventListener("abort", stop);
  try {
    const address = await debuggerAddress(join(profile, "DevToolsActivePort"), () => proc.exitCode !== null || proc.signalCode !== null || signal.aborted);
    if (!address) throw new Error(`${path} did not start. ${startProblem(await Bun.file(log).text().catch(() => ""))}`);
    const talk = await connect(address);
    socket = talk.socket;
    return { send: talk.send, on: talk.on, ended: talk.ended, close: end };
  } catch (e) {
    await end();
    throw e;
  }
}

function startProblem(log: string): string {
  if (log.includes("No usable sandbox")) return "This Linux does not let it make its sandbox. A Chrome installed from Google's package (google-chrome-stable) can.";
  const last = log.trim().split("\n").filter((l) => /error|fatal|cannot|failed/i.test(l)).at(-1);
  return last ? `It said: ${clip(last, 300)}` : "";
}

/** The port and path Chrome writes once it listens: the port is any free one, and the path cannot be guessed. */
async function debuggerAddress(file: string, ended: () => boolean): Promise<string | null> {
  for (const until = Date.now() + START_MS; Date.now() < until && !ended(); await Bun.sleep(25)) {
    // Asked anew each time: a `Bun.file` made before the file is there goes on saying it is not.
    const [port, path] = (await Bun.file(file).text().catch(() => "")).trim().split("\n");
    if (port && path) return `ws://127.0.0.1:${port}${path}`;
  }
  return null;
}

async function connect(address: string): Promise<Omit<Chrome, "close"> & { socket: WebSocket }> {
  const socket = new WebSocket(address);
  const waiting = new Map<number, { method: string; done(result: Fields): void; fail(e: Error): void }>();
  const listeners: ((method: string, params: Fields) => void)[] = [];
  let last = 0, closed = false;
  socket.onmessage = (e) => {
    const m = decode(String(e.data), message, "Chrome");
    const call = m.id === undefined ? undefined : waiting.get(m.id);
    if (call && m.id !== undefined) {
      waiting.delete(m.id);
      const error = fieldsOrNull(m.error);
      if (error) call.fail(new Error(`${call.method}: ${String(error.message)}`));
      else call.done(fieldsOrNull(m.result) ?? {});
    } else if (m.method) for (const listener of listeners) listener(m.method, fieldsOrNull(m.params) ?? {});
  };
  socket.onclose = () => {
    closed = true;
    for (const call of waiting.values()) call.fail(new Error("The browser has ended"));
    waiting.clear();
  };
  await new Promise<void>((opened, failed) => {
    socket.onopen = () => opened();
    socket.onerror = () => failed(new Error("The browser does not answer"));
  });
  return {
    socket,
    ended: () => closed,
    on: (listener) => void listeners.push(listener),
    send: (method, params = {}, session) =>
      new Promise((done, fail) => {
        if (closed) return fail(new Error("The browser has ended"));
        const id = ++last;
        waiting.set(id, { method, done, fail });
        socket.send(JSON.stringify({ id, method, params, ...(session ? { sessionId: session } : {}) }));
      }),
  };
}
