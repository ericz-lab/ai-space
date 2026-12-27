import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isOperator } from "../auth/caller.ts";
import { bodyFields } from "../decode.ts";
import { isVendorPage, lastWords, personsEnv } from "./cli-run.ts";
import { kindTraits } from "./kinds.ts";
import { spawnCollect } from "./process.ts";
import type { RuntimeKind } from "./types.ts";

/**
 * Installing an agent CLI from the panel (docs/runtimes.md#installing): the vendor's own installer, fetched
 * from the vendor and run as the person ai-space runs as, into their home. Only when someone pressed the
 * button for it: nothing is installed at boot, by a turn or by an app.
 *
 *   GET    /api/model/install         { installs: CliInstall[] }
 *   POST   /api/model/install {kind}  start one; one of that kind that still runs goes on
 *   DELETE /api/model/install {kind}  stop it
 *
 * All of them the Space's manager's. The installer's address is `KIND_TRAITS`': nothing of it comes from a request.
 */

/** Why an install did not go through, as far as it can be told apart; `other` comes with the installer's own words. */
export type InstallProblem = "network" | "region" | "disk" | "permission" | "damaged" | "needs-curl" | "memory" | "unsupported" | "timeout" | "other";

export type CliInstall = {
  kind: RuntimeKind;
  /** `checking`: installed, and ai-space is looking for it. */
  state: "downloading" | "installing" | "checking" | "done" | "failed";
  problem?: InstallProblem;
  said?: string;
};

export type CliInstallOptions = {
  /** Whether the CLI is on this machine, as the probes know it; undefined before the first one. */
  installed: (kind: RuntimeKind) => boolean | undefined;
  /** An installer ended well: look again, before the page is told. */
  onInstalled: () => Promise<void>;
  env?: Record<string, string | undefined>;
  home?: string;
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
  platform?: string;
  timeoutMs?: number;
};

/** The CLIs are some 200 MB each. */
const TIMEOUT_MS = 20 * 60_000;
const FETCH_MS = 30_000;
const SCRIPT_MAX = 1_000_000;

type Entry = { install: CliInstall; stop: AbortController; text: string };

export class CliInstalls {
  private readonly entries = new Map<RuntimeKind, Entry>();

  constructor(private readonly opts: CliInstallOptions) {}

  list(): CliInstall[] {
    return [...this.entries.values()].map((e) => ({ ...e.install }));
  }

  /** Undefined unless the kind has an installer and its CLI is known to be missing. */
  start(kind: RuntimeKind): CliInstall | undefined {
    const from = kindTraits(kind)?.cli?.installer;
    if (!from || this.opts.installed(kind) !== false) return undefined;
    const now = this.entries.get(kind);
    if (now && now.install.state !== "failed" && now.install.state !== "done") return { ...now.install };
    const entry: Entry = { install: { kind, state: "downloading" }, stop: new AbortController(), text: "" };
    this.entries.set(kind, entry);
    void this.run(entry, (this.opts.platform ?? process.platform) === "win32" ? { url: from.ps1 } : { url: from.sh, shell: from.shell });
    return { ...entry.install };
  }

  cancel(kind: RuntimeKind): void {
    this.entries.get(kind)?.stop.abort();
    this.entries.delete(kind);
  }

  close(): void {
    for (const kind of [...this.entries.keys()]) this.cancel(kind);
  }

  private async run(entry: Entry, from: { url: string; shell?: string }): Promise<void> {
    const { install, stop } = entry;
    const { home, env } = personsEnv(this.opts.env ?? process.env, this.opts.home);
    const fail = (problem: InstallProblem, said?: string) => void Object.assign(install, { state: "failed", problem, ...(said ? { said } : {}) });
    let dir: string | undefined;
    try {
      const script = await this.fetched(from.url, stop.signal);
      if (typeof script !== "string") return fail(script.problem);
      dir = await mkdtemp(join(tmpdir(), "space-install-"));
      const file = join(dir, from.shell ? "install.sh" : "install.ps1");
      await writeFile(file, script, { mode: 0o600 });
      const r = await spawnCollect(from.shell ? [from.shell, file] : ["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", file], {
        cwd: home,
        // Codex's installer asks nothing and starts nothing with this; Claude Code's has no questions.
        env: { ...env, CODEX_NON_INTERACTIVE: "1" },
        signal: stop.signal,
        timeoutMs: this.opts.timeoutMs ?? TIMEOUT_MS,
        onOutput: (text) => {
          entry.text = (entry.text + Bun.stripANSI(text)).slice(-16_384);
          if (/setting up claude code|installing standalone/i.test(entry.text)) install.state = "installing";
        },
      });
      if (r.aborted) return;
      if (r.timedOut) return fail("timeout");
      if (r.code !== 0) {
        const problem = problemOf(entry.text);
        return fail(problem, problem === "other" ? lastWords(entry.text) : undefined);
      }
      install.state = "checking";
      await this.opts.onInstalled().catch(() => {});
      if (this.opts.installed(install.kind)) install.state = "done";
      else fail("other", lastWords(entry.text));
    } catch (e) {
      if (!stop.signal.aborted) fail(problemOf((e as Error).message), lastWords((e as Error).message));
    } finally {
      if (dir) await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }

  /** The vendor's installer, or why there is none: a page in its place is how a region that is not served shows. */
  private async fetched(url: string, stop: AbortSignal): Promise<string | { problem: InstallProblem }> {
    let r: Response;
    let text: string;
    try {
      r = await (this.opts.fetch ?? fetch)(url, { signal: AbortSignal.any([stop, AbortSignal.timeout(FETCH_MS)]) });
      text = await r.text();
    } catch {
      return { problem: "network" };
    }
    if (r.status === 403 || r.status === 451) return { problem: "region" };
    if (!r.ok) return { problem: "network" };
    if ((r.url && !isVendorPage(r.url)) || /^\s*</.test(text) || text.length > SCRIPT_MAX || !text.trim()) return { problem: "region" };
    return text;
  }
}

function problemOf(text: string): InstallProblem {
  if (/no space left|ENOSPC|disk quota exceeded/i.test(text)) return "disk";
  if (/permission denied|EACCES|EPERM|operation not permitted|read-only file system/i.test(text)) return "permission";
  if (/not available in your (?:region|country)|supported-countries|error: 403|error: 451/i.test(text)) return "region";
  if (/curl or wget (?:is|are) required|either curl or wget/i.test(text)) return "needs-curl";
  if (/checksum|digest/i.test(text)) return "damaged";
  if (/ran out of memory|exit code 137/i.test(text)) return "memory";
  if (/unsupported (?:architecture|operating system|platform)|not found in manifest|32-bit/i.test(text)) return "unsupported";
  if (/curl: \(\d+\)|could not resolve|download failed|failed to (?:get|download)|timed out|ECONN|ENOTFOUND|network/i.test(text)) return "network";
  return "other";
}

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } });

export function createCliInstallRoutes(opts: { installs: CliInstalls; token: string }) {
  const { installs } = opts;
  const manager = (h: (kind: RuntimeKind) => Response) => async (req: Request) => {
    if (!isOperator(req, opts.token)) return json({ ok: false, error: "unauthorized" }, 401);
    const kind = (await bodyFields(req))?.kind;
    if (typeof kind !== "string" || !kindTraits(kind)?.cli?.installer) return json({ ok: false, error: "kind must be one that has an installer" }, 400);
    return h(kind as RuntimeKind);
  };
  return {
    "/api/model/install": {
      GET: (req: Request) => (isOperator(req, opts.token) ? json({ ok: true, installs: installs.list() }) : json({ ok: false, error: "unauthorized" }, 401)),
      POST: manager((kind) => {
        const install = installs.start(kind);
        return install ? json({ ok: true, install }) : json({ ok: false, error: "it is on this machine already, or was not looked for yet; check again" }, 409);
      }),
      DELETE: manager((kind) => {
        installs.cancel(kind);
        return json({ ok: true });
      }),
    },
  };
}
