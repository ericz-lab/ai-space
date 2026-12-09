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
};

export type DirListing = { path: string; parent: string | null; git: boolean; entries: { name: string; hidden: boolean; git: boolean }[]; truncated: boolean };

/** A transcript message as `GET …/sessions/:sid` answers it. */
export type HistoryMessage = { role: "user"; text: string } | { role: "ai"; text: string; steps?: import("./chat-steps.ts").HistoryStep[] };

/** A run as `GET …/runs/:id` answers it. */
export type RunView = { id: string; status: "running" | "done" | "error" | "stopped" | "timeout" | "interrupted"; message: string; error: string | null; startedAt: number; finishedAt: number | null };

/** The Developer's routes on this Space. */
export const DEVELOPER = "space/developer";
export const developerBase = agentPath(DEVELOPER);

export const loadDevelop = (archived = false) => getJson<{ projects: ProjectView[]; sessions: SessionView[] }>(`/api/develop${archived ? "?archived=1" : ""}`);
export const addProject = (path: string, name?: string) => sendJson<{ project: ProjectView }>("POST", "/api/develop/projects", { path, ...(name ? { name } : {}) });
export const patchProject = (id: number, patch: { name?: string; pinned?: boolean }) => sendJson<{ project: ProjectView }>("PATCH", `/api/develop/projects/${id}`, patch);
export const removeProject = (id: number) => sendJson<{ sessions: number }>("DELETE", `/api/develop/projects/${id}`);
export const listDirs = (path?: string | null) => getJson<DirListing>(`/api/develop/dirs${path ? `?path=${encodeURIComponent(path)}` : ""}`);
export const createSession = (body: { project: number; mode: "checkout" | "worktree"; branch?: string; model?: string | null; permission?: Permission; effort?: string | null }) => sendJson<{ session: SessionView }>("POST", "/api/develop/sessions", body);
export const patchSession = (id: number, patch: { title?: string; pinned?: boolean; archived?: boolean; read?: boolean; model?: string | null; permission?: Permission; effort?: string | null }) => sendJson<{ session: SessionView }>("PATCH", `/api/develop/sessions/${id}`, patch);
export const loadTranscript = (sid: string) => getJson<{ messages: HistoryMessage[] }>(`${developerBase}/sessions/${encodeURIComponent(sid)}`);
// ---------------------------------------------------------------- the transcript (docs/develop.md#transcript)
/** The session's Claude Code transcript lines; `events: null` when it keeps none (read the agent's route then). */
export const loadDevelopTranscript = (id: number) => getJson<{ events: unknown[] | null }>(`/api/develop/sessions/${id}/transcript`);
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
