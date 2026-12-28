/**
 * This computer's Space (docs/electron-desktop.md#this-computers-space): the Server AI Space
 * Desktop carries in its resources (`space/<archive>.tar.gz` with `payload.json`, built by
 * release/server.ts), installed, upgraded, started, stopped and removed with the archive's own
 * installer and the installed `space` command, never as a child of the app. What the client may do
 * is decided by the installed unit (`space service info --json`, core's `classifyLocal`): only a
 * Server that runs from a release's `<prefix>/current` is the client's to manage; one deployed from
 * a source checkout, or one it cannot tell, is connected to and left alone.
 *
 * No Electron here: every program, request, folder and clock comes in through `LocalSpaceOptions`,
 * as `FirstLaunchOptions` does, so the tests run it against stub payloads and stub `space` commands.
 */
import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  answersAsSpace,
  candidatePorts,
  classifyLocal,
  type Clock,
  findLocalSpace,
  INSTALLER_ENV,
  type InstallOutcome,
  type InstallStage,
  type LocalKind,
  outputTail,
  parseEnvText,
  parseServiceInfo,
  payloadIsNewer,
  type Probe,
  type ServiceInfo,
  STANDARD_PORT,
  waitForLocalSpace,
  workspaceEnvFile,
} from "../core/first-launch.ts";
import { installCommand, installPath } from "../shared/install.ts";
import type { LocalSpaceView, LocalUpdate } from "../shared/local-space.ts";
import type { Platform } from "../shared/platform.ts";

/** `payload.json` beside the archive (release/server.ts `PayloadInfo`). */
export type PayloadInfo = { product: string; version: string; commit: string; os: string; arch: string; file: string; sha256: string; size: number; bun?: string };

export type Payload = { dir: string; archive: string; info: PayloadInfo };

/** The payload, checked: `none` when this copy carries none (a development run), else why it cannot be used. */
export type PayloadCheck = { ok: true; payload: Payload } | { ok: false; reason: "none" | "unreadable" | "mismatch"; detail: string };

export type Ran = { code: number; stdout: string; stderr: string };

/** Runs a program to its end: its exit code (-1 when it could not start or a signal ended it), its output, and each line as it comes. */
export type Exec = (argv: string[], o: { cwd?: string; env: Record<string, string | undefined>; onLine?: (line: string) => void; timeoutMs?: number }) => Promise<Ran>;

export type LocalSpaceOptions = {
  platform: Platform;
  home: string;
  env: Record<string, string | undefined>;
  /** The folder with payload.json and the archive: the package's resources/space, or `--payload`. */
  payloadDir?: string;
  /** Ports to ask instead of the workspace's (a development or screenshot run). */
  ports?: number[];
  /**
   * A development or screenshot run: the installed release of this computer is not asked, only the
   * payload's own `space` (a stub there), so nothing of this machine leaks into the run.
   */
  sandbox?: boolean;
  exec?: Exec;
  probe?: Probe;
  /** Where the archive is unpacked; the system's temporary folder by default. */
  tmp?: string;
  clock?: Clock;
  fetch?: typeof fetch;
  log?: (line: string) => void;
};

/** What the client knows of this computer's Space after one look. */
export type LocalState = {
  kind: LocalKind;
  /** The unit, as `space service info` gave it (absent when no `space` could be asked). */
  info?: ServiceInfo;
  /** The address it answers on, when it answers. */
  url?: string;
  /** The installed release's version, else the answering Space's. */
  version?: string;
  /** The client's own Server, when it carries one that can be used. */
  payload?: { version: string; commit: string };
  /** Why the payload cannot be used, when it cannot ("none" for a copy that carries none). */
  payloadProblem?: "none" | "unreadable" | "mismatch";
  /** A managed Server older than the payload: the client would upgrade it. */
  update: boolean;
};

export type InstallHooks = {
  onStage?: (stage: InstallStage) => void;
  onLine?: (line: string) => void;
  /** The installer ended well and the client waits for the Space to answer. */
  onStarting?: () => void;
  /** Each look while waiting for it. */
  onWait?: () => void;
};

export type UpgradeResult =
  | { result: "current" }
  | { result: "deferred"; items: { kind: string; label: string }[] }
  | { result: "upgraded"; url: string }
  | { result: "failed"; outcome: Exclude<InstallOutcome, { ok: true }> };

/** `silent`: the command ended well, but no Space answered in time. */
export type ActionResult = { ok: true; state: LocalState } | { ok: false; error: string; tail?: string[]; silent?: true };

/** `GET <url>` with a 2-second limit. */
export async function probe(url: string): Promise<{ status: number; body: string }> {
  const r = await fetch(url, { signal: AbortSignal.timeout(2000), redirect: "manual" });
  return { status: r.status, body: await r.text() };
}

/**
 * How long a `space` verb gets. A stop drains the Server's work first, up to 360 s (deploy/ai-space.service
 * `TimeoutStopSec`), and a restart cut off between its stop and its start would leave the Server down.
 */
const START_LIMIT_MS = 90_000;
const STOP_LIMIT_MS = 7 * 60_000;

/** Runs a program with node's child_process: no shell, its output split into lines. Past `timeoutMs` it is ended and not waited for: what it started may hold its pipes open. */
export const execProgram: Exec = (argv, o) =>
  new Promise((resolve) => {
    const [cmd, ...args] = argv;
    let stdout = "";
    let stderr = "";
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(cmd!, args, { cwd: o.cwd, env: o.env as NodeJS.ProcessEnv, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
      child.stdin.end();
    } catch (e) {
      return resolve({ code: -1, stdout: "", stderr: (e as Error).message });
    }
    const timer = o.timeoutMs
      ? setTimeout(() => {
          child.kill();
          setTimeout(() => child.kill("SIGKILL"), 5000).unref();
          resolve({ code: -1, stdout, stderr: `${stderr}\nno end after ${Math.round(o.timeoutMs! / 1000)} s` });
        }, o.timeoutMs)
      : undefined;
    // Each pipe keeps its own unfinished line, so a line half written on one is never joined to
    // what the other sends meanwhile. Between the two, lines come in the order they arrive: two pipes
    // have no common order, and arrival is the nearest to the order they were written in.
    const rest = { out: "", err: "" };
    const feed = (chunk: Buffer, into: "out" | "err") => {
      const text = chunk.toString("utf8");
      if (into === "out") stdout += text;
      else stderr += text;
      if (!o.onLine) return;
      const lines = (rest[into] + text).split(/\r?\n/);
      rest[into] = lines.pop() ?? "";
      for (const l of lines) o.onLine(l);
    };
    child.stdout.on("data", (c: Buffer) => feed(c, "out"));
    child.stderr.on("data", (c: Buffer) => feed(c, "err"));
    child.on("error", (e) => {
      stderr += e.message;
      o.onLine?.(e.message);
    });
    child.on("close", (code) => {
      if (timer) clearTimeout(timer);
      for (const l of [rest.out, rest.err]) if (l) o.onLine?.(l);
      resolve({ code: code ?? -1, stdout, stderr });
    });
  });

async function sha256File(path: string): Promise<string> {
  const h = createHash("sha256");
  for await (const chunk of createReadStream(path)) h.update(chunk as Buffer);
  return h.digest("hex");
}

const exists = (path: string) =>
  stat(path).then(
    () => true,
    () => false,
  );

export class LocalSpace {
  private checked?: { key: string; result: Promise<PayloadCheck> };
  /** The answer of the payload's own `space`, by the payload's SHA-256: asking it again unpacks the whole archive. */
  private payloadSaid?: { sha256: string; info: Promise<ServiceInfo | undefined>; done: boolean };
  /** What changes this computer's Space goes one after the other: at a launch the first launch may start a stopped Server while the upgrade installs over it. */
  private turn: Promise<unknown> = Promise.resolve();
  constructor(private readonly o: LocalSpaceOptions) {}

  private alone<T>(fn: () => Promise<T>): Promise<T> {
    const done = this.turn.then(fn);
    this.turn = done.catch(() => {});
    return done;
  }

  private get exec(): Exec {
    return this.o.exec ?? execProgram;
  }

  private get clock(): Clock {
    return this.o.clock ?? { now: Date.now, sleep: (ms) => new Promise((r) => setTimeout(r, ms)) };
  }

  private log(line: string): void {
    this.o.log?.(`local-space: ${line}`);
  }

  /** The program directory a release installation uses here: `AI_SPACE_PREFIX`, else the installers' default. */
  prefix(): string {
    const set = this.o.env.AI_SPACE_PREFIX?.trim();
    if (set) return set;
    if (this.o.platform === "win32") return join(this.o.env.LOCALAPPDATA?.trim() || join(this.o.home, "AppData", "Local"), "ai-space");
    return join(this.o.home, ".local", "share", "ai-space");
  }

  /** `space` of a release tree: its own Bun running its own entry point. */
  private space(root: string, args: string[]): string[] {
    return [join(root, "runtime", this.o.platform === "win32" ? "bun.exe" : "bun"), join(root, "src", "index.ts"), ...args];
  }

  /** The environment the client's programs get: its own, without what is the client's alone. */
  private childEnv(extra: Record<string, string> = {}): Record<string, string | undefined> {
    // A GUI app's PATH is bare on macOS: the system's tools first, for the installer and for `space` alike.
    const path = installPath(this.o.platform, this.o.env.PATH);
    const env: Record<string, string | undefined> = { ...this.o.env, ...(path ? { PATH: path } : {}), ...extra };
    for (const k of Object.keys(env)) if (k.startsWith("ELECTRON_") || k === "NODE_OPTIONS") delete env[k];
    return env;
  }

  /** payload.json, and the archive it names with that SHA-256 (checked once per file as it stands). */
  async payload(): Promise<PayloadCheck> {
    const dir = this.o.payloadDir;
    if (!dir) return { ok: false, reason: "none", detail: "this copy of AI Space Desktop carries no Server (a development run: --payload=<dir>)" };
    let info: PayloadInfo;
    try {
      info = JSON.parse(await readFile(join(dir, "payload.json"), "utf8")) as PayloadInfo;
    } catch (e) {
      return { ok: false, reason: (e as NodeJS.ErrnoException).code === "ENOENT" ? "none" : "unreadable", detail: `${join(dir, "payload.json")}: ${(e as Error).message}` };
    }
    if (info.product !== "ai-space" || !info.file || !/^[0-9a-f]{64}$/.test(info.sha256 ?? "") || /[\\/]/.test(info.file)) return { ok: false, reason: "unreadable", detail: `${join(dir, "payload.json")}: not a Server payload` };
    const archive = join(dir, info.file);
    const st = await stat(archive).catch(() => undefined);
    if (!st) return { ok: false, reason: "mismatch", detail: `${archive} is missing` };
    const key = `${archive}:${st.size}:${st.mtimeMs}:${info.sha256}`;
    if (this.checked?.key === key) return this.checked.result;
    const result = sha256File(archive).then((got): PayloadCheck => (got === info.sha256 ? { ok: true, payload: { dir, archive, info } } : { ok: false, reason: "mismatch", detail: `${archive}: SHA-256 ${got}, payload.json says ${info.sha256}` }));
    this.checked = { key, result };
    // A read that failed says nothing of the file: the next look reads it again.
    result.catch(() => (this.checked = undefined));
    return result;
  }

  /** Unpacks the checked archive into a new temporary folder, runs `fn` on the release tree in it, removes the folder. */
  private async unpacked<T>(p: Payload, fn: (tree: string) => Promise<T>): Promise<T> {
    const tmp = await mkdtemp(join(this.o.tmp ?? tmpdir(), "ai-space-payload-"));
    try {
      // Windows' own tar: a `tar` on the search path there may be Git's, which reads `C:` as a host.
      const tar = this.o.platform === "win32" ? join(this.o.env.SystemRoot?.trim() || "C:\\Windows", "System32", "tar.exe") : "tar";
      const r = await this.exec([tar, "-xzf", p.archive, "-C", tmp], { env: this.childEnv() });
      if (r.code !== 0) throw new Error(`could not unpack ${p.archive}: ${r.stderr.trim() || `exit ${r.code}`}`);
      const tree = join(tmp, p.info.file.replace(/\.tar\.gz$/, ""));
      if (!(await exists(join(tree, "RELEASE.json")))) throw new Error(`${p.archive} holds no ${p.info.file.replace(/\.tar\.gz$/, "")}/RELEASE.json`);
      return await fn(tree);
    } finally {
      await rm(tmp, { recursive: true, force: true }).catch(() => {});
    }
  }

  /** `space service info --json` of a release tree; undefined when it cannot answer (an older release has no `info`). */
  private async askInfo(root: string): Promise<ServiceInfo | undefined> {
    const r = await this.exec(this.space(root, ["service", "info", "--json"]), { cwd: root, env: this.childEnv(), timeoutMs: 30_000 });
    const info = r.code === 0 ? parseServiceInfo(r.stdout) : undefined;
    if (!info) this.log(`service info from ${root}: exit ${r.code} ${(r.stderr || r.stdout).trim().split("\n").at(-1) ?? ""}`);
    return info;
  }

  /** `service info` of the payload's own `space`: looks at the same time share one unpacking, and with `reuse` the last answer stands. */
  private askPayload(p: Payload, reuse: boolean): Promise<ServiceInfo | undefined> {
    const said = this.payloadSaid;
    if (said?.sha256 === p.info.sha256 && (reuse || !said.done)) return said.info;
    const info = this.unpacked(p, (tree) => this.askInfo(tree)).catch((e) => {
      this.log((e as Error).message);
      return undefined;
    });
    const now = { sha256: p.info.sha256, info, done: false };
    this.payloadSaid = now;
    void info.then(() => (now.done = true));
    return info;
  }

  /** The `space` that answers `service info`: the installed release's, else the payload's own. */
  private async info(pay: PayloadCheck, reuse: boolean): Promise<{ info?: ServiceInfo; asked: boolean }> {
    let asked = false;
    if (!this.o.sandbox) {
      const current = join(this.prefix(), "current");
      if (await exists(this.space(current, [])[0]!)) {
        asked = true;
        const info = await this.askInfo(current);
        if (info) return { info, asked };
      }
    }
    if (pay.ok) {
      asked = true;
      const info = await this.askPayload(pay.payload, reuse);
      if (info) return { info, asked };
    }
    return { asked };
  }

  private async ports(info?: ServiceInfo): Promise<number[]> {
    if (this.o.ports) return this.o.ports;
    // The client's own Server is on its unit's port alone: another one answering on the standard port says nothing of it.
    if (info && classifyLocal(info, false, true) === "managed") return [info.port];
    if (info) return [...new Set([info.port, STANDARD_PORT])];
    const env = await readFile(workspaceEnvFile(this.o.home, this.o.env.SPACE_HOME), "utf8").catch(() => undefined);
    return candidatePorts(env);
  }

  private async find(info?: ServiceInfo): Promise<string | undefined> {
    return findLocalSpace(await this.ports(info), this.o.probe ?? probe);
  }

  /** The version a Space answering at `url` reports. */
  private async versionAt(url: string): Promise<string | undefined> {
    try {
      const r = await (this.o.probe ?? probe)(`${url}api/space`);
      if (!answersAsSpace(r.status, r.body)) return undefined;
      const v = (JSON.parse(r.body) as { version?: unknown }).version;
      return typeof v === "string" ? v : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * One look: the unit, what answers, who may manage it, and whether the payload is newer. A look
   * that repeats on a timer passes `reuse`: with no installed release to ask, what the payload's own
   * `space` said last stands (the port is asked all the same), so it never unpacks the archive again.
   */
  async inspect({ reuse = false }: { reuse?: boolean } = {}): Promise<LocalState> {
    const pay = await this.payload();
    const { info, asked } = await this.info(pay, reuse);
    const url = await this.find(info);
    const kind = classifyLocal(info, !!url, asked);
    const version = info?.release?.version ?? (url ? await this.versionAt(url) : undefined);
    const payload = pay.ok ? { version: pay.payload.info.version, commit: pay.payload.info.commit } : undefined;
    return {
      kind,
      ...(info ? { info } : {}),
      ...(url ? { url } : {}),
      ...(version ? { version } : {}),
      ...(payload ? { payload } : { payloadProblem: (pay as Extract<PayloadCheck, { ok: false }>).reason }),
      update: kind === "managed" && !!payload && !!info?.release && payloadIsNewer(payload, info.release),
    };
  }

  /**
   * Runs the payload's installer (`install.sh`, or `install.ps1` on Windows) with `extra` in its
   * environment, then waits for the Space on `ports`. release/install.sh puts the earlier release
   * back when the new one does not answer its health check.
   */
  private async runInstaller(extra: Record<string, string>, hooks: InstallHooks, waitPorts?: () => Promise<number[]>): Promise<InstallOutcome> {
    const lines: string[] = [];
    const onLine = (line: string) => {
      lines.push(line);
      hooks.onLine?.(line);
    };
    const pay = await this.payload();
    if (!pay.ok) {
      onLine(pay.detail);
      return { ok: false, reason: "payload", tail: outputTail(lines) };
    }
    hooks.onStage?.("unpacking");
    let code: number;
    try {
      code = await this.unpacked(pay.payload, async (tree) => {
        const script = join(tree, this.o.platform === "win32" ? "install.ps1" : "install.sh");
        const env = this.childEnv({ ...INSTALLER_ENV, ...extra });
        this.log(`running ${pay.payload.info.file}'s installer`);
        return (await this.exec(installCommand(this.o.platform, script, this.o.env.SystemRoot), { cwd: tree, env, onLine })).code;
      });
    } catch (e) {
      onLine((e as Error).message);
      code = -1;
    }
    if (code !== 0) return { ok: false, reason: "failed", code, tail: outputTail(lines) };
    hooks.onStarting?.();
    const ports = waitPorts ?? (() => this.ports());
    const url = await waitForLocalSpace(async () => {
      const found = await findLocalSpace(await ports(), this.o.probe ?? probe);
      if (!found) hooks.onWait?.();
      return found;
    }, this.clock);
    return url ? { ok: true, url } : { ok: false, reason: "silent", tail: outputTail(lines) };
  }

  /**
   * Installs the payload on a computer with no Space: looked at first, and refused for anything but
   * `none` (a stopped Server from source must never get a release's unit written over it).
   */
  install(hooks: InstallHooks = {}): Promise<InstallOutcome> {
    return this.alone(() => this.installNow(hooks));
  }

  private async installNow(hooks: InstallHooks): Promise<InstallOutcome> {
    const st = await this.inspect();
    if (st.url) return { ok: true, url: st.url };
    if (st.kind !== "none") return { ok: false, reason: "failed", tail: [`not installed: this computer's Space is ${st.kind} (${st.info?.root ?? "no unit"})`] };
    // Marks the program directory as the client's (release/install.sh writes `<prefix>/installed-by`),
    // so `space upgrade` there leaves upgrades to the client. An upgrade below says nothing: a Server
    // the one-command install put here stays that script's, and `space upgrade` keeps working on it.
    return this.runInstaller({ AI_SPACE_INSTALLED_BY: "desktop" }, hooks);
  }

  /**
   * Installs the newer payload over the managed release: same program directory, same workspace,
   * as `space upgrade` did. Only for `managed` with `update`; never a downgrade. Idle is the
   * caller's to check (`activity`).
   */
  upgrade(hooks: InstallHooks = {}): Promise<InstallOutcome> {
    return this.alone(() => this.upgradeNow(hooks));
  }

  private async upgradeNow(hooks: InstallHooks): Promise<InstallOutcome> {
    const st = await this.inspect();
    if (st.kind !== "managed" || !st.update || !st.info?.prefix) return { ok: false, reason: "failed", tail: [`no upgrade: this computer's Space is ${st.kind}${st.kind === "managed" ? `, ${st.version} against ${st.payload?.version ?? "no payload"}` : ""}`] };
    const info = st.info;
    return this.runInstaller({ AI_SPACE_PREFIX: info.prefix!, SPACE_HOME: info.workspace }, hooks, async () => this.o.ports ?? [info.port]);
  }

  /**
   * The launch-time upgrade: a managed Server older than the payload is upgraded when it is idle;
   * busy, or when its activity cannot be read, the upgrade waits ("Update now" in Settings).
   */
  upgradeIfIdle(hooks: InstallHooks = {}): Promise<UpgradeResult> {
    return this.alone(() => this.upgradeIfIdleNow(hooks));
  }

  private async upgradeIfIdleNow(hooks: InstallHooks): Promise<UpgradeResult> {
    const st = await this.inspect();
    if (st.kind !== "managed" || !st.update) return { result: "current" };
    if (st.url) {
      const act = await this.activity(st);
      if (!act || act.busy) return { result: "deferred", items: act?.items ?? [] };
    }
    const out = await this.upgradeNow(hooks);
    return out.ok ? { result: "upgraded", url: out.url } : { result: "failed", outcome: out };
  }

  /** A `space` verb of the managed release (`service start`, `uninstall --yes`, ...). */
  private async managed(args: string[], after?: (st: LocalState) => Promise<void>, enough?: (st: LocalState) => boolean): Promise<ActionResult> {
    const st = await this.inspect();
    if (st.kind !== "managed" || !st.info?.prefix) return { ok: false, error: `this computer's Space is ${st.kind}: the client does not manage it` };
    if (enough?.(st)) return { ok: true, state: st };
    const current = join(st.info.prefix, "current");
    const r = await this.exec(this.space(current, args), { cwd: current, env: this.childEnv({ SPACE_HOME: st.info.workspace }), timeoutMs: args[1] === "start" ? START_LIMIT_MS : STOP_LIMIT_MS });
    if (r.code !== 0) {
      const tail = outputTail(`${r.stdout}\n${r.stderr}`.split(/\r?\n/), 8);
      return { ok: false, error: tail.at(-1) ?? `space ${args.join(" ")} exited ${r.code}`, tail };
    }
    await after?.(st);
    return { ok: true, state: await this.inspect() };
  }

  private async waitFor(st: LocalState, up: boolean): Promise<void> {
    const ports = this.o.ports ?? [st.info?.port ?? STANDARD_PORT];
    await waitForLocalSpace(async () => {
      const found = await findLocalSpace(ports, this.o.probe ?? probe);
      return up === !!found ? "done" : undefined;
    }, this.clock);
  }

  /** Started, and answering: a service that was told to start and does not answer in time is a failure (`silent`). */
  private async up(verb: "start" | "restart", enough?: (st: LocalState) => boolean): Promise<ActionResult> {
    const r = await this.managed(["service", verb, "--json"], (st) => this.waitFor(st, true), enough);
    if (!r.ok || r.state.url) return r;
    const error = `space service ${verb} ended well, but nothing answers on port ${r.state.info?.port ?? STANDARD_PORT}`;
    return { ok: false, error, tail: [error, ...(r.state.info?.logs ? [`log: ${r.state.info.logs}`] : [])], silent: true };
  }

  /** One that answers already is left as it is. */
  start(): Promise<ActionResult> {
    return this.alone(() => this.up("start", (st) => !!st.url));
  }

  stop(): Promise<ActionResult> {
    return this.alone(() => this.managed(["service", "stop", "--json"], (st) => this.waitFor(st, false)));
  }

  restart(): Promise<ActionResult> {
    return this.alone(() => this.up("restart"));
  }

  /** Removes the managed Server (its service, the apps' services, the command and the program); the workspace stays. */
  uninstall(): Promise<ActionResult> {
    return this.alone(() => this.managed(["uninstall", "--yes", "--json"]));
  }

  /** Where the Server's log is: a file (macOS, Windows) or the journal's command (Linux). */
  logsPath(st: LocalState): string | undefined {
    return st.info?.logs || undefined;
  }

  /**
   * Whether the Space is busy (`GET /api/space/activity`), asked as the operator of this computer:
   * the workspace's `SPACE_API_TOKEN`, else its `run/operator-token` (being able to read the file is
   * the local permission, as for the `space` command). Undefined when it cannot be told: the caller
   * then waits as if busy.
   */
  async activity(st: LocalState): Promise<{ busy: boolean; items: { kind: string; label: string }[] } | undefined> {
    if (!st.url) return undefined;
    const ws = st.info?.workspace ?? join(this.o.home, ".ai-space");
    const envText = await readFile(join(ws, ".env"), "utf8").catch(() => "");
    const token = parseEnvText(envText).SPACE_API_TOKEN?.trim() || (await readFile(join(ws, "run", "operator-token"), "utf8").catch(() => "")).trim();
    try {
      const r = await (this.o.fetch ?? fetch)(`${st.url}api/space/activity`, { headers: token ? { authorization: `Bearer ${token}` } : {}, signal: AbortSignal.timeout(3000), redirect: "manual" });
      if (!r.ok) return undefined;
      const body = (await r.json()) as { ok?: boolean; busy?: unknown; items?: unknown };
      if (body.ok !== true || typeof body.busy !== "boolean") return undefined;
      return { busy: body.busy, items: Array.isArray(body.items) ? (body.items as { kind: string; label: string }[]).slice(0, 10) : [] };
    } catch {
      return undefined;
    }
  }
}

/** The unit runs, but nothing answers. */
export const isSilent = (st: LocalState): boolean => st.info?.running === true && !st.url;

/** What the window and the tray show of one look, with the update and action the feature tracks. */
export function localView(st: LocalState, o: { update?: LocalUpdate; action?: LocalSpaceView["action"]; error?: string; failed?: LocalSpaceView["action"]; own?: readonly string[] } = {}): LocalSpaceView {
  const info = st.info;
  const update: LocalUpdate = o.update && o.update.state !== "current" ? o.update : st.update && st.payload ? { state: "available", version: st.payload.version } : { state: "current" };
  return {
    kind: st.kind,
    running: !!st.url,
    ...(st.kind === "managed" && isSilent(st) ? { silent: true } : {}),
    ...(st.version ? { version: st.version } : {}),
    ...(info?.prefix ? { location: info.prefix } : info?.root ? { location: info.root } : {}),
    ...(info?.installed || st.kind === "foreign" ? { workspace: info?.workspace } : {}),
    ...(info ? { port: info.port } : st.url ? { port: Number(new URL(st.url).port) || STANDARD_PORT } : {}),
    ...(info?.installed && info.logs ? { logs: info.logs } : {}),
    ...(st.payload ? { bundled: st.payload.version } : {}),
    // A Server that is no longer older than the payload has nothing to update.
    update: st.kind === "managed" && (st.update || update.state === "updating" || update.state === "failed") ? update : { state: "current" },
    ...(o.action ? { action: o.action } : {}),
    ...(o.own?.length ? { own: o.own } : {}),
    ...(o.error ? { error: o.error, ...(o.failed ? { failed: o.failed } : {}) } : {}),
  };
}
