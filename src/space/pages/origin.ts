/**
 * Where a version came from: what the publishing CLI could see of its caller. An agent CLI exports
 * its conversation to the commands it runs (Claude Code `CLAUDE_CODE_SESSION_ID`, Codex
 * `CODEX_THREAD_ID`); ai-space names the agent itself in the turns it runs (`SPACE_AGENT_ID`, `<app>/<agent>`).
 * W-Pages uses it to send a change request back into the conversation that made the page.
 */
import { resolve } from "node:path";

export type Origin = {
  /** Claude Code's session id. */
  claudeSession?: string;
  /** Codex's thread id. */
  codexThread?: string;
  /** The Space agent that ran the turn, `<app>/<agent>`, when ai-space says so. */
  spaceAgent?: string;
  /** The caller's working directory and the absolute path it published. */
  cwd?: string;
  source?: string;
};

/** Session ids as the Space accepts them (ai-space `SESSION_ID_RE`). */
export const SESSION_ID = /^[a-z0-9_-]{8,72}$/i;
export const AGENT_ID = /^[a-z0-9][a-z0-9-]*\/[a-z0-9][a-z0-9-]*$/;

/** What the CLI sends: only the fields its environment has. */
export function originFromEnv(env: Record<string, string | undefined>, cwd: string, target: string): Origin {
  const o: Origin = { cwd, source: resolve(cwd, target) };
  if (env.CLAUDE_CODE_SESSION_ID) o.claudeSession = env.CLAUDE_CODE_SESSION_ID;
  if (env.CODEX_THREAD_ID) o.codexThread = env.CODEX_THREAD_ID;
  if (env.SPACE_AGENT_ID) o.spaceAgent = env.SPACE_AGENT_ID;
  return o;
}

/** An origin from a request: unknown fields dropped, bad ones dropped, `null` when nothing is left. */
export function cleanOrigin(raw: unknown): Origin | null {
  let v = raw;
  if (typeof v === "string") {
    try {
      v = JSON.parse(v);
    } catch {
      return null;
    }
  }
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const r = v as Record<string, unknown>;
  const o: Origin = {};
  const str = (x: unknown, max: number) => (typeof x === "string" && x.length > 0 && x.length <= max && !x.includes("\0") ? x : undefined);
  const sid = (x: unknown) => (typeof x === "string" && SESSION_ID.test(x) ? x : undefined);
  const claude = sid(r.claudeSession);
  const codex = sid(r.codexThread);
  const agent = typeof r.spaceAgent === "string" && AGENT_ID.test(r.spaceAgent) ? r.spaceAgent : undefined;
  const cwd = str(r.cwd, 1024);
  const source = str(r.source, 1024);
  if (claude) o.claudeSession = claude;
  if (codex) o.codexThread = codex;
  if (agent) o.spaceAgent = agent;
  if (cwd) o.cwd = cwd;
  if (source) o.source = source;
  return Object.keys(o).length ? o : null;
}

/** The conversation ids an origin names, the innermost runtime first (a Codex run inside a Claude session, or the other way round, cannot be told apart; both are tried). */
export function sessionsOf(o: Origin | null): string[] {
  if (!o) return [];
  return [...new Set([o.codexThread, o.claudeSession].filter((x): x is string => !!x))];
}
