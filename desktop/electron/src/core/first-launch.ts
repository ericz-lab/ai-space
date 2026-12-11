/**
 * The rules of AI Space Desktop's Space on this computer: two entries at the first launch, the AI
 * Space on this computer or one on another machine. The first connects straight to the one found
 * here; with none it installs the Server the client carries (its payload, src/main/local-space.ts)
 * behind a single progress bar (`InstallProgress`). Who may manage the Server here is decided by
 * its unit (`classifyLocal`). Everything here is text and pure rules; src/main/local-space.ts runs
 * the programs and src/main/first-launch.ts drives the first launch.
 */

/** The port a standard installation listens on (docs/release.md#the-background-service). */
export const STANDARD_PORT = 8700;

/** How long the service gets to answer after its installer ended, and how often it is asked. */
export const START_TIMEOUT_MS = 30_000;
export const START_EVERY_MS = 1_000;

/** The workspace's `.env`: under `SPACE_HOME` when that is set, else `~/.ai-space`. */
export function workspaceEnvFile(home: string, spaceHome?: string | null): string {
  const dir = (spaceHome?.trim() || `${home.replace(/\/+$/, "")}/.ai-space`).replace(/\/+$/, "");
  return `${dir}/.env`;
}

/** The workspace `.env` as a map, read as the service reads it (src/space/workspace.ts `readWorkspaceEnv`). */
export function parseEnvText(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim().replace(/^export\s+/, "");
    let value = line.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
    out[key] = value;
  }
  return out;
}

/** `SPACE_PORT` of a workspace `.env`, when it names a port. */
export function portFromEnv(text: string): number | undefined {
  const raw = parseEnvText(text).SPACE_PORT?.trim() ?? "";
  if (!/^\d{1,5}$/.test(raw)) return undefined;
  const port = Number(raw);
  return port >= 1 && port <= 65535 ? port : undefined;
}

/** The ports to ask, in order: the workspace's own, then the standard one. */
export function candidatePorts(envText?: string): number[] {
  const own = envText === undefined ? undefined : portFromEnv(envText);
  return own === undefined || own === STANDARD_PORT ? [STANDARD_PORT] : [own, STANDARD_PORT];
}

/** The address a Space on this computer is saved under (`LOCAL_DEFAULT_URL` for the standard port). */
export const localSpaceUrl = (port: number) => `http://127.0.0.1:${port}/`;

/**
 * Whether an answer to `GET /api/space` is an AI Space's: JSON that says `product: "ai-space"`.
 * Nothing more is asked here: a Space this client is too old for is still the Space on this
 * computer, and the window then says so (`classifyIdentity`) instead of offering to install one.
 */
export function answersAsSpace(status: number, body: string): boolean {
  if (status < 200 || status >= 300) return false;
  try {
    const id = JSON.parse(body) as { product?: unknown } | null;
    return typeof id === "object" && id !== null && id.product === "ai-space";
  } catch {
    return false;
  }
}

/** `GET <url>` with a short timeout; throws when nothing answered. */
export type Probe = (url: string) => Promise<{ status: number; body: string }>;

/** The first candidate port an AI Space answers on, as its address. */
export async function findLocalSpace(ports: readonly number[], probe: Probe): Promise<string | undefined> {
  for (const port of ports) {
    const url = localSpaceUrl(port);
    try {
      const r = await probe(`${url}api/space`);
      if (answersAsSpace(r.status, r.body)) return url;
    } catch {
      // Nothing listens there, or it did not answer in time.
    }
  }
  return undefined;
}

export type Clock = { now: () => number; sleep: (ms: number) => Promise<void> };

/** Looks again until a Space answers or the time is up (a service just installed takes a moment to start). */
export async function waitForLocalSpace(find: () => Promise<string | undefined>, clock: Clock, timeoutMs = START_TIMEOUT_MS, everyMs = START_EVERY_MS): Promise<string | undefined> {
  const until = clock.now() + timeoutMs;
  for (;;) {
    const url = await find();
    if (url) return url;
    if (clock.now() + everyMs > until) return undefined;
    await clock.sleep(everyMs);
  }
}

/** What the installer's environment gets on top of the app's own: the app shows the Space itself, so no browser. */
export const INSTALLER_ENV: Record<string, string> = { AI_SPACE_NO_OPEN: "1" };

/** The last lines of the installer's output, without the empty ones at its end. */
export function outputTail(lines: readonly string[], count = 12): string[] {
  let end = lines.length;
  while (end > 0 && !lines[end - 1]!.trim()) end--;
  return lines.slice(Math.max(0, end - count), end);
}

/**
 * How an installation ended. `payload`: this copy of the client carries no Server, or one that
 * does not match its payload.json, so nothing was run; `failed`: the installer ended with a code
 * other than 0 (-1 when a signal ended it or it could not start); `silent`: it ended well but no
 * Space answered in time.
 */
export type InstallOutcome = { ok: true; url: string } | { ok: false; reason: "payload" | "failed" | "silent"; code?: number; tail: string[] };

/** Numeric comparison of `major.minor.patch`, anything after the numbers ignored: src/cli/service.ts `newer`. */
export function newer(a: string, b: string): boolean {
  const n = (v: string) => v.replace(/^v/, "").split(/[.+-]/).slice(0, 3).map((x) => Number(x) || 0);
  const [x, y] = [n(a), n(b)];
  for (let i = 0; i < 3; i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) > (y[i] ?? 0);
  return false;
}

/** Whether the client's payload should replace the installed release: a higher version, or the same version built from another commit. Never a downgrade. */
export function payloadIsNewer(payload: { version: string; commit: string }, installed: { version: string; commit: string }): boolean {
  if (newer(payload.version, installed.version)) return true;
  if (newer(installed.version, payload.version)) return false;
  return payload.version.replace(/^v/, "") === installed.version.replace(/^v/, "") && payload.commit !== installed.commit;
}

/** What `space service info --json` says (src/space/service.ts `ServiceInfo`), as far as the client reads it. */
export type ServiceInfo = {
  installed: boolean;
  running: boolean;
  root?: string;
  source?: "release" | "checkout" | "unknown";
  prefix?: string;
  release?: { version: string; commit: string };
  workspace: string;
  port: number;
  logs: string;
  file?: string;
};

/** The answer of `space service info --json`, checked; undefined when it is not one. */
export function parseServiceInfo(stdout: string): ServiceInfo | undefined {
  const start = stdout.indexOf("{");
  if (start < 0) return undefined;
  try {
    const v = JSON.parse(stdout.slice(start)) as Partial<ServiceInfo> & { ok?: unknown };
    if (v.ok !== true || typeof v.installed !== "boolean" || typeof v.workspace !== "string") return undefined;
    return {
      installed: v.installed,
      running: v.running === true,
      ...(typeof v.root === "string" ? { root: v.root } : {}),
      ...(v.source === "release" || v.source === "checkout" || v.source === "unknown" ? { source: v.source } : {}),
      ...(typeof v.prefix === "string" ? { prefix: v.prefix } : {}),
      ...(v.release && typeof v.release.version === "string" && typeof v.release.commit === "string" ? { release: { version: v.release.version, commit: v.release.commit } } : {}),
      workspace: v.workspace,
      port: typeof v.port === "number" ? v.port : STANDARD_PORT,
      logs: typeof v.logs === "string" ? v.logs : "",
      ...(typeof v.file === "string" ? { file: v.file } : {}),
    };
  } catch {
    return undefined;
  }
}

/**
 * Who has the Space on this computer, decided by the installed unit and never by a folder existing
 * (docs/electron-desktop.md#this-computers-space):
 *
 *   none      no unit, and nothing answers on the port        the client may install from its bundle
 *   managed   the unit runs <prefix>/current of a release     the client starts, stops, upgrades it
 *   source    the unit runs a source checkout                 connect only, even when it is stopped
 *   foreign   something answers, but there is no unit         connect only
 *   unknown   a unit whose code is neither, or no way to ask  connect only
 *
 * `info` is undefined when no `space` could be asked; then only an answer on the port says anything,
 * and with a payload to ask from that never happens, so an unasked computer with a bundle is
 * `unknown`, never `none`.
 */
export type LocalKind = "none" | "managed" | "source" | "foreign" | "unknown";

export function classifyLocal(info: ServiceInfo | undefined, answering: boolean, asked: boolean): LocalKind {
  if (info?.installed) return info.source === "release" && info.prefix ? "managed" : info.source === "checkout" ? "source" : "unknown";
  if (answering) return "foreign";
  if (!info && asked) return "unknown";
  return "none";
}

/**
 * The one progress bar shown while AI Space is installed from the client's bundle
 * (docs/electron-desktop.md#the-install-progress-bar). The installer prints no percentages, so the
 * bar moves by the steps: the client unpacking the archive, then the lines release/install.sh and
 * deploy/install.sh (or install.ps1) print. In a step it goes in a straight line, from where it stood
 * when the step began toward the step's ceiling, over the step's usual length; only a step that runs
 * over slows down near its ceiling, so a long step never looks stuck. A step that ends early makes no
 * jump: the next one starts where the bar is and goes a little faster.
 *
 * The bar is a function of the clock alone (`value(now)`): how often it is read changes nothing.
 */
export type InstallStage = "unpacking" | "placing" | "apps" | "starting";

/**
 * In order: the ceiling the bar heads for in each step and the step's usual length in seconds. In its
 * usual length a step covers 0.8 of the way to its ceiling; the ceilings are set (`ceilings`) so that
 * the bar then stands at 0.95 times the share of the usual lengths gone by: steps that take their
 * usual length move it at one pace, to 95 % when the Space is about to answer.
 */
const LENGTHS: readonly { stage: InstallStage; seconds: number }[] = [
  { stage: "unpacking", seconds: 2 },
  { stage: "placing", seconds: 12 },
  { stage: "apps", seconds: 5 },
  { stage: "starting", seconds: 4 },
];

/** Each step's ceiling from the usual lengths, by the rule above. */
export function ceilings(lengths: readonly { seconds: number }[]): number[] {
  const total = lengths.reduce((a, s) => a + s.seconds, 0);
  let gone = 0;
  let from = 0;
  return lengths.map((s) => {
    gone += s.seconds;
    const at = (0.95 * gone) / total;
    const to = from + (at - from) / 0.8;
    from = at;
    return to;
  });
}

export const INSTALL_STAGES: readonly { stage: InstallStage; to: number; seconds: number }[] = LENGTHS.map((s, i) => ({ ...s, to: ceilings(LENGTHS)[i]! }));

/**
 * How far toward its ceiling the bar is after `x` times a step's usual length: a straight line to
 * 0.8 at the usual length, then easing toward 1 without reaching it.
 */
export function installAlong(x: number): number {
  return x <= 1 ? 0.8 * Math.max(0, x) : 0.8 + 0.2 * (1 - Math.exp(-4 * (x - 1)));
}

/** The step a line of the installer's output begins, if it begins one. */
export function installStageOf(line: string): InstallStage | undefined {
  const l = line.trim();
  if (l.startsWith("ai-space core: installed")) return "apps";
  if (/^ai-space \S+ \(\S+\) in /.test(l)) return "placing";
  return undefined;
}

export class InstallProgress {
  private index = 0;
  private since: number;
  private from = 0;

  constructor(now: number, stage: InstallStage = "unpacking") {
    this.since = now;
    this.enter(stage, now);
  }

  get stage(): InstallStage {
    return INSTALL_STAGES[this.index]!.stage;
  }

  /** Moves to `stage` when it is a later step, from where the bar stands; an earlier or the same one changes nothing. */
  enter(stage: InstallStage, now: number): void {
    const i = INSTALL_STAGES.findIndex((s) => s.stage === stage);
    if (i <= this.index) return;
    this.from = this.value(now);
    this.index = i;
    this.since = now;
  }

  read(line: string, now: number): void {
    const stage = installStageOf(line);
    if (stage) this.enter(stage, now);
  }

  /** The bar's value, 0 to below 1 (1 only once the Space answers, which is not a step here). */
  value(now: number): number {
    const s = INSTALL_STAGES[this.index]!;
    const elapsed = Math.max(0, now - this.since) / 1000;
    return this.from + Math.max(0, s.to - this.from) * installAlong(elapsed / s.seconds);
  }
}
