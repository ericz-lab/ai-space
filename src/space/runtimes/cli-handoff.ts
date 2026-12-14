import { realpathSync } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { fieldsOrNull } from "../decode.ts";
import { claudeProjectDir, SESSION_ID_RE } from "./transcripts.ts";
import { CHAT_EFFORTS, type CliStart, PERMISSION_MODES } from "./types.ts";

/**
 * The runtimes' own interactive CLIs on a Develop session's conversation (docs/develop.md#chat-or-cli):
 * the command line for each, and how the conversation the CLI wrote is found afterwards in the
 * runtime's own records. Checked against the installed CLIs' `--help` (Claude Code 2.1.340, Codex
 * 0.167):
 *
 *   Claude Code  claude [--resume <sid> | --session-id <uuid>] [--model m] [--permission-mode p] [--effort e] [--append-system-prompt …]
 *                `--resume` keeps the id ("--fork-session: when resuming, create a new session ID
 *                instead of reusing the original"); a fresh conversation takes the id we give it.
 *   Codex        codex [resume <sid>] [-m model] -s <sandbox> -a <approval> -c web_search="live"
 *                a fresh conversation's id is in its rollout's `session_meta`, found afterwards.
 *
 * DeepSeek Harness and Antigravity have no interactive resume their adapters use (both speak ACP
 * to ai-space), so they have no `interactiveCli`.
 */

/** The interactive Claude Code command line after the binary. */
export function claudeCliArgs(s: Omit<CliStart, "env" | "cwd">): string[] {
  const args: string[] = [];
  if (s.sessionId) args.push("--resume", s.sessionId);
  else if (s.newSessionId) args.push("--session-id", s.newSessionId);
  if (s.model) args.push("--model", s.model);
  if ((PERMISSION_MODES as readonly string[]).includes(s.permissionMode ?? "")) args.push("--permission-mode", s.permissionMode!);
  if (s.effort && (CHAT_EFFORTS as readonly string[]).includes(s.effort)) args.push("--effort", s.effort);
  if (s.systemPrompt) args.push("--append-system-prompt", s.systemPrompt);
  return args;
}

/**
 * The interactive Codex command line after the binary: the permission as the sandbox and approval
 * policy the live chat uses (codex-live.ts `codexLivePolicy`): ask and plan read-only, edit
 * workspace-write, all danger-full-access with no approvals; plan asks nothing.
 */
export function codexCliArgs(s: Omit<CliStart, "env" | "cwd">): string[] {
  const p = s.permissionMode;
  const sandbox = p === "bypassPermissions" ? "danger-full-access" : p === "acceptEdits" ? "workspace-write" : "read-only";
  const approval = p === "bypassPermissions" || p === "plan" ? "never" : "on-request";
  return [...(s.sessionId ? ["resume", s.sessionId] : []), ...(s.model ? ["-m", s.model] : []), "-s", sandbox, "-a", approval, "-c", 'web_search="live"'];
}

/** A file's modification time in ms, or null. */
async function mtime(path: string): Promise<number | null> {
  return (await stat(path).catch(() => null))?.mtimeMs ?? null;
}

/** Clocks of a file system and a process differ by up to a second or two (FAT, network mounts). */
const SLACK_MS = 2_000;

const real = (cwd: string) => {
  try {
    return realpathSync(cwd);
  } catch {
    return cwd;
  }
};

/**
 * The Claude Code conversation the CLI wrote in `cwd` since `since`: the expected one when its record
 * changed, else the newest record of that directory changed since then that is not one of `exclude`
 * (another session's conversation in the same directory); null when none changed.
 */
export async function claudeConversation(cwd: string, expected: string | undefined, since: number, exclude: string[] = [], home = homedir()): Promise<string | null> {
  const dir = join(home, ".claude", "projects", claudeProjectDir(real(cwd)));
  const names = await readdir(dir).catch(() => [] as string[]);
  let best: { sid: string; at: number } | null = null;
  for (const name of names) {
    if (!name.endsWith(".jsonl")) continue;
    const sid = name.slice(0, -6);
    if (!SESSION_ID_RE.test(sid) || (exclude.includes(sid) && sid !== expected)) continue;
    const at = await mtime(join(dir, name));
    if (at === null || at < since - SLACK_MS) continue;
    if (sid === expected) return sid;
    if (!best || at > best.at) best = { sid, at };
  }
  return best?.sid ?? null;
}

/** The first line of a rollout: its conversation's id and directory. */
async function rolloutMeta(path: string): Promise<{ id: string; cwd: string } | null> {
  const head = await Bun.file(path).slice(0, 256 * 1024).text().catch(() => "");
  try {
    const first = fieldsOrNull(JSON.parse(head.split("\n")[0] ?? ""));
    const payload = fieldsOrNull(first?.payload);
    if (first?.type !== "session_meta" || typeof payload?.id !== "string" || typeof payload.cwd !== "string") return null;
    return { id: payload.id, cwd: payload.cwd };
  } catch {
    return null;
  }
}

/** `sessions/YYYY/MM/DD` for each day from `since` to now, in local time as Codex files them. */
function dayDirs(since: number, now = Date.now()): string[] {
  const out: string[] = [];
  const d = new Date(since - 86_400_000);
  d.setHours(0, 0, 0, 0);
  for (; d.getTime() <= now && out.length < 40; d.setDate(d.getDate() + 1)) {
    out.push(join("sessions", String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, "0"), String(d.getDate()).padStart(2, "0")));
  }
  return out;
}

/**
 * The Codex conversation the CLI wrote in `cwd` since `since`: the expected one when one of its
 * rollouts changed, else the newest rollout of that directory changed since then that is not one of
 * `exclude`; null when none changed.
 */
export async function codexConversation(cwd: string, expected: string | undefined, since: number, exclude: string[] = [], home = process.env.CODEX_HOME || join(homedir(), ".codex")): Promise<string | null> {
  const want = real(cwd);
  if (expected && SESSION_ID_RE.test(expected)) {
    for await (const path of new Bun.Glob(`sessions/**/rollout-*-${expected}.jsonl`).scan({ cwd: home, absolute: true, onlyFiles: true })) {
      const at = await mtime(path);
      if (at !== null && at >= since - SLACK_MS) return expected;
    }
  }
  let best: { sid: string; at: number } | null = null;
  for (const day of dayDirs(since)) {
    const names = await readdir(join(home, day)).catch(() => [] as string[]);
    for (const name of names) {
      if (!name.startsWith("rollout-") || !name.endsWith(".jsonl")) continue;
      const path = join(home, day, name);
      const at = await mtime(path);
      if (at === null || at < since - SLACK_MS) continue;
      const meta = await rolloutMeta(path);
      if (!meta || !SESSION_ID_RE.test(meta.id) || (meta.cwd !== want && meta.cwd !== cwd) || exclude.includes(meta.id)) continue;
      if (!best || at > best.at) best = { sid: meta.id, at };
    }
  }
  return best?.sid ?? null;
}
