import { realpathSync } from "node:fs";
import { readdir, readlink, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { fieldsOrNull } from "../decode.ts";
import { codexHome, findRollouts, isRollout, rolloutFirstLine } from "./codex-rollouts.ts";
import { descendants, spawnCollect } from "./process.ts";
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
 * What a stretch in the CLI left, by the runtime's own records. `sid`: the conversation shown to be
 * the CLI's, null when none is. `unclear`: others of the directory changed meanwhile that nothing
 * shows to be the CLI's; a second CLI, the runtime's desktop app or another tool writes there too.
 */
export type CliConversation = { sid: string | null; unclear: boolean };

/** Whose conversations are not the CLI's (`exclude`), and the one its process was seen in (`held`, from `claudeHeld` or `codexHeld`). */
type Known = { expected?: string; held?: string | null; exclude?: string[] };

/** The one expected when its record changed, else the one the process held, when that did; never a guess. */
function ofTheCli(changed: string[], k: Known): CliConversation {
  const mine = k.expected && changed.includes(k.expected) ? k.expected : undefined;
  const others = changed.filter((sid) => sid !== k.expected && !k.exclude?.includes(sid));
  const sid = mine ?? (k.held && others.includes(k.held) ? k.held : null);
  return { sid, unclear: sid === null && others.length > 0 };
}

/**
 * The Claude Code conversation the CLI wrote in `cwd` since `since`. Its id is always known up front
 * (`--resume` or `--session-id`), so another one (`/clear`, `/resume`) counts only when the process held it.
 */
export async function claudeConversation(cwd: string, since: number, known: Known, home = homedir()): Promise<CliConversation> {
  const dir = join(home, ".claude", "projects", claudeProjectDir(real(cwd)));
  const changed: string[] = [];
  for (const name of await readdir(dir).catch(() => [] as string[])) {
    const sid = name.slice(0, -6);
    if (!name.endsWith(".jsonl") || !SESSION_ID_RE.test(sid)) continue;
    const at = await mtime(join(dir, name));
    if (at !== null && at >= since - SLACK_MS) changed.push(sid);
  }
  return ofTheCli(changed, known);
}

/**
 * The conversation a running Claude Code is in, by its own note of each process
 * (`~/.claude/sessions/<pid>.json`, there while it runs); null without one. `since` tells the note of
 * an earlier process that had the same id.
 */
export async function claudeHeld(pid: number, since: number, home = homedir()): Promise<string | null> {
  for (const p of [pid, ...descendants(pid)]) {
    try {
      const note = fieldsOrNull(JSON.parse(await Bun.file(join(home, ".claude", "sessions", `${p}.json`)).text()));
      if (note?.pid === p && typeof note.startedAt === "number" && note.startedAt >= since - SLACK_MS && typeof note.sessionId === "string" && SESSION_ID_RE.test(note.sessionId)) return note.sessionId;
    } catch {
      /* no note, or half written */
    }
  }
  return null;
}

type RolloutMeta = { id: string; cwd: string; startedAt: number; byTui: boolean; child: boolean };

/** The first line of a rollout: its conversation's id and directory, when it began, and what began it. */
async function rolloutMeta(path: string): Promise<RolloutMeta | null> {
  try {
    const first = fieldsOrNull(JSON.parse(await rolloutFirstLine(path)));
    const payload = fieldsOrNull(first?.payload);
    if (first?.type !== "session_meta" || typeof payload?.id !== "string" || !SESSION_ID_RE.test(payload.id) || typeof payload.cwd !== "string") return null;
    const { originator, source } = payload;
    return {
      id: payload.id,
      cwd: payload.cwd,
      startedAt: Date.parse(String(payload.timestamp ?? first.timestamp)),
      // `codex-tui`, `codex_cli_rs` before it; the desktop app, `codex exec` and other clients of the app-server name themselves.
      byTui: originator === undefined || (typeof originator === "string" && /^codex[-_](tui|cli)/.test(originator)),
      child: fieldsOrNull(source) !== null,
    };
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
 * The Codex conversation the CLI wrote in `cwd` since `since`: the expected one or the one its process
 * held. Codex picks a fresh conversation's id itself, so without either it is the only one an
 * interactive Codex began in the directory since then; two of them cannot be told apart.
 */
export async function codexConversation(cwd: string, since: number, known: Known, home = codexHome()): Promise<CliConversation> {
  const want = real(cwd);
  const { expected, held } = known;
  const changedSince = async (path: string) => ((await mtime(path)) ?? 0) >= since - SLACK_MS;
  const changed = new Set<string>();
  // Filed under the day they began, which may be long before `since`.
  for (const sid of [expected, held]) {
    if (!sid || !SESSION_ID_RE.test(sid)) continue;
    for (const { path } of await findRollouts(sid, home)) if (await changedSince(path)) changed.add(sid);
  }
  const fresh = new Set<string>();
  for (const day of dayDirs(since)) {
    for (const name of await readdir(join(home, day)).catch(() => [] as string[])) {
      const path = join(home, day, name);
      if (!isRollout(name) || !(await changedSince(path))) continue;
      const meta = await rolloutMeta(path);
      if (!meta || meta.child || (meta.cwd !== want && meta.cwd !== cwd)) continue;
      changed.add(meta.id);
      if (meta.byTui && meta.startedAt >= since - SLACK_MS && !known.exclude?.includes(meta.id)) fresh.add(meta.id);
    }
  }
  const found = ofTheCli([...changed], known);
  if (found.sid || expected) return found;
  const [only, second] = fresh;
  return only && !second ? { sid: only, unclear: false } : found;
}

/**
 * The conversation a running Codex is in: the rollout its process has open, the one written last of
 * several. Null when it has none: before the first message, or when Codex's shared background server
 * writes for it.
 */
export async function codexHeld(pid: number): Promise<string | null> {
  let best: { sid: string; at: number } | null = null;
  for (const path of await openFiles([pid, ...descendants(pid)])) {
    if (!isRollout(basename(path))) continue;
    const [meta, at] = await Promise.all([rolloutMeta(path), mtime(path)]);
    if (meta && !meta.child && at !== null && (!best || at > best.at)) best = { sid: meta.id, at };
  }
  return best?.sid ?? null;
}

/** The files the processes have open: `/proc` on Linux, `lsof` elsewhere; none when they cannot be read. */
async function openFiles(pids: number[]): Promise<string[]> {
  if (process.platform === "linux") {
    const of = async (pid: number) => {
      const dir = `/proc/${pid}/fd`;
      const fds = await readdir(dir).catch(() => [] as string[]);
      return Promise.all(fds.map((fd) => readlink(join(dir, fd)).catch(() => "")));
    };
    return (await Promise.all(pids.map(of))).flat();
  }
  const r = await spawnCollect(["lsof", "-w", "-n", "-P", "-p", pids.join(","), "-Fn"], { timeoutMs: 5_000 }).catch(() => null);
  return (r?.stdout ?? "").split("\n").flatMap((l) => (l.startsWith("n/") ? [l.slice(1)] : []));
}
