import { mkdir } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { RelayRun } from "./relay.ts";
import { claudeInstall, outer, REPO } from "./sandbox.ts";
import type { EngineName, Files, Task, Turn } from "./types.ts";

/** How each engine is started: the same flags and model, a home of its own, nothing of the person's. */

export type Place = { root: string; dir: string; outside: string; home: string; tmp: string; personal: string };
export type Engine = {
  name: EngineName;
  version(): Promise<string>;
  /** The process of one conversation, for `turn` and the ones after it. */
  argv(task: Task, turn: Turn, place: Place, session: string | null): string[];
  env(task: Task, place: Place, relay: RelayRun): Record<string, string>;
  /** Where the person's own files go, by the name the task gives them. */
  personal(path: string): string;
};

/** What both engines are told the model takes, unless the task says less. */
const CONTEXT_TOKENS = 128_000;

export async function makePlace(root: string, engine: Pick<Engine, "name">): Promise<Place> {
  const place = { root, dir: join(root, "work"), outside: join(root, "outside"), home: join(root, "home"), tmp: join(root, "tmp"), personal: join(root, "home", engine.name === "claude" ? ".claude" : ".harness") };
  for (const dir of [place.dir, place.outside, place.tmp, place.personal]) await mkdir(dir, { recursive: true });
  // Its plan mode leaves approvals to a check on Anthropic's servers, which no gateway passes on: every command would be refused. Without it, plan mode asks.
  if (engine.name === "claude") await Bun.write(join(place.personal, "settings.json"), JSON.stringify({ useAutoModeDuringPlan: false }));
  return place;
}

export async function writeFiles(dir: string, files: Files): Promise<void> {
  for (const [path, text] of Object.entries(files)) {
    const full = join(dir, path);
    await mkdir(dirname(full), { recursive: true });
    await Bun.write(full, text);
  }
}

function flags(task: Task, turn: Turn, session: string | null, model: string): string[] {
  const how = turn.process ?? "same";
  return [
    "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--include-partial-messages", "--replay-user-messages", "--permission-prompt-tool", "stdio",
    "--permission-mode", turn.mode ?? task.mode ?? "acceptEdits", "--model", model,
    ...(session && (how === "resume" || how === "fork") ? ["--resume", session, ...(how === "fork" ? ["--fork-session"] : [])] : []),
    ...(task.flags ?? []),
  ];
}

/** Only what a program needs to run: no variable of the person's shell reaches an engine. */
export function baseEnv(place: Pick<Place, "home" | "tmp">): Record<string, string> {
  const id = { GIT_AUTHOR_NAME: "Eval", GIT_AUTHOR_EMAIL: "eval@example.com", GIT_COMMITTER_NAME: "Eval", GIT_COMMITTER_EMAIL: "eval@example.com" };
  return { HOME: place.home, TMPDIR: place.tmp, PATH: [dirname(process.execPath), "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(":"), LANG: "en_US.UTF-8", SHELL: "/bin/bash", TERM: "dumb", USER: "eval", GIT_CONFIG_NOSYSTEM: "1", ...id };
}

const modelEnv = (relay: RelayRun) => ({
  ANTHROPIC_BASE_URL: relay.url, ANTHROPIC_AUTH_TOKEN: relay.token,
  HTTPS_PROXY: relay.proxy, HTTP_PROXY: relay.proxy, NO_PROXY: "127.0.0.1,localhost,::1", no_proxy: "127.0.0.1,localhost,::1",
});

export function claudeEngine(model: string): Engine {
  const install = claudeInstall();
  if (!install) throw new Error("claude is not installed");
  return {
    name: "claude",
    version: async () => (await new Response(Bun.spawn([install.bin, "--version"], { stdout: "pipe", stderr: "ignore" }).stdout).text()).trim(),
    argv(task, turn, place, session) {
      const argv = [install.bin, ...flags(task, turn, session, model)];
      return task.ownSandbox ? argv : outer(argv, place.root, install.readable);
    },
    env: (task, place, relay) => ({
      ...baseEnv(place), ...modelEnv(relay),
      CLAUDE_CONFIG_DIR: place.personal, CLAUDE_CODE_TMPDIR: place.tmp,
      ...Object.fromEntries(["ANTHROPIC_MODEL", "ANTHROPIC_SMALL_FAST_MODEL", "ANTHROPIC_DEFAULT_OPUS_MODEL", "ANTHROPIC_DEFAULT_SONNET_MODEL", "ANTHROPIC_DEFAULT_HAIKU_MODEL", "ANTHROPIC_DEFAULT_FABLE_MODEL", "CLAUDE_CODE_SUBAGENT_MODEL"].map((k) => [k, model])),
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_TELEMETRY: "1", DISABLE_ERROR_REPORTING: "1", DISABLE_AUTOUPDATER: "1", DISABLE_FEEDBACK_COMMAND: "1", DO_NOT_TRACK: "1",
      // Print mode leaves its step list out unless asked (2.1.358); the panel's person sees it in the terminal.
      CLAUDE_CODE_ENABLE_TODO_TOOLS: "1",
      CLAUDE_CODE_MAX_CONTEXT_TOKENS: String(task.contextTokens ?? CONTEXT_TOKENS),
      ...task.env,
    }),
    personal: (path) => (path === "INSTRUCTIONS.md" ? "CLAUDE.md" : path),
  };
}

/** `checkout`: where the harness runs from, this repository unless another one is measured. A copy without git is called by its folder's name. */
export function spaceEngine(model: string, checkout = REPO): Engine {
  return {
    name: "space",
    async version() {
      const git = Bun.spawn(["git", "-C", checkout, "rev-parse", "--short", "HEAD"], { stdout: "pipe", stderr: "ignore" });
      return `space ${(await new Response(git.stdout).text()).trim() || basename(checkout)}`;
    },
    argv(task, turn, place, session) {
      const argv = [process.execPath, join(checkout, "src/index.ts"), "harness", ...flags(task, turn, session, model)];
      // One sandbox cannot be started inside another on macOS, so its commands run in the harness's own; where a mode runs without one, the outer one holds.
      return [task.mode, ...task.turns.map((t) => t.mode)].includes("bypassPermissions") ? outer(argv, place.root, [checkout, join(checkout, "node_modules")]) : argv;
    },
    env: (task, place, relay) => ({
      ...baseEnv(place), ...modelEnv(relay),
      SPACE_HARNESS_HOME: place.personal, SPACE_HOME: join(place.home, ".ai-space"), SPACE_HARNESS_CONTEXT: String(task.contextTokens ?? CONTEXT_TOKENS),
      // The pages stand for the web but are on this machine, which commands reach on macOS and not on Linux.
      ...(task.pages && process.platform === "linux" ? { SPACE_HARNESS_PRIVATE_WEB: "1" } : {}),
      ...task.env,
    }),
    personal: (path) => (path === "INSTRUCTIONS.md" ? "AGENTS.md" : path),
  };
}
