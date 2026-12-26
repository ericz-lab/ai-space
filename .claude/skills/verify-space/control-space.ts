#!/usr/bin/env bun
/**
 * control-space: launch an isolated ai-space Server plus a headless Chrome on its web panel, drive
 * the panel like a user over the DevTools protocol, and capture evidence (SKILL.md beside this file).
 *
 *   bun .claude/skills/verify-space/control-space.ts <command> [args] [--session <name>] [--json]
 *   bun run control-space <command> ...
 *
 * Each invocation is a fresh process that reattaches through a state file under the OS temp folder.
 * `up` starts three processes, each in a process group of its own: the Server (`bun src/index.ts
 * start` with a temporary HOME and SPACE_HOME, SPACE_SUPERVISOR=operator), Chrome (temporary profile,
 * mock keychain) and a keeper that stays attached to the page to record console and network events
 * and to hold the viewport emulation (DevTools drops an emulation when the session that set it
 * detaches). `down` stops only those three, by pid and start time, and keeps the evidence folder.
 */
import { appendFileSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { tmpdir, userInfo } from "node:os";
import { dirname, join, resolve, sep } from "node:path";

import { STORAGE_KEY as LANG_KEY } from "../../../src/web/i18n.ts";
import { BOOT_KEY, LEGACY_KEY, STORAGE_KEY as THEME_KEY, defaultPreferences } from "../../../src/web/theme.ts";
import { Cdp as Client, QUIET_CHROME_FLAGS, findChrome } from "../../../skills/app-fix/cdp.ts";

const SELF = import.meta.path;
const ROOT = resolve(import.meta.dir, "../../..");
const ENTRY = join(ROOT, "src", "index.ts");
const CLI = "bun run control-space";

// ---------------------------------------------------------------------------------------------
// Errors and output

export class CliError extends Error {
  constructor(
    message: string,
    readonly next?: string,
    readonly code = 1,
  ) {
    super(message);
  }
}

type Ctx = { session: string; json: boolean; flags: Flags; args: string[] };

function emit(ctx: Ctx, human: string, data: Record<string, unknown>) {
  if (ctx.json) console.log(JSON.stringify({ ok: true, session: ctx.session, ...data }, null, 2));
  else if (human) console.log(human);
}

// ---------------------------------------------------------------------------------------------
// Arguments

export type Flags = Record<string, string | true | string[]>;
/** Flags that take a value, across all commands; any other `--x` is a boolean. */
export const VALUE_FLAGS = new Set(["session", "evidence", "timeout", "quiet", "within", "name", "ms", "text", "env", "at", "to", "dx", "dy"]);
/** Value flags that may repeat: each occurrence is kept, in order, as a list. */
export const REPEAT_FLAGS = new Set(["env"]);

export function parseArgs(argv: string[]): { command: string | undefined; args: string[]; flags: Flags } {
  const flags: Flags = {};
  const args: string[] = [];
  let command: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--") {
      const rest = argv.slice(i + 1);
      if (command === undefined && rest.length) command = rest.shift();
      args.push(...rest);
      break;
    }
    if (a.startsWith("--") && a.length > 2) {
      const eq = a.indexOf("=");
      const name = eq === -1 ? a.slice(2) : a.slice(2, eq);
      let value: string | true;
      if (eq !== -1) value = a.slice(eq + 1);
      else if (VALUE_FLAGS.has(name)) {
        const v = argv[++i];
        if (v === undefined) throw new CliError(`--${name} needs a value`, `${CLI} ${command ?? ""} --help`.replace(/\s+/g, " "), 2);
        value = v;
      } else value = true;
      if (REPEAT_FLAGS.has(name) && typeof value === "string") {
        const prior = flags[name];
        flags[name] = [...(Array.isArray(prior) ? prior : []), value];
      } else flags[name] = value;
      continue;
    }
    if (a === "-h") {
      flags.help = true;
      continue;
    }
    if (command === undefined) command = a;
    else args.push(a);
  }
  return { command, args, flags };
}

export function validSession(name: string): string {
  if (!/^[a-z0-9][a-z0-9-]{0,31}$/i.test(name)) throw new CliError(`session name "${name}" must be 1-32 letters, digits or dashes`, `${CLI} up --session verify-2`, 2);
  return name;
}

export type Target = { kind: "css"; selector: string } | { kind: "text"; text: string; exact: boolean } | { kind: "role"; role: string; name?: string; prefix?: true };

/**
 * `text=Send` (contains, any case), `text="Send"` (exact), `role=button[name="Send"]` (exact name),
 * `role=button[name^="Updates"]` (name starts with it: a tab whose count joins its name, "Updates 2"),
 * else a CSS selector.
 */
export function parseTarget(raw: string): Target {
  const s = raw.trim();
  if (!s) throw new CliError("empty target", `${CLI} click --help`, 2);
  if (s.startsWith("role=")) {
    const m = /^role=([A-Za-z]+)(?:\[name(\^?)=(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)')\])?$/.exec(s);
    if (!m) throw new CliError(`cannot read the role target ${s}: write role=<role>, role=<role>[name="<accessible name>"] or role=<role>[name^="<start of the name>"]`, `${CLI} snapshot`, 2);
    const name = m[3] ?? m[4];
    return { kind: "role", role: m[1]!, ...(name !== undefined ? { name: name.replace(/\\(.)/g, "$1") } : {}), ...(name !== undefined && m[2] ? { prefix: true as const } : {}) };
  }
  if (s.startsWith("text=")) {
    const t = s.slice(5);
    const q = /^"(.*)"$|^'(.*)'$/.exec(t);
    if (q) return { kind: "text", text: q[1] ?? q[2] ?? "", exact: true };
    if (!t.trim()) throw new CliError("empty text= target", `${CLI} snapshot`, 2);
    return { kind: "text", text: t, exact: false };
  }
  return { kind: "css", selector: s };
}

export type KeyPress = { key: string; code: string; windowsVirtualKeyCode: number; modifiers: number; text?: string };

const NAMED_KEYS: Record<string, [key: string, vk: number, text?: string]> = {
  Enter: ["Enter", 13, "\r"],
  Escape: ["Escape", 27],
  Tab: ["Tab", 9],
  Backspace: ["Backspace", 8],
  Delete: ["Delete", 46],
  Space: [" ", 32, " "],
  ArrowUp: ["ArrowUp", 38],
  ArrowDown: ["ArrowDown", 40],
  ArrowLeft: ["ArrowLeft", 37],
  ArrowRight: ["ArrowRight", 39],
  Home: ["Home", 36],
  End: ["End", 35],
  PageUp: ["PageUp", 33],
  PageDown: ["PageDown", 34],
};
const MODIFIERS: Record<string, number> = { alt: 1, option: 1, control: 2, ctrl: 2, meta: 4, cmd: 4, command: 4, shift: 8 };

/** `Meta+KeyK`, `Shift+Tab`, `Enter`, `Escape`, `a`, `F5`: modifiers, then one key by its `code` or a single character. */
export function parseKey(spec: string): KeyPress {
  const parts = spec.split("+").filter((p, i, all) => p !== "" || i === all.length - 1);
  if (spec.endsWith("++")) parts.splice(parts.length - 1, 1, "+");
  const last = parts.pop();
  if (!last) throw new CliError(`no key in "${spec}"`, `${CLI} press --help`, 2);
  let modifiers = 0;
  for (const p of parts) {
    const bit = MODIFIERS[p.toLowerCase()];
    if (bit === undefined) throw new CliError(`unknown modifier "${p}" in "${spec}" (Meta, Control, Alt, Shift)`, `${CLI} press --help`, 2);
    modifiers |= bit;
  }
  const shift = (modifiers & 8) !== 0;
  const plain = (modifiers & 7) === 0;
  let key: string, code: string, vk: number, text: string | undefined;
  const named = NAMED_KEYS[last];
  const fn = /^F([1-9]|1[0-2])$/.exec(last);
  const letter = /^Key([A-Z])$/.exec(last) ?? (/^[a-zA-Z]$/.test(last) ? [last, last.toUpperCase()] : null);
  const digit = /^Digit([0-9])$/.exec(last) ?? (/^[0-9]$/.test(last) ? [last, last] : null);
  if (named) [key, vk, text] = [named[0], named[1], named[2]], (code = last);
  else if (fn) (key = last), (code = last), (vk = 111 + Number(fn[1]));
  else if (letter) {
    const up = letter[1]!;
    key = shift ? up : up.toLowerCase();
    code = `Key${up}`;
    vk = up.charCodeAt(0);
    text = key;
  } else if (digit) (key = digit[1]!), (code = `Digit${digit[1]}`), (vk = 48 + Number(digit[1])), (text = key);
  else if ([...last].length === 1) (key = last), (code = ""), (vk = 0), (text = last);
  else throw new CliError(`unknown key "${last}": use a code such as KeyK, Digit1, Enter, Escape, Tab, Backspace, ArrowDown, F5, or one character`, `${CLI} press --help`, 2);
  return { key, code, windowsVirtualKeyCode: vk, modifiers, ...(plain && text !== undefined ? { text } : {}) };
}

export type Viewport = { width: number; height: number; mobile: boolean; scale: number };

/** `375` (a phone: touch, 2x), `1440` (a desktop), or `WxH` (a desktop unless `mobile`). */
export function parseViewport(spec: string, mobile = false): Viewport {
  if (spec === "375") return { width: 375, height: 812, mobile: true, scale: 2 };
  if (spec === "1440") return { width: 1440, height: 900, mobile: false, scale: 1 };
  const m = /^(\d{3,4})x(\d{3,4})$/.exec(spec);
  if (!m) throw new CliError(`viewport "${spec}" is not 375, 1440 or WxH`, `${CLI} viewport 1440`, 2);
  const [width, height] = [Number(m[1]), Number(m[2])];
  if (width < 200 || height < 200 || width > 4000 || height > 4000) throw new CliError(`viewport ${spec} is outside 200..4000`, `${CLI} viewport 1440`, 2);
  return { width, height, mobile, scale: mobile ? 2 : 1 };
}

// ---------------------------------------------------------------------------------------------
// State

type Proc = { pid: number; start: string };
export type State = {
  version: 1;
  session: string;
  root: string;
  runDir: string;
  home: string;
  spaceHome: string;
  profile: string;
  evidence: string;
  url: string;
  port: number;
  packagePort: number;
  cdpPort?: number;
  targetId?: string;
  pids: { server?: Proc; chrome?: Proc; keeper?: Proc };
  consoleCursor: number;
  networkCursor: number;
  shots: number;
  viewport: Viewport;
  createdAt: string;
  /** The Server's `--env` variables, kept for `restart`. */
  extraEnv?: Record<string, string>;
};

export const baseDir = () => process.env.CONTROL_SPACE_DIR?.trim() || join(tmpdir(), "control-space");
export const statePath = (session: string) => join(baseDir(), `${session}.json`);

export function readState(session: string): State | null {
  const p = statePath(session);
  if (!existsSync(p)) return null;
  const s = JSON.parse(readFileSync(p, "utf8")) as State;
  if (s.version !== 1 || s.session !== session) throw new CliError(`the state file ${p} is not one this version wrote`, `rm ${p}`);
  return s;
}

export function writeState(s: State) {
  mkdirSync(baseDir(), { recursive: true });
  const p = statePath(s.session);
  writeFileSync(`${p}.tmp`, JSON.stringify(s, null, 2));
  renameSync(`${p}.tmp`, p);
}

export function removeState(session: string) {
  rmSync(statePath(session), { force: true });
}

function needState(ctx: Ctx): State {
  const s = readState(ctx.session);
  if (!s) throw new CliError(`no instance for session "${ctx.session}"`, `${CLI} up${ctx.session === "default" ? "" : ` --session ${ctx.session}`}`);
  return s;
}

const sess = (s: { session: string }) => (s.session === "default" ? "" : ` --session ${s.session}`);

// ---------------------------------------------------------------------------------------------
// Isolation: the rules a child of `up` must meet before it starts

/** The real home and workspace of this user, whatever HOME and SPACE_HOME the caller set. */
export function realPlaces(env: Record<string, string | undefined> = process.env) {
  const home = userInfo().homedir;
  const places = new Set([home, join(home, ".ai-space")]);
  for (const v of [env.HOME, env.SPACE_HOME]) if (v?.trim()) places.add(resolve(v));
  return [...places];
}

const inside = (child: string, parent: string) => child === parent || child.startsWith(parent.endsWith(sep) ? parent : parent + sep);

/** Throws unless HOME and SPACE_HOME are fresh folders under the run folder and the supervisor is `operator`. */
export function assertIsolated(env: Record<string, string>, runDir: string, real: string[] = realPlaces()) {
  // Through links (/var is /private/var on macOS), also for a path that does not exist yet.
  const canon = (p: string): string => {
    const abs = resolve(p);
    if (existsSync(abs)) return realpathSync(abs);
    const parent = dirname(abs);
    return parent === abs ? abs : join(canon(parent), abs.slice(parent.length + (parent.endsWith(sep) ? 0 : 1)));
  };
  const home = env.HOME, spaceHome = env.SPACE_HOME;
  if (!home || !spaceHome) throw new CliError("refusing to start: HOME and SPACE_HOME must both be set for the child");
  if (env.SPACE_SUPERVISOR !== "operator") throw new CliError(`refusing to start: SPACE_SUPERVISOR must be operator for the child, not ${env.SPACE_SUPERVISOR ?? "unset"}`);
  for (const [name, p] of [["HOME", home], ["SPACE_HOME", spaceHome]] as const) {
    if (!inside(canon(p), canon(runDir))) throw new CliError(`refusing to start: ${name}=${p} is not inside the run folder ${runDir}`);
    for (const r of real) {
      if (inside(canon(p), canon(r)) || inside(canon(r), canon(p))) throw new CliError(`refusing to start: ${name}=${p} overlaps the real ${r}`);
    }
  }
}

/** What `up --env KEY=VALUE` may not set: the isolation and the instance's own address stay control-space's. */
export const RESERVED_ENV = new Set(["PATH", "HOME", "TMPDIR", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "SPACE_HOME", "SPACE_HOST", "SPACE_PORT", "SPACE_PACKAGE_PORT", "SPACE_SUPERVISOR"]);

/** `up --env` values as variables for the Server, each `KEY=VALUE`; a reserved or malformed one is refused. */
export function extraEnv(values: string | true | string[] | undefined): Record<string, string> {
  const list = values === undefined ? [] : Array.isArray(values) ? values : [values];
  const out: Record<string, string> = {};
  for (const v of list) {
    if (typeof v !== "string") throw new CliError("--env needs KEY=VALUE", `${CLI} up --env SPACE_DESKTOP_ENABLED=1`, 2);
    const eq = v.indexOf("=");
    const key = eq === -1 ? "" : v.slice(0, eq);
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw new CliError(`--env "${v}" is not KEY=VALUE`, `${CLI} up --env SPACE_DESKTOP_ENABLED=1`, 2);
    if (RESERVED_ENV.has(key)) throw new CliError(`--env cannot set ${key}: control-space sets it to keep the instance isolated`, `${CLI} up --help`, 2);
    out[key] = v.slice(eq + 1);
  }
  return out;
}

/** The Server's whole environment: built from nothing, never inherited, so no caller's SPACE_* leaks in. */
export function serverEnv(o: { path: string; home: string; spaceHome: string; tmp: string; port: number; packagePort: number; session: string }): Record<string, string> {
  return {
    PATH: o.path,
    HOME: o.home,
    TMPDIR: o.tmp,
    LANG: "en_US.UTF-8",
    XDG_CONFIG_HOME: join(o.home, ".config"),
    XDG_DATA_HOME: join(o.home, ".local", "share"),
    SPACE_HOME: o.spaceHome,
    SPACE_HOST: "127.0.0.1",
    SPACE_PORT: String(o.port),
    SPACE_PACKAGE_PORT: String(o.packagePort),
    SPACE_NAME: `verify-${o.session}`,
    SPACE_DEFAULT_APPS: "none",
    SPACE_ROUTER: "none",
    // Never `space`: a Server with launchd supervision sweeps LaunchAgents it does not know.
    SPACE_SUPERVISOR: "operator",
    SPACE_DRAIN_SECONDS: "1",
  };
}

export function chromeArgs(profile: string, vp: Viewport): string[] {
  return [
    "--headless=new",
    // verify-app's set, with --disable-updater-scheduler: Google Chrome starts no GoogleUpdater.
    ...QUIET_CHROME_FLAGS,
    "--password-store=basic",
    `--user-data-dir=${profile}`,
    "--remote-debugging-port=0",
    `--window-size=${vp.width},${vp.height}`,
    "--lang=en-US",
    // Chromium's made-up microphone, granted to the page without its prompt: no run hears the person.
    "--use-fake-device-for-media-stream",
    "--use-fake-ui-for-media-stream",
    // A page left for another stays alive in the back/forward cache with its open event stream; six
    // of them take all six HTTP/1.1 connections Chrome allows one host, and the next load stalls.
    "--disable-features=BackForwardCache",
    "about:blank",
  ];
}

/**
 * The DevTools client is verify-app's (skills/app-fix/cdp.ts, which must stay standalone there); this
 * is its view for one page target: events by name, `close` as an event, results left untyped.
 */
class Cdp {
  private constructor(private c: Client) {}
  static async connect(url: string): Promise<Cdp> {
    return new Cdp(await Client.connect(url, 5_000));
  }
  send(method: string, params: Record<string, unknown> = {}, timeoutMs?: number): Promise<any> {
    return this.c.send(method, params, undefined, timeoutMs);
  }
  /** `method` is a CDP event name, or `close`. Returns the unsubscribe. */
  on(method: string, fn: (params: any) => void): () => void {
    if (method === "close") return this.c.onClose(() => fn({}));
    return this.c.on((e) => {
      if (e.method === method) fn(e.params);
    });
  }
  /** Resolves with the next such event's params, or rejects after `timeoutMs`. */
  once(method: string, timeoutMs = 30_000): Promise<any> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        off();
        reject(new Error(`no ${method} within ${timeoutMs} ms`));
      }, timeoutMs);
      const off = this.on(method, (p) => {
        clearTimeout(timer);
        off();
        resolve(p);
      });
    });
  }
  close() {
    this.c.close();
  }
}

// ---------------------------------------------------------------------------------------------
// Processes: only what `up` started, known by pid and start time

function procStart(pid: number): string | null {
  const r = Bun.spawnSync(["ps", "-o", "lstart=", "-p", String(pid)], { stdout: "pipe", stderr: "ignore" });
  const t = r.stdout.toString().trim();
  return r.exitCode === 0 && t ? t : null;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Ours when the pid is alive and started at the time `up` recorded. */
const owned = (p: Proc | undefined): p is Proc => !!p && alive(p.pid) && procStart(p.pid) === p.start;

function spawnDetached(cmd: string, args: string[], o: { env: Record<string, string>; cwd: string; log: string }): Proc {
  const fd = openSync(o.log, "a");
  const child = spawn(cmd, args, { env: o.env, cwd: o.cwd, detached: true, stdio: ["ignore", fd, fd] });
  closeSync(fd);
  if (child.pid === undefined) throw new CliError(`could not start ${cmd}`);
  child.unref();
  const start = procStart(child.pid);
  if (!start) throw new CliError(`${cmd} exited at once; see ${o.log}`);
  return { pid: child.pid, start };
}

/** Stops a process group `up` started; leaves alone a pid that is gone or now belongs to someone else. */
async function stopOwned(p: Proc | undefined, label: string): Promise<string> {
  if (!p) return `${label}: not started`;
  if (!alive(p.pid)) return `${label} ${p.pid}: already gone`;
  if (procStart(p.pid) !== p.start) return `${label} ${p.pid}: pid now belongs to another process, left alone`;
  const signal = (sig: NodeJS.Signals) => {
    try {
      process.kill(-p.pid, sig); // the group: detached children lead their own
    } catch {
      try {
        process.kill(p.pid, sig);
      } catch {
        /* gone */
      }
    }
  };
  signal("SIGTERM");
  for (let i = 0; i < 100 && alive(p.pid); i++) await Bun.sleep(100);
  if (!alive(p.pid)) return `${label} ${p.pid}: stopped`;
  signal("SIGKILL");
  for (let i = 0; i < 30 && alive(p.pid); i++) await Bun.sleep(100);
  return alive(p.pid) ? `${label} ${p.pid}: STILL RUNNING after SIGKILL` : `${label} ${p.pid}: killed`;
}

function freePort(): number {
  const s = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const port = s.port;
  s.stop(true);
  return port;
}

const tail = (file: string, n = 25) => (existsSync(file) ? readFileSync(file, "utf8").split("\n").slice(-n).join("\n") : "(no log)");

async function waitFor<T>(what: string, ms: number, probe: () => Promise<T | undefined | null | false> | T | undefined | null | false, every = 150): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = await probe();
    if (v) return v;
    if (Date.now() > deadline) throw new CliError(`timed out after ${ms} ms waiting for ${what}`);
    await Bun.sleep(every);
  }
}

// ---------------------------------------------------------------------------------------------
// The page

const pageWs = (s: State) => `ws://127.0.0.1:${s.cdpPort}/devtools/page/${s.targetId}`;

async function attach(s: State): Promise<Cdp> {
  if (!s.cdpPort || !s.targetId) throw new CliError("the instance has no browser page recorded", `${CLI} doctor${sess(s)}`);
  try {
    return await Cdp.connect(pageWs(s));
  } catch (e) {
    throw new CliError(`cannot attach to Chrome's page: ${(e as Error).message}`, `${CLI} doctor${sess(s)}`);
  }
}

async function evaluate<T = unknown>(cdp: Cdp, expression: string): Promise<T> {
  const r = await cdp.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true, userGesture: true });
  if (r.exceptionDetails) throw new CliError(`in the page: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`);
  return r.result?.value as T;
}

const USABLE = `(() => { const r = document.querySelector('#root'); return document.readyState === 'complete' && !!r && r.childElementCount > 0; })()`;

async function waitUsable(cdp: Cdp, ms = 30_000) {
  await waitFor("the panel to render into #root", ms, async () => {
    try {
      return await evaluate<boolean>(cdp, USABLE);
    } catch {
      return false; // mid-navigation: no context yet
    }
  });
}

type NetEvent = { e: "req" | "res" | "end" | "fail" | "nav"; id: string; t?: number; method?: string; url?: string; type?: string; status?: number; mime?: string; error?: string; canceled?: boolean };
export type NetEntry = { id: string; method: string; url: string; type: string; status?: number; mime?: string; state: "pending" | "done" | "failed" | "abandoned"; error?: string; start: number; end?: number; flagged: boolean };

const readLines = <T>(file: string, from = 0): { items: T[]; size: number } => {
  if (!existsSync(file)) return { items: [], size: 0 };
  const buf = readFileSync(file);
  const text = buf.subarray(Math.min(from, buf.length)).toString("utf8");
  return { items: text.split("\n").filter(Boolean).map((l) => JSON.parse(l) as T), size: buf.length };
};

/**
 * Requests in the order they started, each with its outcome; `flagged` for a failure or a status of
 * 400 and up. A request still pending when the page loaded another document is `abandoned`: Chrome
 * does not always report the end of a request the old document had in flight, and one left pending
 * would hold every later settle back.
 */
export function summarizeNetwork(events: NetEvent[]): NetEntry[] {
  const byId = new Map<string, NetEntry>();
  const order: NetEntry[] = [];
  for (const ev of events) {
    if (ev.e === "nav") {
      for (const n of order) if (n.state === "pending" && n.type !== "Document") Object.assign(n, { state: "abandoned", end: ev.t });
      continue;
    }
    if (ev.e === "req") {
      const entry: NetEntry = { id: ev.id, method: ev.method ?? "GET", url: ev.url ?? "", type: ev.type ?? "", state: "pending", start: ev.t ?? 0, flagged: false };
      byId.set(ev.id, entry);
      order.push(entry);
      continue;
    }
    const n = byId.get(ev.id);
    if (!n) continue;
    if (ev.e === "res") Object.assign(n, { status: ev.status, mime: ev.mime });
    else if (ev.e === "end") Object.assign(n, { state: "done", end: ev.t });
    else if (ev.e === "fail") Object.assign(n, { state: "failed", end: ev.t, error: ev.canceled ? "canceled" : (ev.error ?? "failed") });
    n.flagged = (n.state === "failed" && n.error !== "canceled") || (n.status ?? 0) >= 400;
  }
  return order;
}

/** Streams never finish; they do not hold a settle back. */
const streaming = (n: NetEntry) => n.type === "EventSource" || n.type === "WebSocket" || (n.mime ?? "").includes("event-stream");

const FINGERPRINT = `(() => { const b = document.body; const d = document.documentElement; return b ? [document.getElementsByTagName('*').length, b.innerText.length, d.scrollHeight, d.scrollWidth].join(':') : ''; })()`;

/** No request in flight (streams aside) and the DOM's size and text unchanged for `quiet` ms. */
async function settle(cdp: Cdp, s: State, timeout: number, quiet: number): Promise<{ settled: boolean; ms: number; pending: string[] }> {
  const started = Date.now();
  let last = "", since = 0, pending: string[] = [];
  while (Date.now() - started < timeout) {
    let fp = "";
    try {
      fp = await evaluate<string>(cdp, FINGERPRINT);
    } catch {
      fp = `nav-${Date.now()}`;
    }
    const now = Date.now();
    pending = summarizeNetwork(readLines<NetEvent>(join(s.evidence, "network.jsonl")).items)
      .filter((n) => n.state === "pending" && !streaming(n))
      .map((n) => `${n.method} ${n.url}`);
    if (fp === last && pending.length === 0) {
      if (!since) since = now;
      if (now - since >= quiet) return { settled: true, ms: now - started, pending };
    } else since = 0;
    last = fp;
    await Bun.sleep(100);
  }
  return { settled: false, ms: Date.now() - started, pending };
}

async function reloadAndWait(cdp: Cdp, s: State) {
  await cdp.send("Page.enable");
  const loaded = cdp.once("Page.loadEventFired", 30_000);
  await cdp.send("Page.reload", { ignoreCache: false });
  await loaded;
  await waitUsable(cdp);
  return settle(cdp, s, 10_000, 400);
}

// Targets ---------------------------------------------------------------------------------------

type Found = { backendNodeId: number; objectId: string };
type Described = Found & { desc: string; visible: boolean; inView: boolean };

const DESCRIBE = `function () {
  const e = this;
  const r = e.getBoundingClientRect();
  const visible = r.width > 0 && r.height > 0 && (typeof e.checkVisibility !== 'function' || e.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }));
  const inView = visible && r.right > 0 && r.bottom > 0 && r.left < innerWidth && r.top < innerHeight;
  const text = String(e.innerText ?? e.value ?? e.textContent ?? '').trim().replace(/\\s+/g, ' ').slice(0, 50);
  const label = e.getAttribute && e.getAttribute('aria-label');
  const cls = e.classList && e.classList.length ? '.' + [...e.classList].slice(0, 3).join('.') : '';
  const desc = (e.tagName || '#node').toLowerCase() + (e.id ? '#' + e.id : '') + cls + (label ? ' [aria-label="' + label + '"]' : '') + (text ? ' "' + text + '"' : '');
  return { desc, visible, inView };
}`;

const TEXT_FIND = (text: string, exact: boolean) => `(() => {
  const want = ${JSON.stringify(text)}, exact = ${exact};
  const norm = (s) => String(s ?? '').replace(/\\s+/g, ' ').trim();
  const hit = (e) => { const t = norm(e instanceof HTMLInputElement && /^(button|submit|reset)$/.test(e.type) ? e.value : e.innerText); return exact ? t === want : t.toLowerCase().includes(want.toLowerCase()); };
  const all = [...document.body.querySelectorAll('*')].filter((e) => !/^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE)$/.test(e.tagName) && hit(e));
  return all.filter((e) => !all.some((o) => o !== e && e.contains(o)));
})()`;

async function elementsOf(cdp: Cdp, expression: string): Promise<Found[]> {
  const r = await cdp.send("Runtime.evaluate", { expression, returnByValue: false });
  if (r.exceptionDetails) throw new CliError(`target lookup failed: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`, `${CLI} snapshot`, 2);
  if (!r.result?.objectId) return [];
  const props = await cdp.send("Runtime.getProperties", { objectId: r.result.objectId, ownProperties: true });
  const out: Found[] = [];
  for (const p of props.result as { name: string; value?: { objectId?: string } }[]) {
    if (!/^\d+$/.test(p.name) || !p.value?.objectId) continue;
    const d = await cdp.send("DOM.describeNode", { objectId: p.value.objectId });
    out.push({ backendNodeId: d.node.backendNodeId, objectId: p.value.objectId });
  }
  return out;
}

type AxNode = { nodeId: string; ignored?: boolean; role?: { value?: string }; name?: { value?: string }; value?: { value?: unknown }; properties?: { name: string; value: { value?: unknown } }[]; parentId?: string; childIds?: string[]; backendDOMNodeId?: number };

async function axTree(cdp: Cdp): Promise<AxNode[]> {
  await cdp.send("DOM.getDocument", { depth: 0 });
  return (await cdp.send("Accessibility.getFullAXTree", {})).nodes as AxNode[];
}

/** Whether an accessibility node's name satisfies a role target: exact, or its start for `name^=`. */
export function roleNameMatches(t: { name?: string; prefix?: true }, name: string): boolean {
  if (t.name === undefined) return true;
  return t.prefix ? name.startsWith(t.name) : name === t.name;
}

async function findTarget(cdp: Cdp, raw: string): Promise<{ matches: Described[]; all: Described[] }> {
  const t = parseTarget(raw);
  await cdp.send("DOM.getDocument", { depth: 0 });
  let found: Found[];
  if (t.kind === "css") found = await elementsOf(cdp, `[...document.querySelectorAll(${JSON.stringify(t.selector)})]`);
  else if (t.kind === "text") found = await elementsOf(cdp, TEXT_FIND(t.text, t.exact));
  else {
    const nodes = (await axTree(cdp)).filter((n) => !n.ignored && n.role?.value === t.role && roleNameMatches(t, String(n.name?.value ?? "")) && n.backendDOMNodeId);
    found = [];
    for (const n of nodes) {
      const r = await cdp.send("DOM.resolveNode", { backendNodeId: n.backendDOMNodeId });
      if (r.object?.objectId) found.push({ backendNodeId: n.backendDOMNodeId!, objectId: r.object.objectId });
    }
  }
  const all: Described[] = [];
  for (const f of found) {
    const r = await cdp.send("Runtime.callFunctionOn", { objectId: f.objectId, functionDeclaration: DESCRIBE, returnByValue: true });
    all.push({ ...f, ...(r.result.value as { desc: string; visible: boolean; inView: boolean }) });
  }
  const visible = all.filter((d) => d.visible);
  const inView = visible.filter((d) => d.inView);
  return { matches: visible.length > 1 && inView.length === 1 ? inView : visible, all };
}

async function resolveOne(cdp: Cdp, raw: string): Promise<Described> {
  const { matches, all } = await findTarget(cdp, raw);
  if (matches.length === 1) return matches[0]!;
  const list = (ds: Described[]) => ds.slice(0, 15).map((d, i) => `  ${i + 1}. ${d.desc}${d.visible ? (d.inView ? "" : " (off screen)") : " (hidden)"}`).join("\n");
  if (matches.length === 0) {
    const hidden = all.length ? `\n${all.length} match(es), none visible:\n${list(all)}` : "";
    const t = parseTarget(raw);
    if (!all.length && t.kind === "role" && t.name !== undefined) {
      const near = [...new Set((await axTree(cdp)).filter((n) => !n.ignored && n.role?.value === t.role && String(n.name?.value ?? "").toLowerCase().includes(t.name!.toLowerCase())).map((n) => String(n.name?.value)))].slice(0, 5);
      const starts = near.every((n) => n.startsWith(t.name!));
      if (near.length) throw new CliError(`no visible element matches ${raw}; ${t.role}s whose name contains it: ${near.map((n) => JSON.stringify(n)).join(", ")}`, `${CLI} snapshot   (or ${starts ? `match the start of the name: role=${t.role}[name^=${JSON.stringify(t.name)}]` : `use the whole name: role=${t.role}[name=${JSON.stringify(near[0])}]`})`);
    }
    throw new CliError(`no visible element matches ${raw}${hidden}`, `${CLI} snapshot   (find the role and name, then use role=<role>[name="..."])`);
  }
  throw new CliError(`${matches.length} visible elements match ${raw}; exactly one is needed:\n${list(matches)}`, `${CLI} snapshot   (narrow it: a CSS selector with an aria-label, or role=<role>[name="..."])`);
}

/** The element's centre after scrolling it into view; refuses when something else covers that point. */
async function pointAt(cdp: Cdp, d: Described, force: boolean, at: [number, number] = [0.5, 0.5]): Promise<{ x: number; y: number }> {
  await cdp.send("DOM.scrollIntoViewIfNeeded", { backendNodeId: d.backendNodeId }).catch(() => {});
  const r = await cdp.send("Runtime.callFunctionOn", {
    objectId: d.objectId,
    returnByValue: true,
    arguments: [{ value: at[0] }, { value: at[1] }],
    functionDeclaration: `function (fx, fy) { const r = this.getBoundingClientRect(); const x = r.left + r.width * fx, y = r.top + r.height * fy; const h = document.elementFromPoint(x, y); const ok = !!h && (h === this || this.contains(h) || (h.getRootNode && h.getRootNode().host === this)); return { x, y, ok, hit: h ? (h.tagName.toLowerCase() + (h.className && typeof h.className === 'string' ? '.' + h.className.split(' ').join('.') : '')) : 'nothing' }; }`,
  });
  const { x, y, ok, hit } = r.result.value as { x: number; y: number; ok: boolean; hit: string };
  if (!ok && !force) throw new CliError(`${d.desc} is covered at (${Math.round(x)}, ${Math.round(y)}) by ${hit}; a user's click would land there`, `close what covers it (press Escape), or add --force to press the point anyway`);
  return { x, y };
}

/**
 * A real press: the mouse moves there, goes down, stays down `holdMs` (0 for a click), comes up. On a
 * touch viewport it is a finger instead: a mouse event there never answers (the keeper's session turns
 * mouse into touch, this one waits on it), and a phone has no mouse anyway.
 */
async function pressAt(cdp: Cdp, d: Described, force: boolean, holdMs = 0, touch = false): Promise<{ x: number; y: number }> {
  const { x, y } = await pointAt(cdp, d, force);
  if (touch) {
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
    if (holdMs > 0) await Bun.sleep(holdMs);
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    return { x, y };
  }
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
  await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1 });
  if (holdMs > 0) await Bun.sleep(holdMs);
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", buttons: 0, clickCount: 1 });
  return { x, y };
}

const clickAt = (cdp: Cdp, d: Described, force: boolean, touch = false) => pressAt(cdp, d, force, 0, touch);

/** `--at 0.25,0.8`: a point inside the element as fractions of its box, from its top left. */
export function parseAt(v: Flags[string] | undefined, flag = "at"): [number, number] {
  if (v === undefined) return [0.5, 0.5];
  const m = typeof v === "string" ? /^\s*([0-9.]+)\s*,\s*([0-9.]+)\s*$/.exec(v) : null;
  const xy = m ? [Number(m[1]), Number(m[2])] : [];
  if (xy.length !== 2 || xy.some((n) => !Number.isFinite(n) || n < 0 || n > 1)) throw new CliError(`--${flag} takes two fractions of the element's box from 0 to 1, as 0.25,0.8`, `${CLI} mouse --help`, 2);
  return xy as [number, number];
}

export const MOUSE_ACTIONS = ["move", "click", "dblclick", "right", "wheel", "drag"] as const;

/** `hold --ms`: how long the button stays down, default 700 (the panel's long press is 550 ms). */
export function parseHoldMs(v: Flags[string] | undefined): number {
  if (v === undefined) return 700;
  const n = Number(v);
  if (typeof v !== "string" || !Number.isInteger(n) || n < 50 || n > 10_000) throw new CliError(`--ms takes whole milliseconds from 50 to 10000, not ${v === true ? "nothing" : v}`, `${CLI} hold --help`, 2);
  return n;
}

// Accessibility snapshot ----------------------------------------------------------------------------

export type AxLine = { depth: number; role: string; name: string; props: string[]; backendNodeId?: number };
const FLATTEN = new Set(["generic", "none", "presentation", "LineBreak", "InlineTextBox", "strong", "emphasis", "paragraph", "LabelText", "Section"]);
const PROPS = ["focused", "disabled", "checked", "pressed", "expanded", "selected", "required", "invalid", "modal"];

/** The tree as indented lines: ignored and unnamed generic nodes flattened, text that repeats its parent's name dropped. */
export function formatAx(nodes: AxNode[], rootBackendId?: number): AxLine[] {
  const byId = new Map(nodes.map((n) => [n.nodeId, n]));
  const root = rootBackendId !== undefined ? nodes.find((n) => n.backendDOMNodeId === rootBackendId) : nodes.find((n) => !n.parentId);
  const out: AxLine[] = [];
  const walk = (n: AxNode, depth: number, parentName: string) => {
    const role = n.role?.value ?? "";
    const name = String(n.name?.value ?? "").trim();
    const kids = (n.childIds ?? []).map((id) => byId.get(id)).filter((k): k is AxNode => !!k);
    const skip = n.ignored || (FLATTEN.has(role) && !name) || role === "InlineTextBox" || (role === "StaticText" && (!name || parentName.includes(name)));
    if (skip) {
      for (const k of kids) walk(k, depth, parentName);
      return;
    }
    const props: string[] = [];
    for (const p of n.properties ?? []) {
      if (!PROPS.includes(p.name)) continue;
      const v = p.value?.value;
      if (v === true || v === "true") props.push(p.name);
      else if (p.name === "checked" && v === "mixed") props.push("checked=mixed");
      else if (p.name === "expanded" && (v === false || v === "false")) props.push("collapsed");
    }
    const value = n.value?.value;
    if (value !== undefined && value !== "" && role !== "StaticText") props.push(`value=${JSON.stringify(String(value).slice(0, 80))}`);
    out.push({ depth, role: role === "StaticText" ? "text" : role, name, props, ...(n.backendDOMNodeId !== undefined ? { backendNodeId: n.backendDOMNodeId } : {}) });
    for (const k of kids) walk(k, depth + 1, name || parentName);
  };
  if (root) walk(root, 0, "");
  return out;
}

export const axText = (lines: AxLine[]) => lines.map((l) => `${"  ".repeat(l.depth)}${l.role}${l.name ? ` "${l.name.replace(/\s+/g, " ").slice(0, 120)}"` : ""}${l.props.length ? ` [${l.props.join(", ")}]` : ""}`).join("\n");

// Native dialogs ------------------------------------------------------------------------------------

/** A JS alert/confirm/prompt (or beforeunload) the page shows: until it is answered, nothing else reaches the page. */
export type PendingDialog = { type: string; message: string; defaultPrompt?: string; url?: string; t: number };

const dialogFile = (runDir: string) => join(runDir, "dialog.json");
// Only the session that saw a dialog open can answer it (a new one is told "No dialog is showing",
// and its Page.enable waits on the blocked page), so `dialog` asks the keeper through these files.
const answerFile = (runDir: string) => join(runDir, "dialog-answer.json");
const answeredFile = (runDir: string) => join(runDir, "dialog-answered.json");
type DialogAnswer = { accept: boolean; text?: string; stamp: number };

export function readDialog(runDir: string): PendingDialog | null {
  try {
    return JSON.parse(readFileSync(dialogFile(runDir), "utf8")) as PendingDialog;
  } catch {
    return null;
  }
}

export const dialogNote = (d: PendingDialog) => `the page shows a native ${d.type}(${JSON.stringify(d.message.length > 200 ? `${d.message.slice(0, 200)}…` : d.message)}) and waits for an answer`;

export const dialogNext = (d: PendingDialog, session = "") =>
  d.type === "prompt" ? `${CLI} dialog accept --text '<answer>'${session}   (or dialog dismiss)` : d.type === "alert" ? `${CLI} dialog accept${session}` : `${CLI} dialog accept${session}   (or dialog dismiss)`;

// ---------------------------------------------------------------------------------------------
// The keeper: stays attached to the page for the life of the instance

async function keeper(wsUrl: string, runDir: string, evidence: string) {
  const cdp = await Cdp.connect(wsUrl);
  const con = join(evidence, "console.jsonl");
  const net = join(evidence, "network.jsonl");
  const put = (file: string, o: unknown) => appendFileSync(file, JSON.stringify(o) + "\n");
  const now = () => Date.now();
  const argText = (a: { value?: unknown; description?: string; type?: string; unserializableValue?: string }) => (a.value !== undefined ? (typeof a.value === "string" ? a.value : JSON.stringify(a.value)) : (a.unserializableValue ?? a.description ?? a.type ?? ""));
  cdp.on("Runtime.consoleAPICalled", (p) => {
    const top = p.stackTrace?.callFrames?.[0];
    put(con, { k: "console", t: now(), level: p.type, text: (p.args ?? []).map(argText).join(" ").slice(0, 2000), at: top ? `${top.url}:${top.lineNumber + 1}` : undefined });
  });
  cdp.on("Runtime.exceptionThrown", (p) => {
    const d = p.exceptionDetails ?? {};
    put(con, { k: "exception", t: now(), level: "error", text: String(d.exception?.description ?? d.text ?? "uncaught").slice(0, 4000), at: d.url ? `${d.url}:${(d.lineNumber ?? 0) + 1}` : undefined });
  });
  cdp.on("Log.entryAdded", (p) => put(con, { k: "log", t: now(), level: p.entry.level, text: String(p.entry.text).slice(0, 2000), at: p.entry.url }));
  cdp.on("Page.frameNavigated", (p) => {
    if (p.frame.parentId) return;
    put(con, { k: "nav", t: now(), level: "info", text: `navigated to ${p.frame.url}` });
    put(net, { e: "nav", id: "", t: now() });
  });
  cdp.on("Network.requestWillBeSent", (p) => {
    if (String(p.request.url).startsWith("data:")) return;
    if (p.redirectResponse) put(net, { e: "res", id: p.requestId, status: p.redirectResponse.status, mime: p.redirectResponse.mimeType });
    put(net, { e: "req", id: p.requestId, t: now(), method: p.request.method, url: String(p.request.url).slice(0, 400), type: p.type });
  });
  cdp.on("Network.responseReceived", (p) => put(net, { e: "res", id: p.requestId, status: p.response.status, mime: p.response.mimeType }));
  cdp.on("Network.loadingFinished", (p) => put(net, { e: "end", id: p.requestId, t: now() }));
  cdp.on("Network.loadingFailed", (p) => put(net, { e: "fail", id: p.requestId, t: now(), error: p.errorText, canceled: !!p.canceled }));
  // A native dialog blocks the page: recorded so every command can say so instead of hanging.
  cdp.on("Page.javascriptDialogOpening", (p) => {
    const d: PendingDialog = { type: p.type, message: String(p.message ?? ""), ...(p.defaultPrompt ? { defaultPrompt: p.defaultPrompt } : {}), url: p.url, t: now() };
    writeFileSync(dialogFile(runDir), JSON.stringify(d));
    put(con, { k: "dialog", t: d.t, level: "warning", text: `${d.type}(${JSON.stringify(d.message)}) opened; the page waits for an answer` });
  });
  cdp.on("Page.javascriptDialogClosed", (p) => {
    rmSync(dialogFile(runDir), { force: true });
    put(con, { k: "dialog", t: now(), level: "info", text: `dialog ${p.result ? "accepted" : "dismissed"}${p.userInput ? ` with ${JSON.stringify(p.userInput)}` : ""}` });
  });
  cdp.on("close", () => process.exit(0));
  for (const d of ["Runtime.enable", "Log.enable", "Network.enable", "Page.enable"]) await cdp.send(d);

  // Emulation lives as long as this session: `viewport` writes emulation.json, this applies it.
  const emuFile = join(runDir, "emulation.json");
  let seen = 0;
  const apply = async () => {
    if (!existsSync(emuFile)) return;
    const m = statSync(emuFile).mtimeMs;
    if (m === seen) return;
    seen = m;
    const e = JSON.parse(readFileSync(emuFile, "utf8")) as Viewport & { stamp: number };
    await cdp.send("Emulation.setDeviceMetricsOverride", { width: e.width, height: e.height, deviceScaleFactor: e.scale, mobile: e.mobile });
    await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: e.mobile, ...(e.mobile ? { maxTouchPoints: 5 } : {}) });
    await cdp.send("Emulation.setEmitTouchEventsForMouse", { enabled: e.mobile, configuration: "mobile" }).catch(() => {});
    writeFileSync(join(runDir, "emulation.applied"), String(e.stamp));
  };
  const answer = async () => {
    if (!existsSync(answerFile(runDir))) return;
    const a = JSON.parse(readFileSync(answerFile(runDir), "utf8")) as DialogAnswer;
    rmSync(answerFile(runDir), { force: true });
    const r = await cdp.send("Page.handleJavaScriptDialog", { accept: a.accept, ...(a.text !== undefined ? { promptText: a.text } : {}) }, 5_000).then(() => ({ ok: true }), (e: Error) => ({ ok: false, error: e.message }));
    writeFileSync(answeredFile(runDir), JSON.stringify({ stamp: a.stamp, ...r }));
  };
  await apply();
  setInterval(() => void apply().catch((e) => console.error(`[keeper] emulation: ${(e as Error).message}`)), 150);
  setInterval(() => void answer().catch((e) => console.error(`[keeper] dialog: ${(e as Error).message}`)), 100);
  writeFileSync(join(runDir, "keeper.ready"), String(process.pid));
  process.on("SIGTERM", () => process.exit(0));
}

function writeEmulation(s: State, vp: Viewport): number {
  const stamp = Date.now();
  writeFileSync(join(s.runDir, "emulation.json"), JSON.stringify({ ...vp, stamp }));
  return stamp;
}

// ---------------------------------------------------------------------------------------------
// Commands

async function teardown(s: State): Promise<string[]> {
  const lines = [await stopOwned(s.pids.keeper, "keeper"), await stopOwned(s.pids.chrome, "chrome"), await stopOwned(s.pids.server, "server")];
  if (inside(resolve(s.runDir), resolve(baseDir())) && resolve(s.runDir) !== resolve(baseDir())) rmSync(s.runDir, { recursive: true, force: true });
  else lines.push(`run folder ${s.runDir} is outside ${baseDir()}: left in place`);
  removeState(s.session);
  return lines;
}

/** Starts the Server of `s` on its workspace and port with its recorded `--env`, and waits until it answers. */
async function startServer(s: State, bootMs: number) {
  const env = { ...serverEnv({ path: process.env.PATH ?? "/usr/bin:/bin", home: s.home, spaceHome: s.spaceHome, tmp: join(s.runDir, "tmp"), port: s.port, packagePort: s.packagePort, session: s.session }), ...(s.extraEnv ?? {}) };
  assertIsolated(env, s.runDir);
  const serverLog = join(s.evidence, "server.log");
  const from = existsSync(serverLog) ? readFileSync(serverLog, "utf8").length : 0;
  s.pids.server = spawnDetached(process.execPath, [ENTRY, "start"], { env, cwd: ROOT, log: serverLog });
  writeState(s);
  await waitFor(`the Server to listen (log: ${serverLog})`, bootMs, async () => {
    if (!alive(s.pids.server!.pid)) throw new CliError(`the Server exited during boot:\n${tail(serverLog)}`, `${CLI} down${sess(s)}`);
    if (!readFileSync(serverLog, "utf8").slice(from).includes(`listening on ${s.url}`)) return false;
    return (await fetch(`${s.url}/healthz`).catch(() => null))?.ok;
  }, 250);
}

/** Stops the Server only and starts it again on the same workspace (identity, data, `.env` kept); the page reloads. */
async function cmdRestart(ctx: Ctx) {
  const s = readState(ctx.session);
  if (!s) throw new CliError(`no instance for session "${ctx.session}"`, `${CLI} up${ctx.session === "default" ? "" : ` --session ${ctx.session}`}`);
  s.extraEnv = { ...(s.extraEnv ?? {}), ...extraEnv(ctx.flags.env) };
  const stopped = await stopOwned(s.pids.server, "server");
  await startServer(s, Number(ctx.flags.timeout ?? 120) * 1000);
  const cdp = await attach(s);
  try {
    await cdp.send("Page.enable");
    const loaded = cdp.once("Page.loadEventFired", 60_000);
    await cdp.send("Page.reload", {});
    await loaded;
    await waitUsable(cdp, 60_000);
  } finally {
    cdp.close();
  }
  emit(ctx, `${stopped}\nserver restarted: pid ${s.pids.server!.pid} on ${s.url}; page reloaded`, { stopped, pid: s.pids.server!.pid, url: s.url, env: Object.keys(s.extraEnv) });
}

async function cmdUp(ctx: Ctx) {
  const session = ctx.session;
  const prior = readState(session);
  if (prior) {
    if (owned(prior.pids.server) || owned(prior.pids.chrome) || owned(prior.pids.keeper)) throw new CliError(`session "${session}" is already up at ${prior.url}`, `${CLI} down${sess(prior)}   (or pick another: --session <name>)`);
    await teardown(prior); // stale: nothing of it runs any more
  }
  const extra = extraEnv(ctx.flags.env);
  const chrome = await findChrome();
  if (!chrome) throw new CliError("no Chrome found (looked at $CHROME, /Applications/Google Chrome.app, google-chrome, chromium on PATH)", "CHROME=/path/to/chrome bun run control-space up");
  if (!existsSync(join(ROOT, "node_modules"))) throw new CliError(`${ROOT} has no node_modules`, `cd ${ROOT} && bun install`);

  mkdirSync(baseDir(), { recursive: true });
  const runDir = mkdtempSync(join(baseDir(), `${session}-`));
  const home = join(runDir, "home"), spaceHome = join(runDir, "space"), profile = join(runDir, "chrome"), tmp = join(runDir, "tmp");
  for (const d of [home, spaceHome, profile, tmp]) mkdirSync(d);
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const evidence = resolve(typeof ctx.flags.evidence === "string" ? ctx.flags.evidence : join(tmpdir(), "control-space-evidence", `${session}-${stamp}`));
  if (inside(evidence, runDir)) throw new CliError("--evidence must be outside the run folder, which down removes");
  mkdirSync(evidence, { recursive: true });
  const port = freePort();
  let packagePort = freePort();
  while (packagePort === port) packagePort = freePort();
  const viewport = parseViewport("1440");
  const s: State = { version: 1, session, root: ROOT, runDir, home, spaceHome, profile, evidence, url: `http://127.0.0.1:${port}`, port, packagePort, pids: {}, consoleCursor: 0, networkCursor: 0, shots: 0, viewport, createdAt: new Date().toISOString(), extraEnv: extra };
  writeState(s);
  const bootMs = Number(ctx.flags.timeout ?? 120) * 1000;
  const progress = (l: string) => !ctx.json && console.error(`[up] ${l}`);
  try {
    progress(`server: HOME=${home} SPACE_HOME=${spaceHome} port ${port}`);
    await startServer(s, bootMs);

    progress(`chrome: ${chrome}`);
    const chromeEnv: Record<string, string> = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, TMPDIR: tmp };
    assertIsolated({ ...chromeEnv, SPACE_HOME: spaceHome, SPACE_SUPERVISOR: "operator" }, runDir);
    s.pids.chrome = spawnDetached(chrome, chromeArgs(profile, viewport), { env: chromeEnv, cwd: runDir, log: join(runDir, "chrome.log") });
    writeState(s);
    const portFile = join(profile, "DevToolsActivePort");
    s.cdpPort = await waitFor("Chrome's DevToolsActivePort", 20_000, () => {
      if (!alive(s.pids.chrome!.pid)) throw new CliError(`Chrome exited:\n${tail(join(runDir, "chrome.log"))}`);
      return existsSync(portFile) ? Number(readFileSync(portFile, "utf8").split("\n")[0]) || false : false;
    });
    const page = await waitFor("Chrome's page target", 10_000, async () => {
      const list = (await (await fetch(`http://127.0.0.1:${s.cdpPort}/json/list`)).json()) as { id: string; type: string }[];
      return list.find((t) => t.type === "page");
    });
    s.targetId = page.id;
    writeState(s);

    writeEmulation(s, viewport);
    s.pids.keeper = spawnDetached(process.execPath, [SELF, "__keeper", pageWs(s), runDir, evidence], { env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, TMPDIR: tmp }, cwd: runDir, log: join(runDir, "keeper.log") });
    writeState(s);
    await waitFor("the keeper to attach", 10_000, () => {
      if (!alive(s.pids.keeper!.pid)) throw new CliError(`the keeper exited:\n${tail(join(runDir, "keeper.log"))}`);
      return existsSync(join(runDir, "keeper.ready"));
    });

    const cdp = await attach(s);
    try {
      await cdp.send("Page.enable");
      const loaded = cdp.once("Page.loadEventFired", 60_000);
      await cdp.send("Page.navigate", { url: `${s.url}/` });
      await loaded;
      await waitUsable(cdp, 60_000);
      const st = await settle(cdp, s, 15_000, 500);
      const auth = (await (await fetch(`${s.url}/api/auth/session`)).json()) as { mode?: string };
      const agents = ((await (await fetch(`${s.url}/api/agents`)).json()) as { agents?: { id: string }[] }).agents ?? [];
      const info = { url: s.url, pids: { server: s.pids.server!.pid, chrome: s.pids.chrome!.pid, keeper: s.pids.keeper!.pid }, evidence, cdp: `http://127.0.0.1:${s.cdpPort}`, runDir, auth: auth.mode, agents: agents.map((a) => a.id), settled: st.settled };
      emit(
        ctx,
        [
          `up: ${s.url}  (session ${session}, sign-in ${auth.mode}: this loopback browser is the owner)`,
          `pids: server ${info.pids.server}, chrome ${info.pids.chrome}, keeper ${info.pids.keeper}`,
          `evidence: ${evidence}`,
          `run folder (removed by down): ${runDir}`,
          `agents: ${info.agents.join(", ") || "none"}`,
          st.settled ? `panel rendered and settled in ${st.ms} ms` : `panel rendered; not settled within 15 s (pending: ${st.pending.slice(0, 3).join(", ") || "layout still changing"})`,
          `next: ${CLI} doctor${sess(s)}`,
        ].join("\n"),
        info,
      );
    } finally {
      cdp.close();
    }
  } catch (e) {
    const log = tail(join(evidence, "server.log"), 15);
    const lines = await teardown(s);
    if (e instanceof CliError) throw new CliError(`${e.message}\ncleaned up: ${lines.join("; ")}\nserver log tail:\n${log}`, e.next ?? `${CLI} up${sess(s)}`);
    throw e;
  }
}

async function cmdDoctor(ctx: Ctx) {
  const s = needState(ctx);
  const checks: { name: string; ok: boolean; detail: string; next?: string }[] = [];
  const add = (name: string, ok: boolean, detail: string, next?: string) => checks.push({ name, ok, detail, ...(ok ? {} : next ? { next } : {}) });
  const restart = `${CLI} down${sess(s)} && ${CLI} up${sess(s)}`;

  add("server process", owned(s.pids.server), s.pids.server ? `pid ${s.pids.server.pid}${owned(s.pids.server) ? " (started by up)" : " gone or not ours"}` : "never started", restart);
  const lsof = Bun.which("lsof") ? Bun.spawnSync(["lsof", "-nP", `-iTCP:${s.port}`, "-sTCP:LISTEN", "-t"], { stdout: "pipe", stderr: "ignore" }).stdout.toString().trim().split("\n").filter(Boolean).map(Number) : null;
  if (lsof) add("port owner", !!s.pids.server && lsof.length > 0 && lsof.every((p) => p === s.pids.server!.pid), `:${s.port} listened on by ${lsof.join(", ") || "nobody"}`, restart);
  const ident = (await fetch(`${s.url}/api/space`, { signal: AbortSignal.timeout(3_000) }).then((r) => r.json(), () => null)) as { name?: string; version?: string } | null;
  add("space identity", ident?.name === `verify-${s.session}`, ident ? `name ${ident.name}, version ${ident.version}` : "no answer from /api/space", restart);
  const html = await fetch(`${s.url}/`, { signal: AbortSignal.timeout(5_000) }).then(async (r) => (r.ok ? await r.text() : ""), () => "");
  add("panel answers", html.includes('id="root"'), html ? "GET / serves the page" : "GET / failed", restart);
  add("chrome process", owned(s.pids.chrome), s.pids.chrome ? `pid ${s.pids.chrome.pid}` : "never started", restart);
  add("keeper", owned(s.pids.keeper), s.pids.keeper ? `pid ${s.pids.keeper.pid} records console/network, holds the viewport` : "never started", restart);
  let pageOk = false, detail = "not checked";
  const dialog = readDialog(s.runDir);
  if (dialog) {
    add("dialog", false, dialogNote(dialog), dialogNext(dialog, sess(s)));
    detail = "not read: a native dialog blocks the page";
  } else if (owned(s.pids.chrome)) {
    try {
      const cdp = await attach(s);
      try {
        const r = await evaluate<{ url: string; rendered: boolean; lang: string; theme: string; w: number; vis: string }>(cdp, `({ url: location.href, rendered: ${USABLE}, lang: document.documentElement.lang, theme: document.documentElement.dataset.theme ?? '', w: innerWidth, vis: document.visibilityState })`);
        const tabs = ((await fetch(`http://127.0.0.1:${s.cdpPort}/json/list`).then((x) => x.json(), () => [])) as { id: string; type: string; url: string }[]).filter((t) => t.type === "page" && t.id !== s.targetId);
        const { items } = readLines<{ k: string; text: string }>(join(s.evidence, "console.jsonl"));
        const lastNav = items.map((i) => i.k).lastIndexOf("nav");
        const fatal = items.slice(lastNav + 1).filter((i) => i.k === "exception");
        pageOk = r.url.startsWith(s.url) && r.rendered && fatal.length === 0;
        detail = `${r.url} · rendered ${r.rendered} · lang ${r.lang} · theme ${r.theme} · width ${r.w}${r.vis === "visible" ? "" : ` · ${r.vis} (the next command brings it to the front)`}${tabs.length ? ` · other tabs: ${tabs.map((t) => t.url).join(", ")}` : ""}${fatal.length ? ` · ${fatal.length} uncaught error(s) since load: ${fatal[0]!.text.split("\n")[0]}` : ""}`;
      } finally {
        cdp.close();
      }
    } catch (e) {
      detail = (e as Error).message;
    }
  }
  add("page", pageOk, detail, `${CLI} console${sess(s)}   then ${CLI} goto /${sess(s)}`);
  const ok = checks.every((c) => c.ok);
  const failed = checks.find((c) => !c.ok);
  if (ctx.json) console.log(JSON.stringify({ ok, session: s.session, url: s.url, checks, ...(failed ? { next: failed.next } : {}) }, null, 2));
  else {
    for (const c of checks) console.log(`${c.ok ? "ok  " : "FAIL"} ${c.name.padEnd(15)} ${c.detail}`);
    console.log(ok ? `healthy: ${s.url}` : `next: ${failed!.next}`);
  }
  if (!ok) process.exitCode = 1;
}

async function cmdDown(ctx: Ctx) {
  const s = readState(ctx.session);
  if (!s) {
    emit(ctx, `nothing to stop: no instance for session "${ctx.session}"`, { stopped: [] });
    return;
  }
  const lines = await teardown(s);
  const files = existsSync(s.evidence) ? (Bun.spawnSync(["ls", s.evidence], { stdout: "pipe" }).stdout.toString().trim().split("\n").filter(Boolean)) : [];
  emit(ctx, `${lines.join("\n")}\nremoved ${s.runDir}\nevidence kept: ${s.evidence} (${files.length} files)`, { stopped: lines, removed: s.runDir, evidence: s.evidence, files });
}

/**
 * Runs a command against the page. A native dialog already open refuses it (the page would not
 * answer); one the command opens (a click on Delete that calls confirm()) ends it at once with the
 * dialog and the command that answers it, instead of waiting on a page that waits for a person.
 */
async function withPage(ctx: Ctx, fn: (cdp: Cdp, s: State) => Promise<void>): Promise<void> {
  const s = needState(ctx);
  if (!owned(s.pids.chrome)) throw new CliError(`Chrome of session "${s.session}" is not running`, `${CLI} doctor${sess(s)}`);
  const pending = readDialog(s.runDir);
  if (pending) throw new CliError(`${dialogNote(pending)}; nothing reaches the page until it is answered`, dialogNext(pending, sess(s)));
  const cdp = await attach(s);
  try {
    await cdp.send("Page.enable");
    // Chrome may open a tab of its own (seen once: chrome://settings/help, around its updater's run;
    // --disable-updater-scheduler in chromeArgs is the primary fix, this is the cheap safeguard), and
    // a tile opens one; it hides ours: a hidden page runs no animation frames, so a window stays at opacity 0.
    await cdp.send("Page.bringToFront").catch(() => {});
    let off = () => {};
    const opened = new Promise<PendingDialog>((res) => {
      off = cdp.on("Page.javascriptDialogOpening", (p) => res({ type: p.type, message: String(p.message ?? ""), ...(p.defaultPrompt ? { defaultPrompt: p.defaultPrompt } : {}), url: p.url, t: Date.now() }));
    });
    const r = await Promise.race([fn(cdp, s).then(() => null), opened]);
    off();
    if (r) {
      const next = dialogNext(r, sess(s));
      emit(ctx, `done; then ${dialogNote(r)}\nnext: ${next}`, { dialog: r, next });
    }
  } finally {
    cdp.close();
  }
}

const settleNote = (r: { settled: boolean; ms: number; pending: string[] }) => (r.settled ? `settled in ${r.ms} ms` : `not settled after ${r.ms} ms${r.pending.length ? ` (pending: ${r.pending.slice(0, 3).join(", ")})` : " (layout still changing)"}`);

async function cmdGoto(ctx: Ctx) {
  const dest = ctx.args.join(" ");
  if (!dest) throw new CliError("goto needs a path or #fragment", `${CLI} goto '#inbox'`, 2);
  await withPage(ctx, async (cdp, s) => {
    // A link is opened on the front end the page shows: the panel at /classic, else the shell at /.
    const at = await evaluate<string>(cdp, "location.pathname").catch(() => "/");
    const url = dest.startsWith("#") ? `${s.url}${at === "/classic" ? at : "/"}${dest}` : dest.startsWith("/") || dest.startsWith("?") ? `${s.url}${dest.startsWith("?") ? "/" : ""}${dest}` : /^https?:\/\//.test(dest) ? dest : `${s.url}/${dest}`;
    await cdp.send("Page.enable");
    const before = await evaluate<string>(cdp, "location.href");
    const samePage = before.split("#")[0] === url.split("#")[0] && url.includes("#");
    const loaded = samePage ? null : cdp.once("Page.loadEventFired", 30_000);
    const r = await cdp.send("Page.navigate", { url });
    if (r.errorText) throw new CliError(`navigation to ${url} failed: ${r.errorText}`, `${CLI} doctor${sess(s)}`);
    if (loaded) await loaded;
    if (url.startsWith(s.url)) await waitUsable(cdp);
    const st = await settle(cdp, s, 10_000, 400);
    const now = await evaluate<string>(cdp, "location.href");
    emit(ctx, `at ${now} (${samePage ? "same page, fragment read by the panel" : "loaded"}); ${settleNote(st)}`, { url: now, settle: st });
  });
}

async function cmdSnapshot(ctx: Ctx) {
  await withPage(ctx, async (cdp) => {
    await cdp.send("Accessibility.enable").catch(() => {});
    const within = typeof ctx.flags.within === "string" ? await resolveOne(cdp, ctx.flags.within) : null;
    const lines = formatAx(await axTree(cdp), within?.backendNodeId);
    if (ctx.json) emit(ctx, "", { within: within?.desc, nodes: lines });
    else console.log(axText(lines));
  });
}

async function cmdScreenshot(ctx: Ctx) {
  await withPage(ctx, async (cdp, s) => {
    const meta = await evaluate<{ lang: string; theme: string; w: number; h: number; cw: number; ch: number }>(cdp, `({ lang: document.documentElement.lang || 'xx', theme: document.documentElement.dataset.theme || 'unknown', w: innerWidth, h: innerHeight, cw: document.documentElement.scrollWidth, ch: document.documentElement.scrollHeight })`);
    s.shots += 1;
    const label = typeof ctx.flags.name === "string" ? ctx.flags.name.replace(/[^\w.-]+/g, "-") : `${meta.w}x${meta.h}-${meta.lang.split("-")[0]}-${meta.theme}`;
    const file = ctx.args[0] ? resolve(ctx.args[0]) : join(s.evidence, `${String(s.shots).padStart(3, "0")}-${label}.png`);
    const full = ctx.flags.full === true;
    const r = await cdp.send("Page.captureScreenshot", { format: "png", ...(full ? { captureBeyondViewport: true, clip: { x: 0, y: 0, width: meta.cw, height: meta.ch, scale: 1 } } : {}) });
    mkdirSync(dirname(file), { recursive: true });
    await Bun.write(file, Buffer.from(r.data, "base64"));
    writeState(s);
    emit(ctx, file, { file, viewport: `${meta.w}x${meta.h}`, lang: meta.lang, theme: meta.theme, full });
  });
}

async function cmdClick(ctx: Ctx) {
  const raw = ctx.args.join(" ");
  if (!raw) throw new CliError("click needs a target", `${CLI} click --help`, 2);
  await withPage(ctx, async (cdp, s) => {
    const d = await resolveOne(cdp, raw);
    const at = await clickAt(cdp, d, ctx.flags.force === true, s.viewport.mobile);
    emit(ctx, `clicked ${d.desc} at (${Math.round(at.x)}, ${Math.round(at.y)})`, { target: d.desc, x: at.x, y: at.y });
  });
}

async function cmdHold(ctx: Ctx) {
  const raw = ctx.args.join(" ");
  if (!raw) throw new CliError("hold needs a target", `${CLI} hold --help`, 2);
  const ms = parseHoldMs(ctx.flags.ms);
  await withPage(ctx, async (cdp, s) => {
    const d = await resolveOne(cdp, raw);
    const at = await pressAt(cdp, d, ctx.flags.force === true, ms, s.viewport.mobile);
    emit(ctx, `held ${d.desc} at (${Math.round(at.x)}, ${Math.round(at.y)}) for ${ms} ms`, { target: d.desc, x: at.x, y: at.y, ms });
  });
}

async function cmdDialog(ctx: Ctx) {
  const answer = ctx.args[0];
  if (answer !== "accept" && answer !== "dismiss") throw new CliError("dialog takes accept or dismiss", `${CLI} dialog dismiss`, 2);
  const text = typeof ctx.flags.text === "string" ? ctx.flags.text : undefined;
  if (text !== undefined && answer !== "accept") throw new CliError("--text goes with accept (a prompt's answer)", `${CLI} dialog accept --text 'yes'`, 2);
  const s = needState(ctx);
  if (!owned(s.pids.keeper)) throw new CliError("the keeper is not running; only it can answer a dialog", `${CLI} doctor${sess(s)}`);
  const d = readDialog(s.runDir);
  if (!d) throw new CliError("no native dialog is open", `${CLI} snapshot${sess(s)}`);
  const stamp = Date.now();
  rmSync(answeredFile(s.runDir), { force: true });
  writeFileSync(answerFile(s.runDir), JSON.stringify({ accept: answer === "accept", ...(text !== undefined ? { text } : {}), stamp } satisfies DialogAnswer));
  const r = await waitFor("the keeper to answer the dialog", 8_000, () => {
    const got = existsSync(answeredFile(s.runDir)) ? (JSON.parse(readFileSync(answeredFile(s.runDir), "utf8")) as { stamp: number; ok: boolean; error?: string }) : null;
    return got?.stamp === stamp ? got : null;
  });
  rmSync(answeredFile(s.runDir), { force: true });
  if (!r.ok) {
    rmSync(dialogFile(s.runDir), { force: true }); // Chrome says none is showing: the record is stale
    throw new CliError(`Chrome refused the answer: ${r.error}`, `${CLI} doctor${sess(s)}`);
  }
  // The keeper removes its record when Chrome reports the dialog closed.
  await waitFor("the keeper to see the dialog close", 3_000, () => !existsSync(dialogFile(s.runDir))).catch(() => rmSync(dialogFile(s.runDir), { force: true }));
  const what = d ? `${d.type}(${JSON.stringify(d.message)})` : "the dialog";
  emit(ctx, `${answer === "accept" ? "accepted" : "dismissed"} ${what}${text !== undefined ? ` with ${JSON.stringify(text)}` : ""}`, { answer, dialog: d, ...(text !== undefined ? { text } : {}) });
}

async function cmdType(ctx: Ctx) {
  const [raw, ...rest] = ctx.args;
  const text = rest.join(" ");
  if (!raw || !rest.length) throw new CliError("type needs a target and text", `${CLI} type 'textarea[aria-label="Message"]' 'hello'`, 2);
  await withPage(ctx, async (cdp, s) => {
    const d = await resolveOne(cdp, raw);
    await clickAt(cdp, d, ctx.flags.force === true, s.viewport.mobile);
    if (ctx.flags.clear === true)
      await cdp.send("Runtime.callFunctionOn", { objectId: d.objectId, functionDeclaration: `function () { if (typeof this.select === 'function') this.select(); else { const r = document.createRange(); r.selectNodeContents(this); const s = getSelection(); s.removeAllRanges(); s.addRange(r); } }` });
    await cdp.send("Input.insertText", { text });
    const r = await cdp.send("Runtime.callFunctionOn", { objectId: d.objectId, returnByValue: true, functionDeclaration: `function () { return { value: 'value' in this ? String(this.value) : String(this.innerText ?? ''), focused: document.activeElement === this || this.contains(document.activeElement) }; }` });
    const v = r.result.value as { value: string; focused: boolean };
    emit(ctx, `typed into ${d.desc}; its value is now ${JSON.stringify(v.value.slice(0, 200))}${v.focused ? "" : " (focus moved elsewhere)"}`, { target: d.desc, value: v.value, focused: v.focused });
  });
}

/**
 * The mouse at a point of an element, for a surface that reads positions (a canvas, a map, a remote
 * screen): move, click, dblclick, right (click), wheel (--dy/--dx pixels; positive scrolls down/right),
 * drag (from --at to --to in ten steps, the left button down).
 */
async function cmdMouse(ctx: Ctx) {
  const [action, ...rest] = ctx.args;
  const raw = rest.join(" ");
  if (!action || !(MOUSE_ACTIONS as readonly string[]).includes(action) || !raw) throw new CliError(`mouse needs one of ${MOUSE_ACTIONS.join(", ")} and a target`, `${CLI} mouse --help`, 2);
  const at = parseAt(ctx.flags.at);
  await withPage(ctx, async (cdp) => {
    const d = await resolveOne(cdp, raw);
    const { x, y } = await pointAt(cdp, d, ctx.flags.force === true, at);
    const mouse = (o: Record<string, unknown>) => cdp.send("Input.dispatchMouseEvent", { x, y, ...o });
    await mouse({ type: "mouseMoved" });
    if (action === "click" || action === "dblclick" || action === "right") {
      const button = action === "right" ? "right" : "left", buttons = action === "right" ? 2 : 1;
      for (const n of action === "dblclick" ? [1, 2] : [1]) {
        await mouse({ type: "mousePressed", button, buttons, clickCount: n });
        await mouse({ type: "mouseReleased", button, buttons: 0, clickCount: n });
      }
    } else if (action === "wheel") {
      const num = (f: string) => (typeof ctx.flags[f] === "string" ? Number(ctx.flags[f]) : 0);
      await mouse({ type: "mouseWheel", deltaX: num("dx"), deltaY: num("dy") });
    } else if (action === "drag") {
      const to = await pointAt(cdp, d, true, parseAt(ctx.flags.to ?? `${at[0]},${at[1]}`, "to"));
      await mouse({ type: "mousePressed", button: "left", buttons: 1, clickCount: 1 });
      for (let i = 1; i <= 10; i++) {
        await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: x + ((to.x - x) * i) / 10, y: y + ((to.y - y) * i) / 10, button: "left", buttons: 1 });
        await Bun.sleep(30);
      }
      await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: to.x, y: to.y, button: "left", buttons: 0, clickCount: 1 });
    }
    emit(ctx, `${action} on ${d.desc} at (${Math.round(x)}, ${Math.round(y)})`, { action, target: d.desc, x, y });
  });
}

/** The modifier keys as their own key events, in the order they go down (DevTools' modifier bits). */
const MODIFIER_KEYS = [
  { bit: 2, key: "Control", code: "ControlLeft", vk: 17 },
  { bit: 4, key: "Meta", code: "MetaLeft", vk: 91 },
  { bit: 1, key: "Alt", code: "AltLeft", vk: 18 },
  { bit: 8, key: "Shift", code: "ShiftLeft", vk: 16 },
];

async function cmdPress(ctx: Ctx) {
  const spec = ctx.args[0];
  if (!spec) throw new CliError("press needs a key", `${CLI} press Escape`, 2);
  const k = parseKey(spec);
  await withPage(ctx, async (cdp) => {
    const base = { key: k.key, code: k.code, windowsVirtualKeyCode: k.windowsVirtualKeyCode, nativeVirtualKeyCode: k.windowsVirtualKeyCode, modifiers: k.modifiers };
    // The modifiers go down first and up last, each its own key event, as a keyboard sends them: a page
    // that follows keys one by one (a remote screen) sees Meta held, not only a flag on the letter.
    const mods = MODIFIER_KEYS.filter((m) => k.modifiers & m.bit);
    let held = 0;
    for (const m of mods) {
      held |= m.bit;
      await cdp.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: m.key, code: m.code, windowsVirtualKeyCode: m.vk, nativeVirtualKeyCode: m.vk, modifiers: held });
    }
    await cdp.send("Input.dispatchKeyEvent", { type: k.text !== undefined ? "keyDown" : "rawKeyDown", ...base, ...(k.text !== undefined ? { text: k.text, unmodifiedText: k.text } : {}) });
    await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", ...base });
    for (const m of [...mods].reverse()) {
      held &= ~m.bit;
      await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: m.key, code: m.code, windowsVirtualKeyCode: m.vk, nativeVirtualKeyCode: m.vk, modifiers: held });
    }
    const focus = await evaluate<string>(cdp, `(() => { const e = document.activeElement; return e ? e.tagName.toLowerCase() + (e.getAttribute('aria-label') ? '[aria-label="' + e.getAttribute('aria-label') + '"]' : '') : 'none'; })()`);
    emit(ctx, `pressed ${spec}; focus on ${focus}`, { key: spec, focus });
  });
}

async function cmdEval(ctx: Ctx) {
  const js = ctx.args.join(" ");
  if (!js) throw new CliError("eval needs JavaScript", `${CLI} eval 'document.title'`, 2);
  await withPage(ctx, async (cdp) => {
    const v = await evaluate(cdp, js);
    if (ctx.json) emit(ctx, "", { value: v ?? null });
    else console.log(typeof v === "string" ? v : JSON.stringify(v, null, 2));
  });
}

async function cmdViewport(ctx: Ctx) {
  const spec = ctx.args[0];
  if (!spec) throw new CliError("viewport needs 375, 1440 or WxH", `${CLI} viewport 375`, 2);
  const vp = parseViewport(spec, ctx.flags.mobile === true);
  await withPage(ctx, async (cdp, s) => {
    if (!owned(s.pids.keeper)) throw new CliError("the keeper is not running; nothing would hold the viewport", `${CLI} doctor${sess(s)}`);
    const stamp = writeEmulation(s, vp);
    await waitFor("the keeper to apply the viewport", 5_000, () => existsSync(join(s.runDir, "emulation.applied")) && readFileSync(join(s.runDir, "emulation.applied"), "utf8") === String(stamp));
    s.viewport = vp;
    writeState(s);
    const st = await settle(cdp, s, 8_000, 400);
    const w = await evaluate<{ w: number; h: number; touch: boolean }>(cdp, `({ w: innerWidth, h: innerHeight, touch: matchMedia('(pointer: coarse)').matches })`);
    emit(ctx, `viewport ${w.w}x${w.h}${w.touch ? " touch" : ""} (scale ${vp.scale}); ${settleNote(st)}`, { width: w.w, height: w.h, touch: w.touch, scale: vp.scale, settle: st });
  });
}

async function cmdLang(ctx: Ctx) {
  const lang = ctx.args[0];
  if (lang !== "zh" && lang !== "en") throw new CliError("lang takes zh or en", `${CLI} lang zh`, 2);
  await withPage(ctx, async (cdp, s) => {
    // What the language menu in Settings does (saveLang in src/web/i18n.ts), then a reload.
    await evaluate(cdp, `localStorage.setItem(${JSON.stringify(LANG_KEY)}, ${JSON.stringify(lang)})`);
    const st = await reloadAndWait(cdp, s);
    const now = await evaluate<string>(cdp, "document.documentElement.lang");
    if (!now.startsWith(lang)) throw new CliError(`saved ${lang} but the page says lang=${now}`, `${CLI} console${sess(s)}`);
    emit(ctx, `language ${now}; ${settleNote(st)}`, { lang: now, settle: st });
  });
}

async function cmdTheme(ctx: Ctx) {
  const mode = ctx.args[0];
  if (mode !== "light" && mode !== "dark" && mode !== "system") throw new CliError("theme takes light, dark or system", `${CLI} theme dark`, 2);
  await withPage(ctx, async (cdp, s) => {
    // What Settings › Appearance saves (saveAppearance in src/web/theme.ts): the preferences with
    // this mode, keeping the preset and adjustments; the boot record is rewritten from them on load.
    const fallback = JSON.stringify(defaultPreferences(mode));
    await evaluate(
      cdp,
      `(() => { let p = null; try { p = JSON.parse(localStorage.getItem(${JSON.stringify(THEME_KEY)}) || 'null'); } catch {} if (!p || p.version !== 1) p = ${fallback}; p.mode = ${JSON.stringify(mode)}; localStorage.setItem(${JSON.stringify(THEME_KEY)}, JSON.stringify(p)); localStorage.removeItem(${JSON.stringify(BOOT_KEY)}); localStorage.removeItem(${JSON.stringify(LEGACY_KEY)}); })()`,
    );
    const st = await reloadAndWait(cdp, s);
    const scheme = await evaluate<string>(cdp, "document.documentElement.dataset.theme ?? ''");
    if (mode !== "system" && scheme !== mode) throw new CliError(`saved ${mode} but the page shows ${scheme}`, `${CLI} console${sess(s)}`);
    emit(ctx, `theme ${mode} (page shows ${scheme}); ${settleNote(st)}`, { mode, scheme, settle: st });
  });
}

async function cmdWaitSettle(ctx: Ctx) {
  const timeout = Number(ctx.flags.timeout ?? 15) * 1000;
  const quiet = Number(ctx.flags.quiet ?? 500);
  await withPage(ctx, async (cdp, s) => {
    const r = await settle(cdp, s, timeout, quiet);
    if (!r.settled) throw new CliError(settleNote(r), `${CLI} network-log${sess(s)}   (see what is still loading)`);
    emit(ctx, settleNote(r), r);
  });
}

type ConsoleItem = { k: string; t: number; level: string; text: string; at?: string };
export const consoleLine = (c: ConsoleItem) => `${new Date(c.t).toISOString().slice(11, 23)} ${c.k === "exception" ? "[uncaught]" : `[${c.level}]`} ${c.text}${c.at ? `  (${c.at})` : ""}`;

async function cmdConsole(ctx: Ctx) {
  const s = needState(ctx);
  const all = ctx.flags.all === true;
  const { items, size } = readLines<ConsoleItem>(join(s.evidence, "console.jsonl"), all ? 0 : s.consoleCursor);
  const errors = items.filter((i) => i.k === "exception" || i.level === "error");
  s.consoleCursor = size;
  writeState(s);
  if (ctx.json) emit(ctx, "", { entries: items, errors: errors.length });
  else console.log(items.length ? `${items.map(consoleLine).join("\n")}\n(${items.length} entries, ${errors.length} error(s))` : `no console entries ${all ? "since up" : "since the last call (--all for everything)"}`);
  if (ctx.flags["fail-on-error"] === true && errors.length) process.exitCode = 1;
  pendingDialogLine(ctx, s);
}

/** For the commands that do not touch the page: say so when a native dialog waits. */
function pendingDialogLine(ctx: Ctx, s: State) {
  const d = readDialog(s.runDir);
  if (d && !ctx.json) console.log(`note: ${dialogNote(d)}\nnext: ${dialogNext(d, sess(s))}`);
}

async function cmdNetworkLog(ctx: Ctx) {
  const s = needState(ctx);
  const entries = summarizeNetwork(readLines<NetEvent>(join(s.evidence, "network.jsonl")).items);
  let shown = ctx.flags.all === true ? entries : entries.slice(s.networkCursor);
  s.networkCursor = entries.length;
  writeState(s);
  if (ctx.flags.failed === true) shown = shown.filter((e) => e.flagged);
  const line = (e: NetEntry) => `${e.flagged ? "FAIL " : "     "}${String(e.status ?? (e.state === "pending" ? "..." : "---")).padEnd(4)}${e.method.padEnd(7)}${e.url.replace(s.url, "")}${e.type ? `  ${e.type}` : ""}${e.error ? `  ${e.error}` : ""}${e.state === "abandoned" ? "  (abandoned: the page left)" : e.end ? `  ${e.end - e.start} ms` : e.state === "pending" ? (streaming(e) ? "  (stream)" : "  (pending)") : ""}`;
  if (ctx.json) emit(ctx, "", { requests: shown, failed: shown.filter((e) => e.flagged).length });
  else console.log(shown.length ? `${shown.map(line).join("\n")}\n(${shown.length} requests, ${shown.filter((e) => e.flagged).length} failed)` : `no ${ctx.flags.failed === true ? "failed " : ""}requests ${ctx.flags.all === true ? "since up" : "since the last call (--all for everything)"}`);
  if (ctx.flags["fail-on-error"] === true && shown.some((e) => e.flagged)) process.exitCode = 1;
  pendingDialogLine(ctx, s);
}

// ---------------------------------------------------------------------------------------------
// The command table and help

type Command = { usage: string; summary: string; flags?: Record<string, string>; examples?: string[]; run: (ctx: Ctx) => Promise<void> };

export const COMMANDS: Record<string, Command> = {
  up: {
    usage: "up [--evidence <dir>] [--timeout <s>] [--env KEY=VALUE]...",
    summary: "start an isolated Server (temp HOME and SPACE_HOME, free port, SPACE_SUPERVISOR=operator) and headless Chrome on its panel ($CHROME or the installed one; temporary profile, no updater); waits until the panel renders",
    flags: { evidence: "where screenshots and logs go (kept by down); default <tmp>/control-space-evidence/<session>-<time>", timeout: "seconds to wait for the Server's boot (default 120)", env: "an extra variable for the Server, repeatable; not the isolation's own (HOME, SPACE_HOME, SPACE_PORT, SPACE_SUPERVISOR, ...)" },
    examples: ["up", "up --session b", "up --env SPACE_DESKTOP_ENABLED=1 --env SPACE_NAME=desk"],
    run: cmdUp,
  },
  doctor: { usage: "doctor", summary: "read-only health: our Server and port, the panel, Chrome, the keeper, the page has no uncaught error since load", run: cmdDoctor },
  mouse: { usage: "mouse <move|click|dblclick|right|wheel|drag> <target> [--at fx,fy] [--to fx,fy] [--dx n] [--dy n] [--force]", summary: "the mouse at a point of one element, as fractions of its box (default its centre): for a canvas or remote screen that reads where the pointer is. wheel scrolls --dy/--dx pixels (positive: down/right); drag holds the left button from --at to --to", flags: { at: "the point, x,y fractions of the element's box (default 0.5,0.5)", to: "drag's end point, as --at", dx: "wheel: horizontal pixels", dy: "wheel: vertical pixels (positive scrolls down)", force: "act even when another element covers the point" }, examples: ["mouse move canvas --at 0.9,0.5", "mouse wheel canvas --dy 300", "mouse drag canvas --at 0.3,0.1 --to 0.5,0.3"], run: cmdMouse },
  restart: { usage: "restart [--env KEY=VALUE]... [--timeout <s>]", summary: "stop the Server only and start it again on the same workspace (Space ID, data and its .env kept), with up's --env plus these; the page reloads. For a variable a running Server reads only at boot", flags: { env: "another variable for the Server, repeatable, added to up's", timeout: "seconds to wait for the boot (default 120)" }, examples: ["restart --env HUB_TOKEN=..."], run: cmdRestart },
  down: { usage: "down", summary: "stop what up started (by pid and start time), remove the run folder, keep the evidence folder", run: cmdDown },
  goto: { usage: "goto <path|#fragment|url>", summary: "navigate: '/' is the shell and '/classic' the old panel; a link such as '#inbox', '#chat=space/assistant&text=hi' or '#settings=models' opens in the one that is shown", examples: ["goto '/#/all'", "goto '#chat=space/assistant'", "goto '/classic?page=inbox'"], run: cmdGoto },
  snapshot: { usage: "snapshot [--within <target>]", summary: "the accessibility tree as indented `role \"name\" [state]` lines", flags: { within: "only the subtree of this target" }, examples: ["snapshot", 'snapshot --within \'role=dialog[name="Space Assistant"]\''], run: cmdSnapshot },
  screenshot: { usage: "screenshot [file] [--name <label>] [--full]", summary: "PNG of the viewport, by default <evidence>/<nnn>-<WxH>-<lang>-<theme>.png", flags: { name: "label in the default file name", full: "the whole page, not only the viewport" }, run: cmdScreenshot },
  click: { usage: "click <target> [--force]", summary: "real mouse click at the centre of exactly one visible element (a tap on a touch viewport)", flags: { force: "click even when another element covers the point" }, examples: ['click \'role=button[name="Send"]\'', "click 'text=Inbox'", "click '.chat-send'"], run: cmdClick },
  hold: { usage: "hold <target> [--ms <ms>] [--force]", summary: "press and hold: the mouse (a finger on a touch viewport) goes down at the element's centre, stays --ms (default 700), comes up; the classic panel's long press (edit mode) is 550 ms", flags: { ms: "how long the button stays down, 50..10000 (default 700)", force: "press even when another element covers the point" }, examples: ["hold '.launcher' --ms 700"], run: cmdHold },
  dialog: { usage: "dialog <accept|dismiss> [--text <answer>]", summary: "answer the native alert/confirm/prompt the page shows; while one is open every other page command refuses and says so", flags: { text: "a prompt()'s answer (with accept)" }, examples: ["dialog accept", "dialog dismiss", "dialog accept --text 'new name'"], run: cmdDialog },
  type: { usage: "type <target> <text> [--clear]", summary: "click the element, then insert text as typing does (IME-safe; never presses Enter)", flags: { clear: "select the existing text first so it is replaced" }, examples: ["type 'role=textbox[name=\"Message\"]' 'hello'"], run: cmdType },
  press: { usage: "press <key>", summary: "one key with modifiers: Enter, Escape, Tab, Meta+KeyK, Shift+Tab, Control+KeyA, ArrowDown, a", examples: ["press Escape", "press Meta+KeyK"], run: cmdPress },
  eval: { usage: "eval <js>", summary: "evaluate an expression in the page (awaits promises) and print its value; for reading state, not for driving", examples: ["eval 'document.title'", "eval \"localStorage.getItem('panel-lang')\""], run: cmdEval },
  viewport: { usage: "viewport <375|1440|WxH> [--mobile]", summary: "375 = phone (touch, 2x), 1440 = desktop 1440x900; WxH is a desktop unless --mobile", flags: { mobile: "touch emulation and 2x for a WxH size" }, run: cmdViewport },
  lang: { usage: "lang <zh|en>", summary: "save the panel language as the Settings menu does (localStorage panel-lang), reload", run: cmdLang },
  theme: { usage: "theme <light|dark|system>", summary: "save the appearance mode as Settings › Appearance does (localStorage panel-appearance), reload", run: cmdTheme },
  "wait-settle": { usage: "wait-settle [--timeout <s>] [--quiet <ms>]", summary: "wait until no request is in flight (streams aside) and the DOM is unchanged for --quiet ms (default 500); exit 1 on timeout (default 15 s)", flags: { timeout: "seconds (default 15)", quiet: "ms of no change (default 500)" }, run: cmdWaitSettle },
  console: { usage: "console [--all] [--fail-on-error]", summary: "console messages, logs and uncaught errors since the last call", flags: { all: "everything since up", "fail-on-error": "exit 1 when an error or uncaught exception is listed" }, run: cmdConsole },
  "network-log": { usage: "network-log [--all] [--failed] [--fail-on-error]", summary: "requests started since the last call with status and time; failures and 4xx/5xx marked FAIL", flags: { all: "everything since up", failed: "only the failed ones", "fail-on-error": "exit 1 when a listed request failed" }, run: cmdNetworkLog },
};

const GLOBAL = { session: "instance name (default `default`); two sessions run side by side", json: "machine-readable output", help: "this help" };

function help(name?: string): string {
  if (name && COMMANDS[name]) {
    const c = COMMANDS[name];
    const flags = { ...(c.flags ?? {}), ...GLOBAL };
    return [`${CLI} ${c.usage}`, "", c.summary, "", "Options:", ...Object.entries(flags).map(([f, d]) => `  --${f.padEnd(14)} ${d}`), ...(c.examples ? ["", "Examples:", ...c.examples.map((e) => `  ${CLI} ${e}`)] : []), ...(["click", "hold", "type", "snapshot"].includes(name) ? ["", TARGET_HELP] : [])].join("\n");
  }
  return [
    `${CLI} <command> [args] [--session <name>] [--json]`,
    "",
    "Drive an isolated ai-space Server's web panel in headless Chrome (.claude/skills/verify-space/SKILL.md).",
    "",
    "Commands:",
    ...Object.entries(COMMANDS).map(([n, c]) => `  ${n.padEnd(12)} ${c.summary}`),
    "",
    TARGET_HELP,
    "",
    `Typical run: up → doctor → goto/click/type/press → wait-settle → snapshot/screenshot → console → down`,
    `${CLI} <command> --help for a command's options.`,
  ].join("\n");
}

const TARGET_HELP = `Targets: a CSS selector ('textarea[aria-label="Message"]'), text=Inbox (contains, any case), text="Inbox" (exact),
role=button[name="Send"] (the accessibility tree's exact name; see snapshot), or role=button[name^="Updates"]
(the name starts with it, for a name a count joins: "Updates 2"). Exactly one visible match is needed;
when several are visible and only one is on screen, that one is taken.

A native alert/confirm/prompt blocks the page: the command that opened it ends at once and prints it,
every later page command refuses until \`dialog accept\` or \`dialog dismiss\` answers it.`;

export async function main(argv: string[]): Promise<number> {
  let json = argv.includes("--json");
  try {
    if (argv[0] === "__keeper") {
      const [, ws, runDir, evidence] = argv;
      await keeper(ws!, runDir!, evidence!);
      return -1; // keep running
    }
    const { command, args, flags } = parseArgs(argv);
    json = flags.json === true;
    if (!command || command === "help") {
      console.log(help(args[0]));
      return command || flags.help ? 0 : 2;
    }
    const c = COMMANDS[command];
    if (!c) throw new CliError(`unknown command "${command}"`, `${CLI} --help`, 2);
    if (flags.help) {
      console.log(help(command));
      return 0;
    }
    const known = new Set([...Object.keys(c.flags ?? {}), ...Object.keys(GLOBAL)]);
    for (const f of Object.keys(flags)) if (!known.has(f)) throw new CliError(`${command} has no --${f}`, `${CLI} ${command} --help`, 2);
    const session = validSession(typeof flags.session === "string" ? flags.session : "default");
    await c.run({ session, json, flags, args });
    return typeof process.exitCode === "number" ? process.exitCode : 0;
  } catch (e) {
    const err = e instanceof CliError ? e : new CliError((e as Error).message ?? String(e));
    if (json) console.log(JSON.stringify({ ok: false, error: err.message, ...(err.next ? { next: err.next } : {}) }, null, 2));
    else console.error(`error: ${err.message}${err.next ? `\nnext: ${err.next}` : ""}`);
    return err.code;
  }
}

if (import.meta.main) {
  const code = await main(process.argv.slice(2));
  if (code >= 0) process.exit(code);
}

