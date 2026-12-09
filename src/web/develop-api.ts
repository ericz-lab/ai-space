import type { ChatImage } from "./chat-images.ts";
import { getJson, sendJson } from "./api.ts";
import { agentPath } from "./run-follow.ts";

/**
 * The Develop page's reads and writes (docs/develop.md#routes): its own routes under
 * `/api/develop/*`, and the Developer's chat routes, where a turn names its Develop session
 * (`develop`) and the Space takes the directory from it. Types mirror the server's views
 * (src/space/develop/service.ts), kept here so the page's bundle does not import the server.
 */

export type SessionState = "working" | "needs-you" | "done" | "failed" | "idle";
export type Permission = "ask" | "edit" | "plan" | "full";
export const PERMISSIONS: Permission[] = ["ask", "edit", "plan", "full"];

export type ProjectView = { id: number; path: string; name: string; pinned: boolean; createdAt: string; missing: boolean; sessions: number };

export type SessionView = {
  id: number;
  projectId: number;
  projectName: string;
  cwd: string;
  kind: "checkout" | "worktree";
  worktreeId: number | null;
  branch: string | null;
  sid: string | null;
  title: string;
  runtime: string | null;
  model: string | null;
  permission: Permission;
  effort: string | null;
  state: SessionState;
  runId: string | null;
  pinned: boolean;
  archived: boolean;
  unread: boolean;
  missing: boolean;
  createdAt: string;
  lastActiveAt: string;
  /** Made as a copy of another session: the conversation its first turn forks, until it has its own. */
  forkOf?: string | null;
  // ---- usage and status (docs/develop.md#usage-and-status)
  /** The running totals over the session's turns; null before its first turn ended. */
  usage: SessionUsage | null;
  /** Why it cannot go on now: the Space's budget refused its turn, or a limit stopped its last one. */
  notice: SessionNotice | null;
  // ---- end usage and status
  // ---- chat or CLI (docs/develop.md#chat-or-cli)
  cli?: CliView;
  // ---- end chat or CLI
};

// ---- chat or CLI (docs/develop.md#chat-or-cli): mirrors src/space/develop/cli.ts
export type CliUnavailable = "terminal-off" | "no-resume" | "windows" | "no-runtime";
/** Open now, since when, the runtime, why it cannot open, and the stretches spent there (`to` null while open). */
export type CliView = { open: boolean; since: string | null; runtime: string | null; unavailable: CliUnavailable | null; stretches: { from: string; to: string | null }[] };
/** Back to chat: the CLI ends and the chat catches up before this answers. */
export const closeCli = (id: number) => sendJson<{ session: SessionView }>("POST", `/api/develop/sessions/${id}/cli/close`);
// ---- end chat or CLI

// ---- usage and status (docs/develop.md#usage-and-status): mirrors src/space/develop/store.ts and status.ts

/**
 * A session's totals: the four token kinds, the cost (reported, else at list price; `unpriced` turns
 * had neither), the context after the last turn and the model's window, and the last turn alone.
 * What the composer's ring and the transcript's footer read.
 */
export type SessionUsage = {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsd: number | null;
  unpriced: number;
  turns: number;
  contextTokens: number | null;
  contextWindow: number | null;
  model: string | null;
  lastTurn: { tokens: number; costUsd: number | null; durationMs: number; model: string | null } | null;
};
export type SessionNotice = { kind: "budget" | "limit"; message: string; resetsAt: string | null; at: string };
/** A limit window the sidebar's meter shows; `rest` is the runtime resting after a limit it met. */
export type LimitView = { runtime: string; window: string; status: "allowed" | "warning" | "rejected"; utilization: number | null; resetsAt: string | null; at: string; kind?: string };
export type StatusSummary = { needsYou: number; working: number; failed: number; done: number };
export type NotifySetting = "all" | "needs-you" | "off";
/** A search hit: a session by its title (`seq` null), or a message of its transcript. */
export type SearchHit = { session: number; title: string; seq: number | null; role: "user" | "ai" | null; snippet: string | null; /* develop/fix-ui */ archived?: boolean };

export const loadSummary = () => getJson<{ summary: StatusSummary }>("/api/develop/summary");
export const loadSettings = () => getJson<{ notify: NotifySetting }>("/api/develop/settings");
export const saveSettings = (notify: NotifySetting) => sendJson<{ notify: NotifySetting }>("PATCH", "/api/develop/settings", { notify });
/** develop/fix-ui: archived sessions only with `archived` (the sidebar's Show archived). */
export const searchSessions = (q: string, archived = false) => getJson<{ hits: SearchHit[] }>(`/api/develop/search?q=${encodeURIComponent(q)}${archived ? "&archived=1" : ""}`);
export const recreateWorktree = (id: number) => sendJson<{ session: SessionView }>("POST", `/api/develop/sessions/${id}/worktree`);
/** The page's watch stream; `open` is the session the page shows while it is visible. */
export const watchUrl = (open: number | null) => `/api/develop/watch${open ? `?open=${open}` : ""}`;
// ---- end usage and status

export type DirListing = { path: string; parent: string | null; git: boolean; entries: { name: string; hidden: boolean; git: boolean }[]; truncated: boolean };

/** A transcript message as `GET …/sessions/:sid` answers it. */
export type HistoryMessage = { role: "user"; text: string; /** Codex: the turn it belongs to. */ turnId?: string } | { role: "ai"; text: string; steps?: import("./chat-steps.ts").HistoryStep[] };

/** A run as `GET …/runs/:id` answers it. */
export type RunView = { id: string; status: "running" | "done" | "error" | "stopped" | "timeout" | "interrupted"; message: string; error: string | null; startedAt: number; finishedAt: number | null };

/** The Developer's routes on this Space. */
export const DEVELOPER = "space/developer";
export const developerBase = agentPath(DEVELOPER);

/** develop/fix-ui: with `archived`, the archived sessions come with the others (`?archived=all`); `runtimes` is what each runtime's chat can do. */
export const loadDevelop = (archived = false) => getJson<{ projects: ProjectView[]; sessions: SessionView[]; limits?: LimitView[]; summary?: StatusSummary; runtimes?: Record<string, RuntimeFeatures> }>(`/api/develop${archived ? "?archived=all" : ""}`);
export const addProject = (path: string, name?: string) => sendJson<{ project: ProjectView }>("POST", "/api/develop/projects", { path, ...(name ? { name } : {}) });
export const patchProject = (id: number, patch: { name?: string; pinned?: boolean }) => sendJson<{ project: ProjectView }>("PATCH", `/api/develop/projects/${id}`, patch);
export const removeProject = (id: number) => sendJson<{ sessions: number }>("DELETE", `/api/develop/projects/${id}`);
export const listDirs = (path?: string | null) => getJson<DirListing>(`/api/develop/dirs${path ? `?path=${encodeURIComponent(path)}` : ""}`);
export const createSession = (body: { project: number; mode: "checkout" | "worktree"; branch?: string; model?: string | null; permission?: Permission; effort?: string | null }) => sendJson<{ session: SessionView }>("POST", "/api/develop/sessions", body);
/** develop/fix-ui: one session, for an open one the list leaves out (archived). */
export const loadSession = (id: number) => getJson<{ session: SessionView }>(`/api/develop/sessions/${id}`);
export const patchSession = (id: number, patch: { title?: string; pinned?: boolean; archived?: boolean; read?: boolean; model?: string | null; permission?: Permission; effort?: string | null }) => sendJson<{ session: SessionView }>("PATCH", `/api/develop/sessions/${id}`, patch);
export const loadTranscript = (sid: string) => getJson<{ messages: HistoryMessage[] }>(`${developerBase}/sessions/${encodeURIComponent(sid)}`);
// ---------------------------------------------------------------- the transcript (docs/develop.md#transcript)
/** The session's Claude Code transcript lines; `events: null` when it keeps none (read the agent's route then). */
// ---- transcript figures: `marks` (a Codex turn's snapshot and figures by its id) and `cutAfter` when `events` is null
export const loadDevelopTranscript = (id: number) => getJson<{ events: unknown[] | null; marks?: Record<string, unknown>; cutAfter?: string }>(`/api/develop/sessions/${id}/transcript`);
// ---- end transcript figures
/** Fork from here: a new session on a copy of this one's conversation. */
export const forkSession = (id: number) => sendJson<{ session: SessionView }>("POST", `/api/develop/sessions/${id}/fork`);

export const loadRun = (runId: string) => getJson<{ run: RunView }>(`${developerBase}/runs/${encodeURIComponent(runId)}`);

/** The chat route's permission mode for the page's permission (docs/develop.md#the-agent). */
export const permissionMode = (p: Permission): string | undefined => (p === "edit" ? "acceptEdits" : p === "plan" ? "plan" : p === "full" ? "bypassPermissions" : undefined);

/** What a turn carries besides the session: the words, pictures, and the session's model, permission and effort. */
export type Turn = { message: string; images: ChatImage[] };

/**
 * Start a turn on a Develop session: the run's id. The run belongs to the Space (docs/panel.md#background-runs),
 * so the response's own stream is let go at once and the page follows the run by its id.
 */
export async function startTurn(s: Pick<SessionView, "id" | "model" | "permission" | "effort">, turn: Turn): Promise<string> {
  const mode = permissionMode(s.permission);
  const r = await fetch(`${developerBase}/chat`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ develop: s.id, message: turn.message, interactive: true, ...(turn.images.length ? { images: turn.images } : {}), ...(s.model ? { model: s.model } : {}), ...(mode ? { permissionMode: mode } : {}), ...(s.effort ? { effort: s.effort } : {}) }),
  });
  const runId = r.headers.get("x-run-id");
  if (!r.ok || !runId) {
    const j: unknown = await r.json().catch(() => null);
    const error = j && typeof j === "object" && "error" in j && typeof j.error === "string" ? j.error : "";
    throw new Error(error || `HTTP ${r.status}`);
  }
  void r.body?.cancel().catch(() => {});
  return runId;
}

/** Add words to a running turn; rejects (409) when it cannot take them now, so the caller queues them. */
export async function steerTurn(runId: string, turn: Turn): Promise<void> {
  await sendJson("POST", `${developerBase}/runs/${encodeURIComponent(runId)}/steer`, { message: turn.message, ...(turn.images.length ? { images: turn.images } : {}) });
}

// ---- composer (part B2): `@` files and `/` commands (docs/develop.md#composer) ----

/** A file or directory of a session's directory, relative to it, as `@` search answers it. */
export type FileHit = { path: string; dir: boolean };
export type FileSearch = { files: FileHit[]; source: "git" | "walk"; truncated: boolean };
/** What a runtime's chat can do (`chatFeatures`), with its kind. */
export type RuntimeFeatures = { kind: string; plan: boolean; effort: boolean; steer: boolean; fork: boolean };
export type CommandsView = { skills: import("./develop-commands.ts").ProjectSkill[]; runtimes: Record<string, RuntimeFeatures> };

export const searchFiles = (session: number, q: string) => getJson<FileSearch>(`/api/develop/sessions/${session}/files?q=${encodeURIComponent(q)}`);
export const loadCommands = (session: number) => getJson<CommandsView>(`/api/develop/sessions/${session}/commands`);
// ---- end composer ----
