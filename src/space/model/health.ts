import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { pathOf, whichUsable, withUserToolDirs } from "../host-tools.ts";
import { dshAppCandidates, isHarnessAppCli } from "../runtimes/discover.ts";
import { probeAcp } from "../runtimes/acp.ts";
import { gatewayModels } from "../runtimes/gateway-env.ts";
import { hasOwnAccess, ownAccessScript } from "../runtimes/own-access.ts";
import { spawnCollect } from "../runtimes/process.ts";
import { CLI_KINDS, KIND_TRAITS } from "../runtimes/kinds.ts";
import type { OptionAvailability } from "../runtimes/registry.ts";
import type { RuntimeSpec } from "../runtimes/types.ts";
import { fetchConfigured } from "../proxy-env.ts";
import { classifyFailure, type Failure, type FailureKind, REST_MS, restFor } from "./failure.ts";

/**
 * The status table of docs/model-machines.md#status: one cell per machine and
 * runtime, saying whether the CLI is installed on the PATH the service runs
 * with, whether it is signed in, whether the account is limited, and when it
 * last answered. Probes cost no tokens: `claude auth status`, `codex login
 * status`, the harness's key or account file. `limited` comes from the errors
 * calls return, read by cause (failure.ts): how long a cell rests depends on why it failed, and
 * the next success clears it.
 */

export type HealthCell = {
  /** "" for this machine, otherwise a peer or a `machines:` name. */
  machine: string;
  runtime: string;
  kind: string;
  /** False when the machine could not be reached at all (ssh failed); `installed` is then unknown. */
  reachable?: boolean;
  /** Unknown until the first probe; a peer's cell carries what the peer probed. */
  installed?: boolean;
  /**
   * Unknown also where the CLI says it is not signed in and is set up to answer without that
   * (runtimes/own-access.ts), or has answered all the same: false is certain.
   */
  signedIn?: boolean;
  /** The CLI's `--version`, the number when one is found in its first line. */
  version?: string;
  /** Where the inventory found the CLI on this machine (absolute path); only for a found one. */
  path?: string;
  /** What the probe said when it did not pass (the CLI's own line). */
  detail?: string;
  /**
   * The last probe ran out of time: nothing was learned, so the earlier answers are kept. Not a
   * sign-in failure, and it does not put the cell last.
   */
  probeTimedOut?: boolean;
  /** The last probe could not reach the network, which is no sign-out; the other fields are the earlier answers. */
  probeOffline?: boolean;
  checkedAt?: string;
  /** Resting until then: calls that fall back put it last (docs/model-machines.md#fallback). */
  limitedUntil?: string;
  /** Why it rests: credit, quota, rate or transport (failure.ts). Absent on an older peer's cell. */
  restKind?: FailureKind;
  /** The time came from the runtime's own words (a reset time, Retry-After), not a default. */
  restSaid?: boolean;
  lastError?: string;
  /** What the last error was, as failure.ts reads it. */
  lastErrorKind?: FailureKind;
  lastOkAt?: string;
  /**
   * It answered while no probe called it signed in, and no sign-in of its was refused since: a probe that
   * says "not signed in" does not know how it answers. A probe that finds it signed in ends this, so a
   * sign-out after that is believed.
   */
  answered?: true;
  /**
   * The last time a call met the account's or plan's limit here (credit, quota or rate), and until
   * when the cell rested for it. Unlike the rest, a success does not clear it: it is the history the
   * usage window and `space model status` show (docs/model-machines.md#status).
   */
  lastLimit?: LastLimit;
};

/** A limit a call met: `at` when, `until` the end of the rest it caused, `said` when the runtime named that time. */
export type LastLimit = { kind: "credit" | "quota" | "rate"; at: string; until: string; said?: true };

const isLimit = (k: FailureKind): k is LastLimit["kind"] => k === "credit" || k === "quota" || k === "rate";

export type ProbeResult = { reachable?: false; installed?: boolean; signedIn?: boolean; version?: string; path?: string; detail?: string; probeTimedOut?: true; probeOffline?: true };
/** `discover`: the CLI is looked for by name (and in its usual places), not only on the service's PATH. */
export type ProbeTarget = { machine: string; spec: RuntimeSpec; ssh?: string; discover?: boolean };
export type Prober = (target: ProbeTarget) => Promise<ProbeResult>;
export type Spawn = typeof spawnCollect;

/** How long a success from before the last start still shows that a CLI answers: as far back as the failures read at boot go. */
const ANSWERED_MS = 8 * 86_400_000;
const PROBE_TIMEOUT_MS = 30_000;
const VERSION_TIMEOUT_MS = 10_000;

export class RuntimeHealth {
  private readonly cells = new Map<string, HealthCell>();
  private readonly found = new Map<string, HealthCell>();
  /** Rate limits and transport failures in a row, per cell: each doubles the rest (failure.ts `restFor`). */
  private readonly streaks = new Map<string, { kind: FailureKind; count: number; until: number }>();
  private readonly now: () => number;
  private readonly prober: Prober;

  constructor(opts: { now?: () => number; prober?: Prober } = {}) {
    this.now = opts.now ?? Date.now;
    this.prober = opts.prober ?? probeRuntime();
  }

  private cell(machine: string, runtime: string, kind = ""): HealthCell {
    const key = `${machine}|${runtime}`;
    let c = this.cells.get(key);
    if (!c) this.cells.set(key, (c = { machine, runtime, kind }));
    if (kind && !c.kind) c.kind = kind;
    return c;
  }

  /** One cell, as last probed; undefined before anything is known of it. */
  get(machine: string, runtime: string): HealthCell | undefined {
    return this.cells.get(`${machine}|${runtime}`);
  }

  /** The newest successes at boot: the ledger's (`ModelStore.lastOk`) and the conversations' (`RunRegistry.lastOk`). */
  seed(lastOk: Map<string, number>): void {
    for (const [key, t] of lastOk) {
      const [machine = "", runtime = ""] = key.split("|");
      const c = this.cell(machine, runtime);
      if (!c.lastOkAt || Date.parse(c.lastOkAt) < t) c.lastOkAt = new Date(t).toISOString();
      if (c.signedIn === undefined && this.now() - t < ANSWERED_MS) c.answered = true;
    }
  }

  /** Refused sign-ins at boot, after the successes: one that is newer takes what they show back. */
  seedRefusals(failures: { machine: string; runtime: string; at: number; error: string }[]): void {
    for (const f of failures) {
      const c = this.cells.get(`${f.machine}|${f.runtime}`);
      if (c?.answered && f.at >= Date.parse(c.lastOkAt ?? "") && classifyFailure(f.error, f.at).kind === "auth") delete c.answered;
    }
  }

  /**
   * Each cell's last limit from the ledger, at boot (`ModelStore.limitFailures`, newest first): the
   * same reading of the same errors a call's outcome gets, so a restart does not forget them, nor a
   * rest that has not ended yet, unless a call was answered since (`seed` runs first).
   */
  seedLimits(failures: { machine: string; runtime: string; at: number; error: string }[]): void {
    for (const f of failures) {
      const c = this.cell(f.machine, f.runtime);
      if (c.lastLimit && Date.parse(c.lastLimit.at) >= f.at) continue;
      const failure = classifyFailure(f.error, f.at);
      const kind = failure.kind;
      if (!isLimit(kind)) continue;
      const rest = restFor(failure, f.at)!;
      c.lastLimit = { kind, at: new Date(f.at).toISOString(), until: new Date(rest.until).toISOString(), ...(rest.said ? { said: true as const } : {}) };
      // A rest that has not ended yet is the account's state, not the process's: it outlives a restart.
      const answeredSince = c.lastOkAt !== undefined && Date.parse(c.lastOkAt) >= f.at;
      if (rest.until > this.now() && !c.limitedUntil && !answeredSince) {
        c.limitedUntil = c.lastLimit.until;
        c.restKind = kind;
        if (rest.said) c.restSaid = true;
      }
    }
  }

  /**
   * One call's outcome. A success clears the rest and the run of failures. A failure is read by
   * cause and rests the cell for it: until the time the error named, else credit 30 min, quota 15,
   * rate limits 1, 2, 4 … min and transport failures 1, 2, 4 … min in a row; auth and other errors
   * do not rest it. A rest already longer is kept. Returns how the error was read.
   */
  note(machine: string, runtime: string, error?: string, failure?: Failure): Failure | undefined {
    const key = `${machine}|${runtime}`;
    const c = this.cell(machine, runtime);
    const at = this.now();
    if (error === undefined) {
      c.lastOkAt = new Date(at).toISOString();
      if (c.signedIn !== true) {
        c.answered = true;
        delete c.signedIn;
      }
      for (const k of ["limitedUntil", "restKind", "restSaid", "lastError", "lastErrorKind"] as const) delete c[k];
      this.streaks.delete(key);
      return undefined;
    }
    const f = failure ?? classifyFailure(error, at);
    c.lastError = error.slice(0, 300);
    c.lastErrorKind = f.kind;
    if (f.kind === "auth") delete c.answered;
    let streak = 1;
    if (f.kind === "rate" || f.kind === "transport") {
      const last = this.streaks.get(key);
      streak = last && last.kind === f.kind && at - last.until < REST_MS.forget ? last.count + 1 : 1;
    }
    const rest = restFor(f, at, streak);
    if (!rest) return f;
    if (f.kind === "rate" || f.kind === "transport") this.streaks.set(key, { kind: f.kind, count: streak, until: rest.until });
    const current = c.limitedUntil ? Date.parse(c.limitedUntil) : 0;
    const kind = f.kind;
    if (isLimit(kind)) c.lastLimit = { kind, at: new Date(at).toISOString(), until: new Date(Math.max(current, rest.until)).toISOString(), ...(rest.said && current <= rest.until ? { said: true as const } : {}) };
    if (current > rest.until) return f;
    c.limitedUntil = new Date(rest.until).toISOString();
    c.restKind = f.kind;
    if (rest.said) c.restSaid = true;
    else delete c.restSaid;
    return f;
  }

  /**
   * How a conversation's turn ended, told as a call's outcome is, so the status table and the choices know of an
   * account that ran out in a conversation. It ran on this machine, whatever host the runtime's answers go to. A
   * turn that was stopped, or that ran out of time, says nothing of the account.
   */
  noteTurn(turn: { runtime: string; status: string; error: string | null }): Failure | undefined {
    if (turn.status !== "done" && turn.status !== "error") return undefined;
    return this.note("", turn.runtime, turn.status === "done" ? undefined : turn.error || "failed");
  }

  /** Whether the cell rests now, why, and until when. */
  resting(machine: string, runtime: string): { until: string; kind?: FailureKind } | undefined {
    const c = this.cells.get(`${machine}|${runtime}`);
    if (!c?.limitedUntil || Date.parse(c.limitedUntil) <= this.now()) return undefined;
    return { until: c.limitedUntil, ...(c.restKind ? { kind: c.restKind } : {}) };
  }

  /** Probe every target; one that fails to answer is recorded as such, never thrown. */
  async probe(targets: ProbeTarget[]): Promise<void> {
    await Promise.all(
      targets.map(async (t) => {
        const c = this.cell(t.machine, t.spec.name, t.spec.kind);
        let r: ProbeResult;
        try {
          r = await this.prober(t);
        } catch (e) {
          r = { installed: false, detail: (e as Error).message.slice(0, 200) };
        }
        // Through a gateway, or with a key of the runtime's own, there is no sign-in the probe could be wrong about.
        if (t.spec.kind === "anthropic-api" || t.spec.kind === "space-harness" || (t.spec.kind === "claude-code" && (t.spec.gateway || t.spec.gatewayUrl))) delete c.answered;
        apply(c, r, this.now());
      }),
    );
  }

  /**
   * The agent CLIs on each machine, configured as a runtime or not (docs/model-machines.md#inventory):
   * one probe per machine and CLI, with the same prober and a spec of the CLI's default command.
   */
  async discover(machines: { machine: string; ssh?: string }[]): Promise<void> {
    await Promise.all(
      machines.flatMap(({ machine, ssh }) =>
        AGENT_CLIS.map(async ({ cli, kind }) => {
          const key = `${machine}|${cli}`;
          let c = this.found.get(key);
          if (!c) this.found.set(key, (c = { machine, runtime: cli, kind }));
          let r: ProbeResult;
          try {
            r = await this.prober({ machine, spec: { name: cli, kind, bin: [] } as RuntimeSpec, ...(ssh ? { ssh } : {}), discover: true });
          } catch (e) {
            r = { installed: false, detail: (e as Error).message.slice(0, 200) };
          }
          apply(c, r, this.now());
        }),
      ),
    );
  }

  /** What `discover` found: one cell per machine and CLI, `runtime` holding the CLI's name. */
  discovered(): HealthCell[] {
    return [...this.found.values()].map((c) => ({ ...c })).sort((a, b) => a.machine.localeCompare(b.machine) || a.runtime.localeCompare(b.runtime));
  }

  /** Every cell; a rest that has run out is not shown. */
  list(): HealthCell[] {
    const at = this.now();
    return [...this.cells.values()]
      .map((c) => (c.limitedUntil && Date.parse(c.limitedUntil) <= at ? (({ limitedUntil: _, restKind: _k, restSaid: _s, ...rest }) => rest)(c) : { ...c }))
      .sort((a, b) => a.machine.localeCompare(b.machine) || a.runtime.localeCompare(b.runtime));
  }
}

/** A cell that is used but cannot answer: what the panel flags. */
export function problemOf(c: HealthCell, now = Date.now()): string | undefined {
  if (c.reachable === false) return "unreachable";
  if (c.installed === false) return "not installed";
  if (c.signedIn === false) return "not signed in";
  if (c.limitedUntil && Date.parse(c.limitedUntil) > now) return "limited";
  return undefined;
}

/** The agent CLIs the inventory looks for on every machine, by their command name. */
export const AGENT_CLIS = CLI_KINDS.map((kind) => ({ cli: KIND_TRAITS[kind].cli.bin, kind }));

/**
 * Whether a model choice on this cell is offered (docs/model-machines.md#inventory): a CLI that is
 * not installed, or a machine that cannot be reached, is left out of the choices; one that is not
 * signed in, or a peer that is offline, is shown but cannot be picked; anything not probed yet is
 * kept, so the choices are never empty while the first probe runs.
 */
export function availabilityOf(c: Pick<HealthCell, "reachable" | "installed" | "signedIn"> | undefined, offline = false): OptionAvailability {
  if (c?.reachable === false || c?.installed === false) return { state: "missing" };
  if (offline) return { state: "disabled", reason: "offline" };
  if (c?.signedIn === false) return { state: "disabled", reason: "signed-out" };
  return { state: "ok" };
}

function apply(c: HealthCell, r: ProbeResult, now: number): void {
  for (const k of ["reachable", "installed", "signedIn", "version", "path", "detail"] as const) {
    // A probe that timed out or had no network learned nothing: what it did not say keeps its earlier answer.
    if (r[k] === undefined || r[k] === "") {
      if (!(r.probeTimedOut || r.probeOffline) || k === "detail") delete c[k];
    } else (c as Record<string, unknown>)[k] = r[k];
  }
  if (r.signedIn === true) delete c.answered;
  else if (c.answered && c.signedIn === false) {
    delete c.signedIn;
    c.detail = `${c.detail ? `${c.detail}; ` : ""}it has answered all the same`;
  }
  for (const k of ["probeTimedOut", "probeOffline"] as const) {
    if (r[k]) c[k] = true;
    else delete c[k];
  }
  c.checkedAt = new Date(now).toISOString();
}

/** The version in a CLI's `--version` line: `2.1.3 (Claude Code)` → `2.1.3`, `codex-cli 0.50.0` → `0.50.0`. */
export function readVersion(text: string): string | undefined {
  const line = text.trim().split("\n")[0]?.trim() ?? "";
  if (!line) return undefined;
  const m = /\d+\.\d+(?:\.\d+)?(?:[-+][0-9A-Za-z.]+)?/.exec(line);
  return m?.[0];
}

/** The default prober: no tokens spent, the same command line the adapter itself would run. */
export function probeRuntime(spawn: Spawn = spawnCollect, env: Record<string, string | undefined> = process.env, home = homedir(), fetchFn: typeof fetch = fetchConfigured, gatewayProblem?: () => string | undefined): Prober {
  // Through the built-in model gateway (docs/model-gateway.md) what counts is that it can answer: a provider on, ai-space on loopback.
  const viaGateway = (): ProbeResult => {
    const problem = gatewayProblem ? gatewayProblem() : "this space has no built-in model gateway";
    return problem ? { signedIn: false, detail: `model gateway: ${problem}` } : { signedIn: true };
  };
  return async ({ spec, ssh, discover }) => {
    if (spec.kind === "anthropic-api") return spec.gateway === "space" ? { installed: true, ...viaGateway() } : { installed: true, signedIn: Boolean(spec.apiKey) };
    // ai-space's own command: there with it.
    if (spec.kind === "space-harness") return { installed: true, ...viaGateway() };
    if (spec.kind === "acp") {
      const local = onPath(spec.bin[0]!, env);
      if (!local) return { installed: false, detail: `${spec.bin[0]} is not on the service's PATH` };
      const [version, status] = await Promise.all([localVersion(spawn, spec.bin, env), probeAcp(spec, env, home, PROBE_TIMEOUT_MS)]);
      return { installed: true, ...(version ? { version } : {}), ...status };
    }
    let bin = spec.bin.length ? spec.bin : [defaultBin(spec.kind)];
    const host = ssh ?? ("sshHost" in spec ? spec.sshHost : undefined);
    if (host) return probeRemote(spawn, host, spec, bin);
    let path: string | undefined;
    let local: string | undefined;
    if (discover) {
      // Looking for what is on the machine: the user's tool directories too, and the harness app's own CLI.
      path = findCli(bin[0]!, env, home);
      if (!path) return { installed: false, detail: `${bin[0]} was not found on this machine` };
      bin = [path];
      local = path;
    } else {
      // Local: the adapters start the binary from the service's own PATH, so that is the one to search.
      local = onPath(bin[0]!, env);
      if (!local) return { installed: false, detail: `${bin[0]} is not on the service's PATH` };
    }
    const version = await localVersion(spawn, bin, env);
    const extra = { ...(version ? { version } : {}), ...(path ? { path } : {}) };
    if (spec.kind === "deepseek-harness") return { ...dshSignedIn(spec.home, spec.provider ?? (path && isHarnessAppCli(path) ? "deepseek-account" : undefined), env), ...extra };
    // Through another gateway the CLI's own sign-in is not used: what counts is that the gateway answers with models.
    if (spec.kind === "claude-code" && spec.gatewayProblem) return { installed: true, ...extra, signedIn: false, detail: spec.gatewayProblem };
    if (spec.kind === "claude-code" && spec.gatewayUrl) return { installed: true, ...extra, ...(await gatewayAnswers(spec.gatewayUrl, fetchFn)) };
    if (spec.kind === "claude-code" && spec.gateway === "space") return { installed: true, ...extra, ...viaGateway() };
    const r = await spawn([...bin, ...statusArgs(spec.kind)], { timeoutMs: PROBE_TIMEOUT_MS, env });
    if (r.timedOut) return { installed: true, ...extra, ...timedOut(`${bin[0]} ${statusArgs(spec.kind).join(" ")}`) };
    const status = readStatus(spec.kind, r.code, r.stdout, r.stderr);
    if (status.signedIn === false && (await hasOwnAccess(spec.kind, [local, ...bin.slice(1)], env, home))) return { installed: true, ...extra, ...OWN_ACCESS };
    return { installed: true, ...extra, ...status };
  };
}

/** A runtime through a gateway named by its address is "signed in" while that gateway lists at least one model. */
async function gatewayAnswers(url: string, fetchFn: typeof fetch): Promise<ProbeResult> {
  const found = await gatewayModels(url, { fetch: fetchFn });
  if ("error" in found) return { signedIn: false, detail: `model gateway: ${found.error}` };
  if (!found.models.length) return { signedIn: false, detail: `the model gateway at ${url} offers no model yet` };
  return { signedIn: true };
}

/** Not signed in, and set up to answer without that: whether it does, only a call can say. */
const OWN_ACCESS = { detail: "not signed in, but set up with an address, a key or a helper of its own" } satisfies ProbeResult;

/** A probe that ran out of time: its own state, never read as signed out. */
function timedOut(what: string): ProbeResult {
  return { probeTimedOut: true, detail: `${what}: no answer within ${PROBE_TIMEOUT_MS / 1000}s` };
}

function defaultBin(kind: (typeof CLI_KINDS)[number]): string {
  return KIND_TRAITS[kind].cli.bin;
}

/** A command as the adapters start it: a path that is there, or a name on the service's PATH. */
function onPath(name: string, env: Record<string, string | undefined>): string | undefined {
  return isAbsolute(name) ? (existsSync(name) ? name : undefined) : (Bun.which(name, { PATH: env.PATH ?? "" }) ?? undefined);
}

/** A CLI by name on the service's PATH and the user's tool directories; the harness also in its desktop app. */
export function findCli(name: string, env: Record<string, string | undefined>, home: string): string | undefined {
  if (isAbsolute(name)) return existsSync(name) ? name : undefined;
  const found = whichUsable(name, { PATH: withUserToolDirs(pathOf(env) ?? "/usr/bin:/bin", home) });
  if (found) return found;
  if (name === "dsh") return dshAppCandidates(home).find((p) => existsSync(p));
  return undefined;
}

async function localVersion(spawn: Spawn, bin: string[], env: Record<string, string | undefined>): Promise<string | undefined> {
  try {
    const r = await spawn([...bin, "--version"], { timeoutMs: VERSION_TIMEOUT_MS, env });
    return r.code === 0 ? readVersion(r.stdout || r.stderr) : undefined;
  } catch {
    return undefined;
  }
}

/** The kind's sign-in command; DeepSeek Harness has none and is read from its home before this is asked. */
function statusArgs(kind: (typeof CLI_KINDS)[number]): readonly string[] {
  return KIND_TRAITS[kind].cli.statusArgs ?? [];
}

/**
 * `claude auth status` prints JSON with `loggedIn`; `codex login status` and `agy models` exit 0 when
 * signed in. A command that failed for the network (`agy models` asks Google) says nothing of the sign-in.
 */
export function readStatus(kind: RuntimeSpec["kind"], code: number | null, stdout: string, stderr: string): Pick<ProbeResult, "signedIn" | "detail" | "probeOffline"> {
  const status = saidStatus(kind, code, stdout, stderr);
  if (status.signedIn || stdout.includes('"loggedIn"') || classifyFailure(`${stdout}\n${stderr}`).kind !== "transport") return status;
  return { probeOffline: true, ...(status.detail ? { detail: status.detail } : {}) };
}

function saidStatus(kind: RuntimeSpec["kind"], code: number | null, stdout: string, stderr: string): { signedIn: boolean; detail?: string } {
  const line = (stdout.trim() || stderr.trim()).split("\n")[0]?.slice(0, 200);
  if (kind === "claude-code") {
    try {
      const j = JSON.parse(stdout) as { loggedIn?: unknown };
      return j.loggedIn === true ? { signedIn: true } : { signedIn: false, detail: "claude auth status: not logged in" };
    } catch {
      return code === 0 ? { signedIn: true } : { signedIn: false, ...(line ? { detail: line } : {}) };
    }
  }
  if (kind === "agy-cli") {
    if (code === 0) return { signedIn: true };
    const detail = `${stdout}\n${stderr}`
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !/^Fetching available models\b/i.test(l))[0]
      ?.slice(0, 200);
    return { signedIn: false, ...(detail ? { detail } : line ? { detail: line } : {}) };
  }
  return code === 0 ? { signedIn: true } : { signedIn: false, ...(line ? { detail: line } : {}) };
}

function dshSignedIn(home: string | undefined, provider: string | undefined, env: Record<string, string | undefined>): ProbeResult {
  const dir = home?.trim() || join(homedir(), ".dsh");
  if (provider === "deepseek-account") {
    const ok = existsSync(join(dir, ".credentials.yaml"));
    return { installed: true, signedIn: ok, ...(ok ? {} : { detail: "no signed-in account in the harness home" }) };
  }
  let key = Boolean(env.DEEPSEEK_API_KEY?.trim());
  try {
    key ||= /^DEEPSEEK_API_KEY=\S/m.test(readFileSync(join(dir, ".env"), "utf8"));
  } catch {
    /* no .env */
  }
  return { installed: true, signedIn: key, ...(key ? {} : { detail: "no DEEPSEEK_API_KEY in the harness home" }) };
}

const quote = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;

/** The marker lines a remote probe prints before the status command's own output. */
const VERSION_MARK = "@@space-version:";
/** Printed after it where the CLI is set up to answer without its own sign-in. */
const OWN_ACCESS_MARK = "@@space-own-access";

/** Over ssh, through the login shell as the adapters do; exit 127 means the CLI is missing. */
async function probeRemote(spawn: Spawn, host: string, spec: RuntimeSpec, bin: string[]): Promise<ProbeResult> {
  if (spec.kind === "anthropic-api") return { installed: true, signedIn: true };
  if (spec.kind === "acp") return { installed: false, detail: "an ACP agent runs on this machine only" };
  if (spec.kind === "space-harness") return { installed: false, detail: "the Space harness runs on this machine only" };
  const cmd = bin.map(quote).join(" ");
  // One round trip: is it there, its version, then whether it is signed in.
  const check = `command -v ${quote(bin[0]!)} >/dev/null 2>&1 || exit 127; printf '%s%s\\n' ${quote(VERSION_MARK)} "$(${cmd} --version 2>/dev/null | head -n 1)"; `;
  let script: string;
  if (spec.kind === "deepseek-harness") {
    const dir = spec.home ? quote(spec.home) : '"${DSH_HOME:-$HOME/.dsh}"';
    script = check + (spec.provider === "deepseek-account" ? `test -s ${dir}/.credentials.yaml` : `grep -qs '^DEEPSEEK_API_KEY=.' ${dir}/.env`);
  } else {
    const own = ownAccessScript(spec.kind);
    script = check + (own ? `${own} && echo ${quote(OWN_ACCESS_MARK)}; ` : "") + `${cmd} ${statusArgs(spec.kind).join(" ")}`;
  }
  const r = await spawn(["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=15", host, `bash -lc ${quote(script)}`], { timeoutMs: PROBE_TIMEOUT_MS });
  if (r.timedOut) return timedOut(`ssh ${host}`);
  if (r.code === 255) return { reachable: false, detail: `ssh ${host}: ${(r.stderr.trim().split("\n").pop() ?? "").slice(0, 160)}` };
  if (r.code === 127) return { installed: false, detail: `${bin[0]} is not on ${host}'s login PATH` };
  const { version, rest: said } = splitVersion(r.stdout);
  const own = said.split("\n").includes(OWN_ACCESS_MARK);
  const rest = own ? said.replace(`${OWN_ACCESS_MARK}\n`, "") : said;
  const v = version ? { version } : {};
  if (spec.kind === "deepseek-harness") return { installed: true, ...v, signedIn: r.code === 0, ...(r.code === 0 ? {} : { detail: "no DeepSeek key or account on that machine" }) };
  const status = readStatus(spec.kind, r.code, rest, r.stderr);
  return { installed: true, ...v, ...(own && status.signedIn === false ? OWN_ACCESS : status) };
}

/** The version marker line out of a remote probe's output, and the rest for the status reader. */
export function splitVersion(stdout: string): { version?: string; rest: string } {
  const lines = stdout.split("\n");
  const i = lines.findIndex((l) => l.startsWith(VERSION_MARK));
  if (i < 0) return { rest: stdout };
  const version = readVersion(lines[i]!.slice(VERSION_MARK.length));
  lines.splice(i, 1);
  return { ...(version ? { version } : {}), rest: lines.join("\n") };
}
