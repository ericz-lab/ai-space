/**
 * The first launch (no saved Space), as the Mac client's (`FirstLaunch.swift`, docs/macos-desktop.md
 * #connections-and-first-launch) and core's rules (desktop/linux/src/core/first-launch.ts): look for
 * the AI Space on this computer (`SPACE_PORT` of `$SPACE_HOME/.env` or `~/.ai-space/.env`, then 8700;
 * `GET /api/space` must say `product: "ai-space"`), and when there is none run the release's own
 * one-command installer (src/shared/install.ts per system) behind one progress bar, then wait for
 * the Space it started. The look saves nothing; the caller saves what was found. No Electron here.
 */
import { spawn } from "node:child_process";
import { copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { candidatePorts, findLocalSpace, InstallProgress, installLocalSpace, installStageOf, type InstallOutcome, workspaceEnvFile } from "../../../linux/src/core/first-launch.ts";
import { installCommand, installerSource, installPath, scriptName, scriptProblem } from "../shared/install.ts";
import type { Platform } from "../shared/platform.ts";
import type { FirstLaunchView } from "../shared/state.ts";

export type FirstLaunchOptions = {
  platform: Platform;
  home: string;
  env: Record<string, string | undefined>;
  /** Ports to ask instead of the workspace's (a development run must not ask this machine's real Space). */
  ports?: number[];
  onState: (v: FirstLaunchView) => void;
  /** A Space was found or installed here: save it and show it. */
  onFound: (url: string) => Promise<void> | void;
  log?: (line: string) => void;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
};

/** `GET <url>` with a 2-second limit, as the Mac's LocalSpace asks. */
export async function probe(url: string): Promise<{ status: number; body: string }> {
  const r = await fetch(url, { signal: AbortSignal.timeout(2000), redirect: "manual" });
  return { status: r.status, body: await r.text() };
}

export class FirstLaunch {
  state: FirstLaunchView = { phase: "looking" };
  private busy = false;
  constructor(private readonly o: FirstLaunchOptions) {}

  private set(v: FirstLaunchView): void {
    this.state = v;
    this.o.onState(v);
  }

  async ports(): Promise<number[]> {
    if (this.o.ports) return this.o.ports;
    const env = await readFile(workspaceEnvFile(this.o.home, this.o.env.SPACE_HOME), "utf8").catch(() => undefined);
    return candidatePorts(env);
  }

  async find(): Promise<string | undefined> {
    return findLocalSpace(await this.ports(), probe);
  }

  /** The look the welcome screen makes when it shows: what a click on Connect to Local will do. */
  async look(): Promise<void> {
    if (this.busy) return;
    this.set({ phase: "looking" });
    const found = await this.find();
    if (!this.busy) this.set({ phase: "choose", found: !!found });
  }

  /** Connect to Local AI Space: look again; connect to it, or install it first. */
  async connectLocal(): Promise<InstallOutcome> {
    if (this.busy) return { ok: false, reason: "failed", tail: ["busy"] };
    this.busy = true;
    try {
      this.set({ phase: "connecting" });
      const found = await this.find();
      if (found) {
        await this.o.onFound(found);
        return { ok: true, url: found };
      }
      const outcome = await this.install();
      if (outcome.ok) await this.o.onFound(outcome.url);
      else this.set({ phase: "failed", reason: outcome.reason, ...(outcome.code !== undefined ? { code: outcome.code } : {}), tail: outcome.tail });
      return outcome;
    } finally {
      this.busy = false;
    }
  }

  private async install(): Promise<InstallOutcome> {
    const now = this.o.now ?? Date.now;
    const progress = new InstallProgress(now());
    let starting = false;
    const show = () => this.set({ phase: "installing", progress: progress.value(now()), starting });
    show();
    const timer = setInterval(show, 250);
    const platform = this.o.platform;
    let dir: string | undefined;
    try {
      return await installLocalSpace({
        downloadBase: this.o.env.AI_SPACE_DOWNLOAD ?? null,
        download: async () => {
          const source = installerSource(platform, this.o.env.AI_SPACE_DOWNLOAD);
          dir = await mkdtemp(join(tmpdir(), "ai-space-install-"));
          const file = join(dir, scriptName(platform));
          if (/^https?:\/\//i.test(source)) {
            const r = await fetch(source, { signal: AbortSignal.timeout(60_000) });
            const text = await r.text();
            const problem = scriptProblem(platform, r.status, text);
            if (problem) throw new Error(`${source}: ${problem}`);
            await writeFile(file, text, { mode: 0o700 });
          } else {
            await copyFile(source.startsWith("file:") ? fileURLToPath(source) : source, file);
            const problem = scriptProblem(platform, 200, await readFile(file, "utf8"));
            if (problem) throw new Error(`${source}: ${problem}`);
          }
          return file;
        },
        run: (_argv, extra, onLine) =>
          new Promise((resolve) => {
            const [cmd, ...args] = installCommand(platform, join(dir!, scriptName(platform)), this.o.env.SystemRoot);
            const env = { ...this.o.env, ...extra, ...(installPath(platform, this.o.env.PATH) ? { PATH: installPath(platform, this.o.env.PATH) } : {}) };
            const child = spawn(cmd!, args, { env: env as NodeJS.ProcessEnv, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
            let rest = "";
            const feed = (chunk: Buffer) => {
              const lines = (rest + chunk.toString("utf8")).split(/\r?\n/);
              rest = lines.pop() ?? "";
              for (const l of lines) onLine(l);
            };
            child.stdout.on("data", feed);
            child.stderr.on("data", feed);
            child.on("error", (e) => {
              onLine(e.message);
              resolve(-1);
            });
            child.on("close", (code) => {
              if (rest) onLine(rest);
              resolve(code ?? -1);
            });
          }),
        cleanup: () => {
          if (dir) void rm(dir, { recursive: true, force: true });
        },
        find: () => this.find(),
        clock: { now, sleep: this.o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))) },
        onLine: (line) => {
          if (installStageOf(line)) this.o.log?.(`installer: ${line.slice(0, 120)}`);
          progress.read(line, now());
        },
        onStarting: () => {
          starting = true;
          progress.enter("starting", now());
          show();
        },
      });
    } finally {
      clearInterval(timer);
    }
  }
}
