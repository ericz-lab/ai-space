#!/usr/bin/env bun
/**
 * `bun run e2e`: the panel's regression suite. Starts one throwaway Server (temporary HOME and
 * workspace, free ports, the stand-in Claude runtime so a chat answers without a model or a cost)
 * and one headless Chrome, then runs every case of `cases.yaml` over the DevTools protocol, several
 * at once, each in a browser context of its own (fresh storage: language, theme and drafts never
 * leak from one case into the next). Writes `report.json`, `report.md`, the Server's log and a
 * screenshot of each failed case to the output folder and exits 1 on any failure.
 *
 *   bun run e2e                          every case, jobs = min(cases, 8)
 *   bun run e2e --only chat,settings     cases with that tag or id (or a part of an id)
 *   bun run e2e --jobs 4 --out /tmp/e2e  how many at once; where the report goes
 *   bun run e2e --electron               the old panel's cases in the Electron client's window (desktop/electron,
 *                                        after `bun run electron:install`), one at a time
 *   bun run e2e --keep                   leave the Server and Chrome up at the end and print their addresses
 *   bun run e2e --list                   print the cases and exit
 *
 * docs/testing.md#panel-regression-suite says how to add a case.
 */
import { closeSync, cpSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Cdp, findChrome } from "../../../../skills/app-fix/cdp.ts";
import { isFields, string } from "../../../../src/space/decode.ts";
import { packApplication, readPackageFile } from "../../../../src/space/packages/pack.ts";
import { assertIsolated, chromeArgs, parseKey, parseTarget, parseViewport, serverEnv, type Target } from "../control-space.ts";
import { DEVICES, OLD_VIEW, type Case, describeStep, parseSuite, selectCases, type Step } from "./cases.ts";
import { SPEECH_TOKEN, startSpeech } from "./speech.ts";

const ROOT = resolve(import.meta.dir, "../../../..");
const ENTRY = join(ROOT, "src", "index.ts");
/** The stand-in for the Claude CLI's live chat protocol (src/space/runtimes/testing-live.ts): answers `echo: <text>`. */
const FAKE_LIVE = join(ROOT, "src", "space", "runtimes", "testing-live.ts");
/** Where the old panel is in a browser (src/web/front.ts). */
const CLASSIC = "/classic";
const STEP_TIMEOUT = 10_000;

// ---------------------------------------------------------------------------------------------
// Arguments

type Opts = { only: string[]; jobs?: number; out?: string; electron: boolean; keep: boolean; list: boolean; file: string };

function parseOpts(argv: string[]): Opts {
  const o: Opts = { only: [], electron: false, keep: false, list: false, file: join(import.meta.dir, "cases.yaml") };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    const [flag, inline] = a.includes("=") ? [a.slice(0, a.indexOf("=")), a.slice(a.indexOf("=") + 1)] : [a, undefined];
    const value = () => inline ?? argv[++i] ?? "";
    if (flag === "--only") o.only.push(...value().split(",").map((s) => s.trim()).filter(Boolean));
    else if (flag === "--jobs") o.jobs = Math.max(1, Number(value()) || 1);
    else if (flag === "--out") o.out = resolve(value());
    else if (flag === "--cases") o.file = resolve(value());
    else if (flag === "--electron") o.electron = true;
    else if (flag === "--keep") o.keep = true;
    else if (flag === "--list") o.list = true;
    else if (flag === "--help" || flag === "-h") {
      console.log(readFileSync(import.meta.path, "utf8").split("\n").slice(2, 18).map((l) => l.replace(/^ \* ?/, "")).join("\n"));
      process.exit(0);
    } else throw new Error(`unknown argument ${a} (--help)`);
  }
  return o;
}

// ---------------------------------------------------------------------------------------------
// The instance: Server and browser

const freePort = (): number => {
  const s = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const port = s.port;
  s.stop(true);
  return port;
};

async function waitFor<T>(what: string, ms: number, probe: () => Promise<T | undefined | null | false> | T | undefined | null | false, every = 100): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = await probe();
    if (v) return v;
    if (Date.now() > deadline) throw new Error(`timed out after ${ms} ms waiting for ${what}`);
    await Bun.sleep(every);
  }
}

type Instance = { url: string; runDir: string; serverLog: string; stop(): Promise<void> };

/** A Server on a fresh workspace whose only runtime is the stand-in Claude (runtimes.yaml); `speech`: the address of its speech server; `extra`: more of its environment. */
async function startServer(runDir: string, speech?: string, extra: Record<string, string> = {}): Promise<Instance> {
  const home = join(runDir, "home"), spaceHome = join(runDir, "space"), tmp = join(runDir, "tmp");
  for (const d of [home, spaceHome, tmp]) mkdirSync(d, { recursive: true });
  // The stand-in is a Bun script; the runtime's `bin` is its whole command line.
  writeFileSync(join(spaceHome, "runtimes.yaml"), `default: claude\nruntimes:\n  claude:\n    kind: claude-code\n    bin: [${JSON.stringify(process.execPath)}, ${JSON.stringify(FAKE_LIVE)}, claude]\n`);
  if (speech) writeFileSync(join(spaceHome, "providers.yaml"), `speech:\n  default: { asr: e2e, tts: e2e }\n  providers:\n    e2e: { kind: speech-server, url: ${JSON.stringify(speech)}, apiKeyEnv: E2E_SPEECH_TOKEN }\n`);
  const port = freePort();
  let packagePort = freePort();
  while (packagePort === port) packagePort = freePort();
  const env = { ...serverEnv({ path: process.env.PATH ?? "/usr/bin:/bin", home, spaceHome, tmp, port, packagePort, session: "e2e" }), FAKE_LIVE_SESSION: "unique", FAKE_LIVE_RECORD: "1", ...(speech ? { E2E_SPEECH_TOKEN: SPEECH_TOKEN } : {}), ...extra };
  assertIsolated(env, runDir);
  const serverLog = join(runDir, "server.log");
  const fd = openSync(serverLog, "a");
  const proc = Bun.spawn([process.execPath, ENTRY, "start"], { env, cwd: ROOT, stdout: fd, stderr: fd, detached: true });
  closeSync(fd);
  const url = `http://127.0.0.1:${port}`;
  const stop = async () => {
    if (proc.exitCode !== null) return;
    try {
      process.kill(-proc.pid, "SIGTERM");
    } catch {
      proc.kill();
    }
    if (!(await Promise.race([proc.exited.then(() => true), Bun.sleep(5000).then(() => false)]))) {
      try {
        process.kill(-proc.pid, "SIGKILL");
      } catch {
        proc.kill(9);
      }
    }
  };
  try {
    await waitFor(`the Server on ${url} (log: ${serverLog})`, 60_000, async () => {
      if (proc.exitCode !== null) throw new Error(`the Server exited during boot (${proc.exitCode}):\n${readFileSync(serverLog, "utf8").split("\n").slice(-20).join("\n")}`);
      return (await fetch(`${url}/healthz`).catch(() => null))?.ok;
    });
  } catch (e) {
    await stop();
    throw e;
  }
  return { url, runDir, serverLog, stop };
}

/** Two Servers, the second one (`mac`) a peer of the first: the first's page shows both. */
async function startPair(runDir: string): Promise<{ hub: Instance; mac: Instance }> {
  const token = crypto.randomUUID();
  const mac = await startServer(join(runDir, "mac"), undefined, { SPACE_NAME: "mac", SPACE_HUB_TOKEN: token });
  try {
    return { mac, hub: await startServer(join(runDir, "hub"), undefined, { SPACE_NAME: "phone", SPACE_PEER_MAC: mac.url, SPACE_PEER_MAC_TOKEN: token }) };
  } catch (e) {
    await mac.stop();
    throw e;
  }
}

/** Installs a package of that name whose page is `listener/`, as `space app install` does. */
async function installListener(server: Instance, name: string): Promise<void> {
  const dir = join(server.runDir, "packages", name), output = join(server.runDir, `${name}.spaceapp`);
  cpSync(join(import.meta.dir, "listener"), dir, { recursive: true });
  const title = name[0]!.toUpperCase() + name.slice(1);
  writeFileSync(join(dir, "space.yaml"), `spec: 2\nname: ${name}\nversion: 1.0.0\ntitle: ${title}\nrequires: { spaceApi: 1 }\noffline: { features: [Record], online: [] }\nlaunch: { kind: static, root: web }\nwidgets:\n  - { name: notes, title: ${title} notes, source: /notes.json, link: /, size: 2x1 }\n`);
  await packApplication({ dir, include: ["web"], output, target: { os: "any", arch: "any" }, sourceIncluded: false });
  const r = await fetch(`${server.url}/api/packages`, { method: "POST", headers: { "content-type": "application/octet-stream", "x-space-allow-unsigned": "true" }, body: new Uint8Array(await readPackageFile(output)).buffer });
  if (!r.ok) throw new Error(`${name} was not installed: ${r.status} ${await r.text()}`);
}

type Browser = { cdp: Cdp; endpoint: string; isolated: boolean; stop(): Promise<void>; panelTarget?: string; hostTarget?: string; base?: string };

async function connectEndpoint(port: number): Promise<{ cdp: Cdp; endpoint: string }> {
  const v: unknown = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
  return { cdp: await Cdp.connect(string(isFields(v) ? v.webSocketDebuggerUrl : undefined, "webSocketDebuggerUrl")), endpoint: `http://127.0.0.1:${port}` };
}

type TargetInfo = { id: string; type: string; url: string };

/** The browser's targets (`/json/list`), decoded. */
async function targetsOf(endpoint: string): Promise<TargetInfo[]> {
  const list: unknown = await (await fetch(`${endpoint}/json/list`)).json();
  if (!Array.isArray(list)) throw new Error(`${endpoint}/json/list is not a list`);
  return list.filter(isFields).map((t, i) => ({ id: string(t.id, `targets[${i}].id`), type: string(t.type, `targets[${i}].type`), url: string(t.url, `targets[${i}].url`) }));
}

async function startChrome(runDir: string): Promise<Browser> {
  const chrome = await findChrome();
  if (!chrome) throw new Error("no Chrome found ($CHROME, google-chrome or chromium on PATH, or the macOS app)");
  const profile = join(runDir, "chrome"), home = join(runDir, "home"), tmp = join(runDir, "tmp");
  mkdirSync(profile, { recursive: true });
  const args = chromeArgs(profile, parseViewport("1440"));
  if (process.platform === "linux") args.splice(args.length - 1, 0, "--disable-dev-shm-usage", ...(process.getuid?.() === 0 ? ["--no-sandbox"] : []));
  const proc = Bun.spawn([chrome, ...args], { env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, TMPDIR: tmp }, stdout: "ignore", stderr: Bun.file(join(runDir, "chrome.log")) });
  const portFile = join(profile, "DevToolsActivePort");
  const port = await waitFor("Chrome's DevToolsActivePort", 20_000, () => {
    if (proc.exitCode !== null) throw new Error(`Chrome exited (${proc.exitCode}); see ${join(runDir, "chrome.log")}`);
    return existsSync(portFile) ? Number(readFileSync(portFile, "utf8").split("\n")[0]) || false : false;
  }, 50);
  const { cdp, endpoint } = await connectEndpoint(port);
  return {
    cdp,
    endpoint,
    isolated: true,
    stop: async () => {
      cdp.close();
      proc.kill();
      if (!(await Promise.race([proc.exited.then(() => true), Bun.sleep(3000).then(() => false)]))) proc.kill(9);
    },
  };
}

/**
 * The Electron client (desktop/electron), built and started on a throwaway `--user-data` folder,
 * pointed at the Server through `--local-ports`, with its DevTools port open. Cases run in its panel
 * view, one at a time (the client's window has one panel).
 */
async function startElectron(runDir: string, server: Instance): Promise<Browser> {
  const dir = join(ROOT, "desktop", "electron");
  const pkg = join(dir, "node_modules", "electron", "index.js");
  if (!existsSync(pkg)) throw new Error("the Electron client is not installed: run `bun run electron:install` first");
  const { buildElectron } = (await import(join(dir, "build.ts"))) as { buildElectron: (o: { minify: boolean }) => Promise<unknown> };
  await buildElectron({ minify: false });
  const electron = String(require(pkg));
  const userData = join(runDir, "electron"), home = join(runDir, "home");
  mkdirSync(join(userData, "config"), { recursive: true });
  // The Server saved as the client's one Space (as dev/screenshots.ts saves its fake one), so it opens on its panel.
  writeFileSync(join(userData, "config", "connections.json"), JSON.stringify([{ id: "E2E00000-0000-4000-8000-000000000001", name: "e2e", url: server.url, isDefault: true }], null, 2));
  const port = freePort();
  const proc = Bun.spawn(
    [electron, dir, `--user-data=${userData}`, `--downloads=${join(userData, "Downloads")}`, `--local-ports=${new URL(server.url).port}`, "--size=1440x900", "--lang=en", "--theme=light", `--remote-debugging-port=${port}`],
    { env: { ...process.env, HOME: home, AI_SPACE_LOGIN_DRY: "1" }, stdout: Bun.file(join(runDir, "electron.log")), stderr: Bun.file(join(runDir, "electron.err.log")) },
  );
  const stop = async () => {
    proc.kill();
    if (!(await Promise.race([proc.exited.then(() => true), Bun.sleep(3000).then(() => false)]))) proc.kill(9);
  };
  try {
    const { cdp, endpoint } = await waitFor("Electron's DevTools port", 30_000, async () => {
      if (proc.exitCode !== null) throw new Error(`Electron exited (${proc.exitCode}); see ${join(runDir, "electron.err.log")}`);
      return await connectEndpoint(port).catch(() => null);
    }, 200);
    // The client shows the saved Space's panel in a view of its own, under its `aispace-ui://space-<id>/`
    // scheme (which forwards to the Server); the cases' paths are taken on that origin.
    let seen = "";
    let shell: string | undefined;
    const panel = await waitFor("the client's panel view", 30_000, async () => {
      const list = await targetsOf(endpoint);
      seen = list.map((t) => `${t.type} ${t.url}`).join("; ");
      shell = list.find((t) => t.type === "page" && t.url.startsWith("aispace-ui://shell/"))?.id;
      return list.find((t) => /^aispace-ui:\/\/space-/.test(t.url) || t.url.startsWith(server.url));
    }, 250).catch((e: Error) => {
      cdp.close();
      throw new Error(`${e.message}; targets: ${seen || "none"}; log: ${join(runDir, "electron.err.log")}`);
    });
    const base = new URL(panel.url).origin !== "null" ? new URL(panel.url).origin : panel.url.replace(/^(aispace-ui:\/\/[^/]+).*$/, "$1");
    // The panel is an <iframe> of the shell page (renderer/shell/Panels.tsx): input goes through the shell.
    const hostTarget = panel.type === "iframe" ? shell : undefined;
    return { cdp, endpoint, isolated: false, panelTarget: panel.id, ...(hostTarget ? { hostTarget } : {}), base, stop: async () => (cdp.close(), await stop()) };
  } catch (e) {
    await stop();
    throw e;
  }
}

// ---------------------------------------------------------------------------------------------
// One page: a flat DevTools session on a target

type Problem = { kind: "console" | "exception" | "network"; text: string };

class Page {
  problems: Problem[] = [];
  private off: () => void;
  private loads = 0;
  constructor(
    readonly cdp: Cdp,
    readonly session: string,
    readonly base: string,
    /**
     * The Electron client's shell page, when the panel is a frame inside it: input goes to the
     * page that holds the frame (at the frame's offset), and a `viewport` step is skipped (the
     * size is the window's; a frame cannot be emulated).
     */
    readonly host?: string,
  ) {
    const failedIds = new Map<string, string>();
    this.off = cdp.on((e) => {
      if (e.sessionId !== session) return;
      const p = e.params as any;
      if (e.method === "Runtime.exceptionThrown") this.problems.push({ kind: "exception", text: p.exceptionDetails?.exception?.description ?? p.exceptionDetails?.text ?? "uncaught exception" });
      else if (e.method === "Runtime.consoleAPICalled" && p.type === "error") this.problems.push({ kind: "console", text: (p.args ?? []).map((a: any) => a.value ?? a.description ?? "").join(" ") });
      else if (e.method === "Log.entryAdded" && p.entry?.level === "error" && p.entry.source !== "network") this.problems.push({ kind: "console", text: p.entry.text });
      else if (e.method === "Network.requestWillBeSent") failedIds.set(p.requestId, `${p.request.method} ${p.request.url}`);
      else if (e.method === "Network.responseReceived" && p.response.status >= 400) this.problems.push({ kind: "network", text: `${failedIds.get(p.requestId) ?? p.response.url} ${p.response.status}` });
      else if (e.method === "Network.loadingFailed" && !p.canceled && p.errorText !== "net::ERR_ABORTED") this.problems.push({ kind: "network", text: `${failedIds.get(p.requestId) ?? p.requestId} ${p.errorText}` });
    });
  }

  send<T = any>(method: string, params: Record<string, unknown> = {}, timeoutMs?: number): Promise<T> {
    return this.cdp.send<T>(method, params, this.session, timeoutMs);
  }

  /** Input events: to the page itself, or to the shell page that holds it as a frame. */
  input<T = any>(method: string, params: Record<string, unknown>): Promise<T> {
    return this.cdp.send<T>(method, params, this.host ?? this.session);
  }

  /** Where the page's (0, 0) is in the coordinates input events take. */
  async offset(): Promise<{ x: number; y: number }> {
    if (!this.host) return { x: 0, y: 0 };
    const r = await this.cdp.send<any>(
      "Runtime.evaluate",
      { expression: `(() => { const f = [...document.querySelectorAll('iframe')].find((f) => f.src.startsWith(${JSON.stringify(this.base)}) && f.checkVisibility()); if (!f) return null; const r = f.getBoundingClientRect(); return { x: r.x + f.clientLeft, y: r.y + f.clientTop }; })()`, returnByValue: true },
      this.host,
    );
    const o = r.result?.value as { x: number; y: number } | null;
    if (!o) throw new Error("the client's shell shows no frame of this Space");
    return o;
  }

  async init() {
    await Promise.all([this.send("Page.enable"), this.send("Runtime.enable"), this.send("Log.enable"), this.send("Network.enable"), this.send("DOM.enable")]);
    // Windows of cases that run side by side cover each other: without this all but one are hidden pages that draw nothing.
    if (!this.host) await this.send("Emulation.setFocusEmulationEnabled", { enabled: true });
    await this.viewport("1440");
  }

  /** The device of the `device` step: a `viewport` after it is that device's view, its screen stays. */
  private phone: (typeof DEVICES)[keyof typeof DEVICES] | undefined;

  /**
   * Chrome's touch emulation makes the finger the main pointer, so where it is not (`finger`) it stays off and the page is told the touch points
   * by a script. It goes before the first `goto`: a page reads the user agent as it loads.
   */
  async device(name: keyof typeof DEVICES) {
    if (this.host) return;
    this.phone = DEVICES[name];
    const { width, height, touchPoints, agent } = this.phone;
    if ("old" in this.phone) await this.send("Page.addScriptToEvaluateOnNewDocument", { source: OLD_VIEW });
    if ("finger" in this.phone) await this.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: touchPoints });
    else await this.send("Page.addScriptToEvaluateOnNewDocument", { source: `Object.defineProperty(Navigator.prototype, "maxTouchPoints", { configurable: true, get: () => ${touchPoints} });` });
    await this.send("Emulation.setUserAgentOverride", { userAgent: `${await this.eval<string>("navigator.userAgent")} ${agent}` });
    await this.viewport(`${width}x${height}`);
  }

  async viewport(spec: string) {
    if (this.host) return;
    if (this.phone) {
      const { width, height } = parseViewport(spec);
      await this.send("Emulation.setDeviceMetricsOverride", { width, height, screenWidth: this.phone.width, screenHeight: this.phone.height, deviceScaleFactor: this.phone.scale, mobile: "finger" in this.phone });
      return;
    }
    // 375 or 419 wide is a phone at any height: `375x463` is one whose view gave way to its keyboard.
    const vp = parseViewport(spec, /^(375|419)(x|$)/.test(spec));
    await this.send("Emulation.setDeviceMetricsOverride", { width: vp.width, height: vp.height, deviceScaleFactor: vp.scale, mobile: vp.mobile });
    await this.send("Emulation.setTouchEmulationEnabled", { enabled: vp.mobile, ...(vp.mobile ? { maxTouchPoints: 5 } : {}) });
  }

  /** The insets a phone's status bar and home indicator give a page: what env(safe-area-inset-*) reads. */
  async safeArea({ top = 0, bottom = 0 }: { top?: number; bottom?: number }) {
    if (this.host) return;
    await this.send("Emulation.setSafeAreaInsetsOverride", { insets: { top, topMax: top, bottom, bottomMax: bottom, left: 0, leftMax: 0, right: 0, rightMax: 0 } });
  }

  async eval<T = unknown>(expression: string): Promise<T> {
    const r = await this.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true, userGesture: true });
    if (r.exceptionDetails) throw new Error(`in the page: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`);
    return r.result?.value as T;
  }

  /**
   * Loads a path, or a link (`#settings`) on the front end the page shows (`/classic`, else `/`), and
   * waits until it drew into #root. The Electron client's page is the old panel at `/`.
   */
  async goto(where: string) {
    const noHash = (u: string) => u.replace(/#.*$/, "");
    const here = await this.eval<string>("location.href").catch(() => "");
    const path = where.startsWith("#") ? `${here.startsWith(`${this.base}${CLASSIC}`) ? CLASSIC : "/"}${where}` : where;
    let url = `${this.base}${this.host && path.startsWith(CLASSIC) ? `/${path.slice(CLASSIC.length)}` : path}`;
    // A change of the fragment alone loads nothing, and the panel reads a link when it loads: make
    // the address differ (a frame sent to about:blank would leave its process and its target).
    if (noHash(here) === noHash(url)) {
      const u = new URL(url.replace(/^aispace-ui:/, "http:"));
      u.searchParams.set("e2e-load", String(++this.loads));
      url = url.replace(/^([^?#]*)(\?[^#]*)?/, `$1${u.search}`);
    }
    const r = await this.send("Page.navigate", { url });
    if (r.errorText) throw new Error(`navigate ${url}: ${r.errorText}`);
    await this.usable();
  }

  async reload() {
    // A frame has no Page.reload of its own: load its address again.
    if (this.host) await this.send("Page.navigate", { url: await this.eval<string>("location.href") });
    else await this.send("Page.reload", {});
    await this.usable();
  }

  async usable() {
    await Bun.sleep(50);
    await waitFor("the panel to render into #root", 20_000, () => this.eval<boolean>(`(() => { const r = document.querySelector('#root'); return document.readyState === 'complete' && !!r && r.childElementCount > 0; })()`).catch(() => false));
  }

  /** The elements a target names, visible ones first, each as a remote object id. */
  async find(raw: string): Promise<{ id: string; visible: boolean; label: string }[]> {
    const t: Target = parseTarget(raw);
    let ids: string[] = [];
    if (t.kind === "role") {
      const { root } = await this.send("DOM.getDocument", { depth: 0 });
      const { nodes } = await this.send("Accessibility.queryAXTree", { backendNodeId: root.backendNodeId, role: t.role, ...(t.name !== undefined && !t.prefix ? { accessibleName: t.name } : {}) }, 3_000);
      const hits = (nodes as any[]).filter((n) => !n.ignored && n.backendDOMNodeId && (!t.prefix || String(n.name?.value ?? "").startsWith(t.name ?? "")));
      for (const n of hits) {
        const r = await this.send("DOM.resolveNode", { backendNodeId: n.backendDOMNodeId }).catch(() => null);
        if (r?.object?.objectId) ids.push(r.object.objectId);
      }
    } else {
      const expr =
        t.kind === "css"
          ? `Array.from(document.querySelectorAll(${JSON.stringify(t.selector)}))`
          : `(() => { const want = ${JSON.stringify(t.text.toLowerCase())}, exact = ${t.exact}; const out = new Set(); const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT); for (let n = w.nextNode(); n; n = w.nextNode()) { const s = (n.nodeValue || '').trim(); if (!s) continue; const ok = exact ? s === ${JSON.stringify(t.text)} : s.toLowerCase().includes(want); if (ok && n.parentElement) out.add(n.parentElement); } return [...out]; })()`;
      const r = await this.send("Runtime.evaluate", { expression: expr });
      if (r.exceptionDetails) throw new Error(`bad target ${raw}: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`);
      const props = await this.send("Runtime.getProperties", { objectId: r.result.objectId, ownProperties: true });
      ids = (props.result as any[]).filter((p) => /^\d+$/.test(p.name) && p.value?.objectId).map((p) => p.value.objectId);
    }
    const out: { id: string; visible: boolean; label: string }[] = [];
    // Visible: a box, drawn (not hidden, not transparent), and inside the window's width: a screen of
    // the launcher's pager to the side is not shown. Below the fold counts (a click scrolls to it).
    for (const id of ids) {
      const r = await this.send("Runtime.callFunctionOn", {
        objectId: id,
        returnByValue: true,
        functionDeclaration: `function () { const r = this.getBoundingClientRect(); const v = r.width > 0 && r.height > 0 && r.right > 0 && r.left < innerWidth && (this.checkVisibility ? this.checkVisibility({ opacityProperty: true, visibilityProperty: true }) : true); return { visible: v, label: this.tagName.toLowerCase() + (this.className && typeof this.className === 'string' ? '.' + this.className.trim().split(/\\s+/).join('.') : '') + ' "' + (this.getAttribute('aria-label') || this.innerText || '').trim().slice(0, 40) + '"' }; }`,
      });
      out.push({ id, ...(r.result.value as { visible: boolean; label: string }) });
    }
    return out.sort((a, b) => Number(b.visible) - Number(a.visible));
  }

  /** The one visible element a target names, waiting for it; several visible: the one on top at its centre, else an error. */
  async one(raw: string, timeout: number): Promise<string> {
    let last = "";
    return waitFor(`${raw} to be visible`, timeout, async () => {
      // A query that fails while the page changes (a node gone, a call that did not answer) is asked again.
      const found = await this.find(raw).catch((e: Error) => ((last = e.message), null));
      if (!found) return null;
      const vis = found.filter((f) => f.visible);
      if (vis.length === 1) return vis[0]!.id;
      if (vis.length === 0) return null;
      const onTop: string[] = [];
      for (const f of vis) {
        const r = await this.send("Runtime.callFunctionOn", { objectId: f.id, returnByValue: true, functionDeclaration: `function () { const r = this.getBoundingClientRect(); const e = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2); return !!e && (e === this || this.contains(e)); }` });
        if (r.result.value) onTop.push(f.id);
      }
      if (onTop.length === 1) return onTop[0]!;
      if (onTop.length > 1) throw new Error(`${raw} matches ${vis.length} visible elements: ${vis.slice(0, 5).map((v) => v.label).join(", ")}; name one`);
      last = `${vis.length} visible matches, none on top: ${vis.slice(0, 3).map((v) => v.label).join(", ")}`;
      return null;
    }).catch((e: Error) => {
      throw new Error(last && !e.message.includes("; name one") ? `${e.message} (last: ${last})` : e.message);
    });
  }

  /** A real mouse click at the element's centre, once it is enabled and nothing covers it (a window still opening, say). */
  async click(raw: string, timeout: number) {
    const deadline = Date.now() + timeout;
    let point: { x: number; y: number; covered: boolean; disabled: boolean; by: string };
    for (;;) {
      const id = await this.one(raw, Math.max(500, deadline - Date.now()));
      const r = await this.send("Runtime.callFunctionOn", {
        objectId: id,
        returnByValue: true,
        functionDeclaration: `function () { this.scrollIntoView({ block: 'center', inline: 'center' }); const r = this.getBoundingClientRect(); const x = r.x + r.width / 2, y = r.y + r.height / 2; const e = document.elementFromPoint(x, y); return { x, y, covered: !(e && (e === this || this.contains(e) || e.contains(this))), disabled: !!(this.disabled || this.getAttribute('aria-disabled') === 'true'), by: e ? e.tagName.toLowerCase() + (typeof e.className === 'string' && e.className ? '.' + e.className.trim().split(/\\s+/).join('.') : '') : 'nothing' }; }`,
      });
      point = r.result.value;
      if (!point.covered && !point.disabled) break;
      if (Date.now() > deadline) throw new Error(point.disabled ? `${raw} stays disabled` : `${raw} is covered by ${point.by}`);
      await Bun.sleep(100);
    }
    const { x, y } = point;
    const o = await this.offset();
    await this.input("Input.dispatchMouseEvent", { type: "mouseMoved", x: x + o.x, y: y + o.y });
    await this.input("Input.dispatchMouseEvent", { type: "mousePressed", x: x + o.x, y: y + o.y, button: "left", buttons: 1, clickCount: 1 });
    await this.input("Input.dispatchMouseEvent", { type: "mouseReleased", x: x + o.x, y: y + o.y, button: "left", buttons: 0, clickCount: 1 });
  }

  async type(raw: string, text: string, timeout: number) {
    const id = await this.one(raw, timeout);
    await this.send("Runtime.callFunctionOn", { objectId: id, functionDeclaration: `function () { this.focus(); }` });
    await this.input("Input.insertText", { text });
  }

  /**
   * Picks a `<select>`'s option by its text (exact, else the first that contains it), as the
   * keyboard would: the value changes and `input` and `change` fire. A headless page draws no
   * native popup to click in.
   */
  async select(raw: string, option: string, timeout: number) {
    const id = await this.one(raw, timeout);
    const r = await this.send("Runtime.callFunctionOn", {
      objectId: id,
      returnByValue: true,
      arguments: [{ value: option }],
      functionDeclaration: `function (want) { if (this.tagName !== 'SELECT') return 'not a <select>: ' + this.tagName; const opts = [...this.options]; const o = opts.find((x) => x.text.trim() === want) || opts.find((x) => x.text.includes(want)); if (!o) return 'no option "' + want + '" in ' + opts.map((x) => x.text.trim()).join(' | '); if (o.disabled) return 'option "' + o.text.trim() + '" is disabled'; this.focus(); const set = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set; set.call(this, o.value); this.dispatchEvent(new Event('input', { bubbles: true })); this.dispatchEvent(new Event('change', { bubbles: true })); return ''; }`,
    });
    if (r.result.value) throw new Error(`select ${raw}: ${r.result.value}`);
  }

  async press(spec: string) {
    const k = parseKey(spec);
    const base = { key: k.key, code: k.code, windowsVirtualKeyCode: k.windowsVirtualKeyCode, modifiers: k.modifiers };
    await this.input("Input.dispatchKeyEvent", { type: k.text ? "keyDown" : "rawKeyDown", ...base, ...(k.text ? { text: k.text, unmodifiedText: k.text } : {}) });
    await this.input("Input.dispatchKeyEvent", { type: "keyUp", ...base });
  }

  async screenshot(file: string) {
    // A frame cannot be captured alone: the shell page around it is.
    const r = await this.cdp.send<{ data: string }>("Page.captureScreenshot", { format: "png" }, this.host ?? this.session, 10_000);
    await Bun.write(file, Buffer.from(r.data, "base64"));
  }

  close() {
    this.off();
  }
}

// ---------------------------------------------------------------------------------------------
// Running a case

type Result = { id: string; title: string; ok: boolean; ms: number; steps: number; failedStep?: string; error?: string; problems: Problem[]; screenshot?: string; url?: string };

async function runStep(page: Page, s: Step, timeout: number, out: string, id: string) {
  let lastError = "";
  const poll = (what: string, probe: () => Promise<boolean>) =>
    waitFor(what, timeout, () => probe().catch((e: Error) => ((lastError = e.message), false)), 100).catch((e: Error) => {
      throw new Error(lastError ? `${e.message} (last error: ${lastError})` : e.message);
    });
  if ("goto" in s) return page.goto(s.goto);
  if ("reload" in s) return page.reload();
  if ("click" in s) return page.click(s.click, timeout);
  if ("type" in s) return page.type(s.type.into, s.type.text, timeout);
  if ("press" in s) return page.press(s.press);
  if ("select" in s) return page.select(s.select.in, s.select.option, timeout);
  if ("viewport" in s) return page.viewport(String(s.viewport));
  if ("device" in s) return page.device(s.device);
  if ("safeArea" in s) return page.safeArea(s.safeArea);
  if ("shot" in s) return page.screenshot(join(out, `${id}-${s.shot}.png`));
  if ("see" in s) return void (await page.one(s.see, timeout));
  if ("gone" in s) return void (await poll(`${s.gone} to be hidden or gone`, async () => (await page.find(s.gone)).every((f) => !f.visible)));
  if ("text" in s) return void (await poll(`the text "${s.text}"`, () => page.eval<boolean>(`document.body.innerText.includes(${JSON.stringify(s.text)})`)));
  if ("noText" in s) return void (await poll(`the text "${s.noText}" to be gone`, () => page.eval<boolean>(`!document.body.innerText.includes(${JSON.stringify(s.noText)})`)));
  if ("js" in s) return void (await poll(`${s.js} to be true`, async () => !!(await page.eval(s.js))));
  if ("api" in s) {
    const a = s.api;
    const method = (a.method ?? "GET").toUpperCase();
    let last = "";
    // From the page, so it carries what the panel's own requests carry (its origin, its sign-in).
    const call = `fetch(${JSON.stringify(a.path)}, { method: ${JSON.stringify(method)}, ${a.body !== undefined ? `headers: { 'content-type': 'application/json' }, body: ${JSON.stringify(JSON.stringify(a.body))},` : ""} }).then(async (r) => ({ status: r.status, body: await r.text() }))`;
    const check = async () => {
      if (!(await page.eval<boolean>(`location.href.startsWith(${JSON.stringify(page.base + "/")})`))) throw new Error("api runs from a panel page: put a goto before it");
      const r = await page.eval<{ status: number; body: string }>(call);
      last = `${r.status} ${r.body.slice(0, 200)}`;
      const statusOk = a.status !== undefined ? r.status === a.status : r.status >= 200 && r.status < 300;
      return statusOk && (a.has === undefined || r.body.includes(a.has));
    };
    // A read is asked again until it holds (state the page changes arrives late); a write is sent once.
    const ok = method === "GET" ? await poll(`${method} ${a.path}`, check).then(() => true, (e: Error) => Promise.reject(new Error(`${e.message}; last answer: ${last}`))) : await check();
    if (!ok) throw new Error(`${method} ${a.path} answered ${last}`);
  }
}

async function runCase(browser: Browser, base: string, c: Case, globalAllow: RegExp[], out: string): Promise<Result> {
  const t0 = Date.now();
  const timeout = c.timeout ?? STEP_TIMEOUT;
  const { cdp } = browser;
  let context: string | undefined;
  let targetId: string;
  if (browser.isolated) {
    context = (await cdp.send<{ browserContextId: string }>("Target.createBrowserContext", { disposeOnDetach: true })).browserContextId;
    targetId = (await cdp.send<{ targetId: string }>("Target.createTarget", { url: "about:blank", browserContextId: context, newWindow: true })).targetId;
  } else targetId = browser.panelTarget!;
  const { sessionId } = await cdp.send<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true });
  const host = browser.hostTarget ? (await cdp.send<{ sessionId: string }>("Target.attachToTarget", { targetId: browser.hostTarget, flatten: true })).sessionId : undefined;
  const page = new Page(cdp, sessionId, base, host);
  const result: Result = { id: c.id, title: c.title, ok: false, ms: 0, steps: 0, problems: [] };
  try {
    await page.init();
    // One shared view (Electron): the storage an earlier case left (language, theme, drafts) goes first.
    if (!browser.isolated) {
      // An earlier case may have opened a built-in or a chat as a tab of the client, over the panel:
      // back to the Panel tab (renderer/shell/TopBar.tsx), whose frame is the one the cases drive.
      if (host) {
        await cdp.send("Runtime.evaluate", { expression: "document.querySelector('.dk-tab-main')?.click()" }, host);
        await waitFor("the client's panel frame to show", 5_000, () => page.offset().catch(() => null));
      }
      await page.goto("/");
      await page.eval("localStorage.clear(), sessionStorage.clear(), true");
      page.problems.length = 0;
    }
    for (const s of c.steps) {
      result.failedStep = describeStep(s);
      await runStep(page, s, timeout, out, c.id);
      result.steps++;
    }
    delete result.failedStep;
    // Late errors from the last step's requests.
    await Bun.sleep(150);
    const allow = [...globalAllow, ...(c.allow ?? []).map((a) => new RegExp(a))];
    result.problems = page.problems.filter((p) => !allow.some((r) => r.test(p.text)));
    if (result.problems.length) result.error = `${result.problems.length} unexpected console error(s) or failed request(s)`;
    else result.ok = true;
  } catch (e) {
    result.error = (e as Error).message;
    result.problems = page.problems;
  }
  if (!result.ok) {
    result.url = await page.eval<string>("location.href").catch(() => undefined);
    const file = join(out, `${c.id}-fail.png`);
    if (await page.screenshot(file).then(() => true, () => false)) result.screenshot = file;
  }
  page.close();
  if (context) await cdp.send("Target.disposeBrowserContext", { browserContextId: context }).catch(() => {});
  else for (const s of [sessionId, host]) if (s) await cdp.send("Target.detachFromTarget", { sessionId: s }).catch(() => {});
  result.ms = Date.now() - t0;
  return result;
}

async function pool<T, R>(items: T[], jobs: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(jobs, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        results[i] = await fn(items[i]!);
      }
    }),
  );
  return results;
}

// ---------------------------------------------------------------------------------------------
// Report

function writeReport(out: string, results: Result[], meta: Record<string, unknown>) {
  writeFileSync(join(out, "report.json"), JSON.stringify({ ...meta, results }, null, 2));
  const lines = [`# Panel regression run`, "", ...Object.entries(meta).map(([k, v]) => `- ${k}: ${v}`), "", "| case | result | ms | detail |", "|---|---|---|---|"];
  for (const r of results) lines.push(`| ${r.id} | ${r.ok ? "pass" : "FAIL"} | ${r.ms} | ${r.ok ? "" : `${r.failedStep ? `at \`${r.failedStep.replace(/\|/g, "\\|")}\`: ` : ""}${(r.error ?? "").replace(/\|/g, "\\|").replace(/\n/g, " ")}`} |`);
  for (const r of results.filter((x) => !x.ok)) {
    lines.push("", `## ${r.id}: ${r.title}`, "", `- error: ${r.error}`, ...(r.failedStep ? [`- step: \`${r.failedStep}\``] : []), ...(r.url ? [`- page: ${r.url}`] : []), ...(r.screenshot ? [`- screenshot: ${r.screenshot}`] : []));
    for (const p of r.problems.slice(0, 20)) lines.push(`- ${p.kind}: ${p.text.split("\n")[0]}`);
  }
  writeFileSync(join(out, "report.md"), `${lines.join("\n")}\n`);
}

// ---------------------------------------------------------------------------------------------

async function main(): Promise<number> {
  const opts = parseOpts(process.argv.slice(2));
  const suite = parseSuite(Bun.YAML.parse(await Bun.file(opts.file).text()));
  // The client's page is the old panel, so the shell's cases have nothing to drive there.
  const cases = selectCases(suite.cases, opts.only).filter((c) => !opts.electron || !(c.tags.includes("shell") || c.apps || c.speech || c.peer));
  if (opts.list) {
    for (const c of suite.cases) console.log(`${c.id.padEnd(28)} ${c.tags.join(",").padEnd(22)} ${c.title}`);
    return 0;
  }
  if (!cases.length) throw new Error(`no case matches --only ${opts.only.join(",")} (bun run e2e --list)`);
  if (!existsSync(join(ROOT, "node_modules"))) throw new Error(`${ROOT} has no node_modules: run bun install`);

  const t0 = Date.now();
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const out = opts.out ?? join(tmpdir(), "ai-space-e2e", stamp);
  mkdirSync(out, { recursive: true });
  const runDir = mkdtempSync(join(tmpdir(), "ai-space-e2e-run-"));
  let server: Instance | undefined, browser: Browser | undefined, withApps: Instance | undefined, withSpeech: Instance | undefined, pair: Awaited<ReturnType<typeof startPair>> | undefined, speech: ReturnType<typeof startSpeech> | undefined;
  const cleanup = async () => {
    await browser?.stop().catch(() => {});
    await Promise.all([server?.stop().catch(() => {}), withApps?.stop().catch(() => {}), withSpeech?.stop().catch(() => {}), pair?.hub.stop().catch(() => {}), pair?.mac.stop().catch(() => {})]);
    speech?.stop();
    if (server && existsSync(server.serverLog)) writeFileSync(join(out, "server.log"), readFileSync(server.serverLog));
    if (withApps && existsSync(withApps.serverLog)) writeFileSync(join(out, "server-apps.log"), readFileSync(withApps.serverLog));
    if (withSpeech && existsSync(withSpeech.serverLog)) writeFileSync(join(out, "server-speech.log"), readFileSync(withSpeech.serverLog));
    for (const [name, one] of Object.entries(pair ?? {})) if (existsSync(one.serverLog)) writeFileSync(join(out, `server-${name}.log`), readFileSync(one.serverLog));
    rmSync(runDir, { recursive: true, force: true });
  };
  for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => void cleanup().then(() => process.exit(130)));
  try {
    console.error(`[e2e] ${cases.length} case(s); report in ${out}`);
    if (opts.electron) {
      server = await startServer(runDir);
      browser = await startElectron(runDir, server);
    } else {
      // Both at once; when one fails, the other is still stopped.
      const [s, b] = await Promise.allSettled([startServer(runDir), startChrome(runDir)]);
      if (s.status === "fulfilled") server = s.value;
      if (b.status === "fulfilled") browser = b.value;
      if (s.status === "rejected") throw s.reason;
      if (b.status === "rejected") throw b.reason;
    }
    if (!server || !browser) throw new Error("unreachable: no Server or browser");
    const apps = [...new Set(cases.flatMap((c) => c.apps ?? []))];
    if (apps.length) {
      withApps = await startServer(join(runDir, "apps"));
      for (const name of apps) await installListener(withApps, name);
    }
    if (cases.some((c) => c.speech)) {
      speech = startSpeech();
      withSpeech = await startServer(join(runDir, "speech"), speech.url);
    }
    if (cases.some((c) => c.peer)) pair = await startPair(join(runDir, "pair"));
    const bootMs = Date.now() - t0;
    console.error(`[e2e] Server ${server.url} and ${opts.electron ? "Electron" : "Chrome"} up in ${bootMs} ms`);
    const jobs = opts.electron ? 1 : (opts.jobs ?? Math.min(cases.length, 8));
    const allow = suite.allow.map((a) => new RegExp(a));
    const results = await pool(cases, jobs, async (c) => {
      const r = await runCase(browser!, browser!.base ?? (c.peer ? pair!.hub : c.speech ? withSpeech! : c.apps ? withApps! : server!).url, c, allow, out);
      console.error(`${r.ok ? "  ok  " : "  FAIL"} ${c.id.padEnd(28)} ${String(r.ms).padStart(6)} ms${r.ok ? "" : `  ${r.failedStep ? `at ${r.failedStep}: ` : ""}${(r.error ?? "").split("\n")[0]}`}`);
      return r;
    });
    const failed = results.filter((r) => !r.ok);
    const totalMs = Date.now() - t0;
    writeReport(out, results, { target: opts.electron ? "electron" : "chrome", server: server.url, cases: results.length, passed: results.length - failed.length, failed: failed.length, jobs, bootMs, totalMs, date: new Date().toISOString() });
    console.error(`[e2e] ${results.length - failed.length}/${results.length} passed in ${(totalMs / 1000).toFixed(1)} s (boot ${(bootMs / 1000).toFixed(1)} s, jobs ${jobs}); report: ${join(out, "report.md")}`);
    for (const r of failed) for (const p of r.problems.slice(0, 5)) console.error(`       ${r.id}: ${p.kind}: ${p.text.split("\n")[0]}`);
    if (opts.keep) {
      console.error(`[e2e] --keep: Server ${server.url}, DevTools ${browser.endpoint}, run folder ${runDir}; Ctrl+C stops them`);
      await new Promise(() => {});
    }
    return failed.length ? 1 : 0;
  } finally {
    // --keep waits above until a signal, whose handler cleans up; any error still lands here.
    await cleanup();
  }
}

if (import.meta.main) {
  try {
    process.exit(await main());
  } catch (e) {
    console.error(`[e2e] error: ${(e as Error).message}`);
    process.exit(2);
  }
}
