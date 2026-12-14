import { stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { hostShell, whichUsable } from "./host-tools.ts";
import { portOf } from "./port.ts";
import type { Workspace } from "./workspace.ts";

/**
 * Apps a space comes with. A manifest's per-machine `url` override is in
 * router/app-url.ts.
 *
 * Default apps are cloned into `apps/` by `init` when their directory is
 * absent, and their own `deploy/install.sh` is run by `install-defaults`
 * once ai-space is up (`deploy/install.sh` does both, in that order, so the
 * app's `space.env` exists before its service starts), so a fresh space has
 * something on its panel before the operator writes a line.
 * `SPACE_DEFAULT_APPS` in the workspace `.env` (or the environment) replaces
 * the list: `none` installs nothing, otherwise a comma-separated list of
 * clone URLs, each optionally `name=url`. An app that was uninstalled is not
 * brought back: cloning happens only when the directory is absent.

 */

export type DefaultApp = { name: string; repo: string };

export const DEFAULT_APPS: DefaultApp[] = [{ name: "ai-usage", repo: "https://github.com/ericz-lab/ai-usage.git" }];

const NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export function parseDefaultApps(env: Record<string, string | undefined>): DefaultApp[] {
  const raw = env.SPACE_DEFAULT_APPS;
  if (raw === undefined) return DEFAULT_APPS;
  const text = raw.trim();
  if (!text || ["none", "off", "0", "false"].includes(text.toLowerCase())) return [];
  const out: DefaultApp[] = [];
  for (const part of text.split(",")) {
    const p = part.trim();
    if (!p) continue;
    const eq = p.indexOf("=");
    const repo = (eq > 0 ? p.slice(eq + 1) : p).trim();
    const name = (eq > 0 ? p.slice(0, eq) : basename(repo).replace(/\.git$/, "")).trim().toLowerCase();
    if (!NAME_RE.test(name)) throw new Error(`SPACE_DEFAULT_APPS: "${name}" is not an app name (lowercase letters, digits, . _ -)`);
    if (!/^(https?:\/\/|git@|ssh:\/\/|\/)/.test(repo)) throw new Error(`SPACE_DEFAULT_APPS: "${repo}" is not a clone URL`);
    out.push({ name, repo });
  }
  return out;
}

/**
 * What `init` writes after the template into the `.env` it creates, and only then: a workspace
 * whose `.env` already exists is never rewritten, so an existing space keeps every default it had.
 *
 * - `SPACE_DEFAULT_APPS=none`: a new space clones nothing with git; its apps come from the app
 *   catalog (the panel's first-use card), installed as packages (docs/app-catalog.md). A value
 *   given in the environment at that first `init` is written instead, so it outlives the run.
 * - `SPACE_PACKAGE_PORT`: the loopback gateway packaged apps open through (docs/app-packages.md),
 *   without which every catalog app answers 503. Picked once, then kept: an app's origin, and so
 *   its browser storage, is tied to it.
 * - `SPACE_MODEL_DEFAULT`, when the starting `runtimes.yaml` has no Claude Code: its built-in
 *   `sonnet` names a Claude model, so it names the default runtime's tier instead. Chat needs
 *   nothing: a bare default there applies to Claude only (docs/runtimes.md).
 */
export function newWorkspaceEnv(env: Record<string, string | undefined>, opts: { packagePort: number; modelDefault?: string }): string {
  const lines = [
    "",
    "# Written by init for this new workspace (docs/install.md#a-new-workspace).",
    "# Apps come from the app catalog; none is cloned with git. A list of clone URLs here brings that back.",
    `SPACE_DEFAULT_APPS=${env.SPACE_DEFAULT_APPS?.trim() || "none"}`,
    "# The loopback server packaged apps open through; keep it stable, an app's browser storage belongs to its origin.",
    `SPACE_PACKAGE_PORT=${opts.packagePort}`,
  ];
  if (opts.modelDefault) lines.push("# The model when a request names none: runtimes.yaml has no Claude Code runtime.", `SPACE_MODEL_DEFAULT=${opts.modelDefault}`);
  return lines.join("\n") + "\n";
}

/**
 * The package gateway's port for a new workspace: `SPACE_PACKAGE_PORT` from the environment, else
 * two above the panel's (8702 next to 8700), else any free one.
 */
export function newPackagePort(env: Record<string, string | undefined>, free: (port: number) => boolean, any: () => number): number {
  const given = Number(env.SPACE_PACKAGE_PORT?.trim());
  if (Number.isInteger(given) && given >= 1 && given <= 65535) return given;
  const next = portOf(env) + 2;
  return next >= 1 && next <= 65535 && free(next) ? next : any();
}

export type InstallReport = { name: string; status: "present" | "cloned" | "installed" | "absent" | "no-installer" | "failed"; detail?: string };

export type InstallOptions = {
  /** Run a command in a directory; resolves to the exit code and the last lines of output. */
  run?: (cmd: string[], cwd: string, env?: Record<string, string>) => Promise<{ code: number; output: string }>;
  log?: (line: string) => void;
  /**
   * Who runs the services here (SPACE_SUPERVISOR), handed to each installer. Under `space` the space
   * already wrote the app's unit at boot; the installer only installs dependencies (docs/supervision.md).
   */
  supervisor?: "space" | "operator";
};

const lastLine = (output: string, fallback: string) => output.trim().split("\n").at(-1) || fallback;

/** Clone every missing default app; failures are reported, never thrown. */
export async function cloneDefaultApps(ws: Workspace, apps: DefaultApp[], opts: InstallOptions = {}): Promise<InstallReport[]> {
  const run = opts.run ?? runCommand;
  const log = opts.log ?? (() => {});
  const reports: InstallReport[] = [];
  // A Mac without the Command Line Tools has only a stub of git, which would open an install dialog.
  const noGit = !opts.run && !whichUsable("git");
  for (const app of apps) {
    const dir = join(ws.apps, app.name);
    if (await exists(dir)) {
      reports.push({ name: app.name, status: "present" });
      continue;
    }
    if (noGit) {
      reports.push({ name: app.name, status: "failed", detail: "git clone: git is not installed" });
      continue;
    }
    log(`cloning ${app.repo} into ${dir}`);
    const clone = await run(["git", "clone", "--quiet", app.repo, dir], ws.apps);
    if (clone.code !== 0) reports.push({ name: app.name, status: "failed", detail: `git clone: ${lastLine(clone.output, `exit ${clone.code}`)}` });
    else reports.push({ name: app.name, status: "cloned" });
  }
  return reports;
}

/** Run `deploy/install.sh` of every default app that is present and ships one; idempotent by the apps' contract. */
export async function installDefaultApps(ws: Workspace, apps: DefaultApp[], opts: InstallOptions = {}): Promise<InstallReport[]> {
  const run = opts.run ?? runCommand;
  const log = opts.log ?? (() => {});
  const reports: InstallReport[] = [];
  for (const app of apps) {
    const dir = join(ws.apps, app.name);
    if (!(await exists(dir))) {
      reports.push({ name: app.name, status: "absent" });
      continue;
    }
    const installer = join(dir, "deploy", "install.sh");
    if (!(await exists(installer))) {
      reports.push({ name: app.name, status: "no-installer" });
      continue;
    }
    log(`running ${installer}`);
    const inst = await run([hostShell("bash"), installer], dir, { SPACE_SUPERVISOR: opts.supervisor ?? "operator" });
    if (inst.code !== 0) reports.push({ name: app.name, status: "failed", detail: `deploy/install.sh: ${lastLine(inst.output, `exit ${inst.code}`)}` });
    else reports.push({ name: app.name, status: "installed", detail: lastLine(inst.output, "") || undefined });
  }
  return reports;
}

export function describeInstalls(reports: InstallReport[]): string {
  if (!reports.length) return "none";
  return reports.map((r) => `${r.name} ${r.status}${r.detail ? ` (${r.detail})` : ""}`).join(", ");
}

async function runCommand(cmd: string[], cwd: string, env: Record<string, string> = {}): Promise<{ code: number; output: string }> {
  const proc = Bun.spawn(cmd, { cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe", env: { ...process.env, ...env } });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { code, output: (err + out).slice(-2000) };
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}
