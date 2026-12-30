import type { RunSource } from "../../space/agents/run-source.ts";
import type { Attach } from "../../space/agents/anchor.ts";
import { commandOf } from "./develop-composer-rules.ts";
import type { RuntimeFeatures } from "../../space/develop/api.ts";
import type { CliUnavailable, CliView } from "../../space/develop/cli.ts";
import type { FileHit, FileSearch } from "../../space/develop/files-search.ts";
import type { ProjectSkill } from "../../space/develop/commands.ts";
import type { DirListing } from "../../space/develop/paths.ts";
import type { ProjectView, SessionState, SessionView } from "../../space/develop/service.ts";
import type { LimitView, StatusSummary } from "../../space/develop/status.ts";
import type { NotifySetting, Permission } from "../../space/develop/store.ts";
import type { ChatImage } from "../chat-images.ts";
import { type Decoder, array, bodyFields, boolean, fieldsOrNull, decodeValue, number, object, string } from "../../space/decode.ts";
import { type PeerAnswer, getJson, loadPeer, peerApi, sendJson } from "../api.ts";
import { agentPath, steerRun } from "../run-follow.ts";
import { type Post, type Send, postOf, sendOnce, taken } from "../send-once.ts";
import type { HistoryMessageLike } from "./develop-turns.ts";

/**
 * The Develop page's reads and writes (docs/develop.md#routes): its own routes under
 * `/api/develop/*`, and the Developer's chat routes, where a turn names its Develop session
 * (`develop`) and the Space takes the directory from it. The views' types come from the server
 * (src/space/develop/) as type-only imports, so the page's bundle carries none of its code.
 */

export type { CliUnavailable, CliView, DirListing, FileHit, FileSearch, LimitView, NotifySetting, Permission, ProjectView, RuntimeFeatures, SessionState, SessionView, StatusSummary };
/** What names a conversation to the message box, the transcript and the picks: a Develop session's number, or a conversation's id in the shell. */
export type SessionKey = number | string;
export const PERMISSIONS: Permission[] = ["ask", "edit", "plan", "full"];

// Chat or CLI (docs/develop.md#chat-or-cli)
/** Back to chat: the CLI ends and the chat catches up before this answers. */
export const closeCli = (id: number) => sendJson<{ session: SessionView }>("POST", `/api/develop/sessions/${id}/cli/close`);

// Usage and status (docs/develop.md#usage-and-status)

/** A search hit: a session by its title (`seq` null), or a message of its transcript. */
export type SearchHit = { session: number; title: string; seq: number | null; role: "user" | "ai" | null; snippet: string | null; archived?: boolean };

export const loadSummary = () => getJson<{ summary: StatusSummary }>("/api/develop/summary");
export const loadSettings = () => getJson<{ notify: NotifySetting }>("/api/develop/settings");
export const saveSettings = (notify: NotifySetting) => sendJson<{ notify: NotifySetting }>("PATCH", "/api/develop/settings", { notify });
/** Archived sessions only with `archived` (the sidebar's Show archived). */
export const searchSessions = (q: string, archived = false) => getJson<{ hits: SearchHit[] }>(`/api/develop/search?q=${encodeURIComponent(q)}${archived ? "&archived=1" : ""}`);
export const recreateWorktree = (id: number) => sendJson<{ session: SessionView }>("POST", `/api/develop/sessions/${id}/worktree`);
/** The page's watch stream; `open` is the session the page shows while it is visible. */
export const watchUrl = (open: number | null) => `/api/develop/watch${open ? `?open=${open}` : ""}`;

/** A transcript message as `GET …/sessions/:sid` answers it. */
export type HistoryMessage = HistoryMessageLike;

/** A run as `GET …/runs/:id` answers it. */
export type RunView = { id: string; status: "running" | "done" | "error" | "stopped" | "timeout" | "interrupted"; message: string; error: string | null; source?: RunSource; startedAt: number; finishedAt: number | null };

/** The Developer's routes on this Space. */
export const DEVELOPER = "space/developer";
export const developerBase = agentPath(DEVELOPER);

/** With `archived`, the archived sessions come with the others (`?archived=all`); `runtimes` is what each runtime's chat can do. */
export const loadDevelop = (archived = false) => getJson<{ projects: ProjectView[]; sessions: SessionView[]; limits?: LimitView[]; summary?: StatusSummary; runtimes?: Record<string, RuntimeFeatures> }>(`/api/develop${archived ? "?archived=all" : ""}`);
// `machine`: the same on a peer, by its name (docs/develop.md#from-another-machine).
export const projectRow: Decoder<ProjectView> = object({ id: number, path: string, name: string, pinned: boolean, createdAt: string, missing: boolean, sessions: number, lastUsedAt: string });
export const loadProjects = (machine: string | null): Promise<PeerAnswer<{ projects: ProjectView[] }>> => loadPeer(machine ?? "", "/develop/projects", (d) => ({ projects: decodeValue(d.projects, array(projectRow), "GET /api/develop/projects") }));
export const addProject = (path: string, machine: string | null = null) => sendJson<{ project: ProjectView }>("POST", peerApi(machine, "/develop/projects"), { path });
/** A project in a new folder `name`, made in the directory `parent`. */
export const makeProject = (parent: string, name: string, machine: string | null = null) => sendJson<{ project: ProjectView }>("POST", peerApi(machine, "/develop/projects"), { in: parent, name });
export const patchProject = (id: number, patch: { name?: string; pinned?: boolean }) => sendJson<{ project: ProjectView }>("PATCH", `/api/develop/projects/${id}`, patch);
export const removeProject = (id: number) => sendJson<{ sessions: number }>("DELETE", `/api/develop/projects/${id}`);
export const listDirs = (path?: string | null, machine: string | null = null) => getJson<DirListing>(peerApi(machine, `/develop/dirs${path ? `?path=${encodeURIComponent(path)}` : ""}`));
export type NewSessionBody = { project: number; mode: "checkout" | "worktree"; branch?: string; base?: string; model?: string | null; permission?: Permission; effort?: string | null };
/** The request for a new session, made once however often it is sent. */
export const sessionPost = (body: NewSessionBody, machine: string | null = null): Post => ({ ...postOf(peerApi(machine, "/develop/sessions"), body), before: true });
/** The new session's id. Rejects with `AnswerLost` when nobody can say whether it was made: the same request asks again. */
export async function createSession(post: Post, send: Send = sendOnce): Promise<number> {
  const r = await send(post), d = await bodyFields(r);
  const id = fieldsOrNull(d?.session)?.id;
  if (!r.ok || typeof id !== "number") throw new Error(typeof d?.error === "string" ? d.error : `HTTP ${r.status}`);
  return id;
}
/** A project's branches, the new-session dialog's start points (local first, most recent first). */
export const loadBranches = (project: number) => getJson<{ branches: string[] }>(`/api/develop/projects/${project}/branches`);
/** One session, for an open one the list leaves out (archived). */
export const loadSession = (id: number) => getJson<{ session: SessionView }>(`/api/develop/sessions/${id}`);
export const patchSession = (id: number, patch: { title?: string; pinned?: boolean; archived?: boolean; read?: boolean; model?: string | null; permission?: Permission; effort?: string | null }) => sendJson<{ session: SessionView }>("PATCH", `/api/develop/sessions/${id}`, patch);
/** An answer that came with another (`Opening`), by its address. */
type Here = (path: string) => unknown;
const read = async <T>(path: string, here?: Here): Promise<T> => (here?.(path) as T | undefined) ?? getJson<T>(path);
/** Which part of a transcript (docs/panel.md#a-transcript-in-parts); nothing: all of it. */
export type PartQuery = { turns?: number; before?: number; since?: number };
const partQuery = (part: PartQuery): string => {
  const q = new URLSearchParams(Object.entries(part).map(([k, v]) => [k, String(v)]));
  return q.size ? `?${q}` : "";
};
/** An agent's transcript route: the Developer's unless `base` names another agent's (the shell's conversations). `from`: the first message's place in the whole, where a part was asked for and the Space knows of parts. */
export const loadTranscript = (sid: string, base = developerBase, part: PartQuery = {}, here?: Here) => read<{ messages: HistoryMessage[]; from?: number; /** The runtime has no record any more: the words the search index kept, to be read only. */ archivedText?: true; /** The runtime put the conversation in its archive: to be read only, until it is taken out again. */ archived?: true }>(`${base}/sessions/${encodeURIComponent(sid)}${partQuery(part)}`, here);
// ---------------------------------------------------------------- the transcript (docs/develop.md#transcript)
/** The session's Claude Code transcript lines; `events: null` when it keeps none (read the agent's route then). */
// Transcript figures: `marks` (a Codex turn's snapshot and figures by its id) and `cutAfter` when `events` is null
export const loadDevelopTranscript = (id: number, part: PartQuery = {}, here?: Here) => read<{ events: unknown[] | null; from?: number; marks?: Record<string, unknown>; cutAfter?: string }>(`/api/develop/sessions/${id}/transcript${partQuery(part)}`, here);
/** What a conversation's page asks for next, by its id alone (`GET /api/conversations/:id/transcript`), as index.html asks for it before this script is here. `seen`: the conversation as the Space had it when it was read. */
export type Opening = { seen: { runId: string | null; state: string; lastActiveAt: number }; reads: { path: string; answer: unknown }[] };
export const openingPath = (id: string, turns: number) => `/api/conversations/${encodeURIComponent(id)}/transcript${partQuery({ turns })}`;
export const loadOpening = (id: string, turns: number) => getJson<Opening>(openingPath(id, turns));
/** Fork from here: a new session on a copy of this one's conversation. */
export const forkSession = (id: number) => sendJson<{ session: SessionView }>("POST", `/api/develop/sessions/${id}/fork`);

export const loadRun = (runId: string, base = developerBase) => getJson<{ run: RunView }>(`${base}/runs/${encodeURIComponent(runId)}`);

/** The chat route's permission mode for the page's permission (docs/develop.md#the-agent). */
export const permissionMode = (p: Permission): string | undefined => (p === "edit" ? "acceptEdits" : p === "plan" ? "plan" : p === "full" ? "bypassPermissions" : undefined);

/** What a turn carries besides the session: the words, pictures, and the session's model, permission and effort. `attach`: what is open in the app beside it (docs/panel.md#page-context). */
export type Turn = { message: string; images: ChatImage[]; attach?: Attach; /** In a queue: written while the one before it was on its way, and goes right after it. */ behind?: true; /** In a queue: its words as they are being edited; the queue waits for that. */ editing?: string };

/**
 * Start a turn on a Develop session: the run's id. The run belongs to the Space (docs/panel.md#background-runs),
 * so the response's own stream is let go at once and the page follows the run by its id.
 */
export const startTurn = async (s: Pick<SessionView, "id" | "model" | "permission" | "effort">, turn: Turn, send?: Send): Promise<string> => (await startChat(developerBase, { develop: s.id }, s, turn, send)).runId;

/** What a turn starts with, whichever conversation it belongs to. */
export type TurnSettings = { model: string | null; permission: Permission; effort: string | null };

/** The settings as the chat route reads them. */
function settingsBody(s: TurnSettings): Record<string, unknown> {
  const mode = permissionMode(s.permission);
  return { interactive: true, ...(s.model ? { model: s.model } : {}), ...(mode ? { permissionMode: mode } : {}), ...(s.effort ? { effort: s.effort } : {}) };
}

/**
 * The person is writing: have the process that will answer started meanwhile (docs/runtimes.md#a-process-before-the-turn).
 * `where` as for `startChat`. Only a head start: a machine that cannot (an older one) starts it with the message.
 */
export const warmChat = (base: string, where: Record<string, unknown>, s: TurnSettings): Promise<void> =>
  fetch(`${base}/warm`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...where, ...settingsBody(s) }) })
    // Read, though it says nothing: an answer left unread keeps its connection.
    .then((r) => r.text())
    .then(() => {}, () => {});

/**
 * Start a turn through an agent's chat route: `where` names its conversation (`develop`, or `sessionId`
 * and `fork`; nothing for a new one). The answer names the run, and the conversation where the Space
 * keeps one (docs/unified-shell.md#conversations). Rejects with `AnswerLost` when nobody can say whether it started.
 */
export async function startChat(base: string, where: Record<string, unknown>, s: TurnSettings, turn: Turn, send: Send = sendOnce): Promise<{ runId: string; conversation: string | null }> {
  // The words stay in the message: a peer too old to know the field hands them to its runtime, which may read them itself.
  const command = where.aside ? null : commandOf(turn.message);
  const r = await send(postOf(`${base}/chat`, { ...where, message: turn.message, ...(command ? { command } : {}), ...(turn.images.length ? { images: turn.images } : {}), ...(turn.attach ? { attach: turn.attach } : {}), ...settingsBody(s) }));
  const runId = r.headers.get("x-run-id");
  if (!runId || !taken(r)) {
    const j: unknown = await r.json().catch(() => null);
    const error = j && typeof j === "object" && "error" in j && typeof j.error === "string" ? j.error : "";
    throw new Error(error || `HTTP ${r.status}`);
  }
  void r.body?.cancel().catch(() => {});
  return { runId, conversation: r.headers.get("x-conversation-id") };
}

/** Add words to a running turn, as `steerRun`: why it cannot take them now, so the caller queues them. */
export const steerTurn = (runId: string, turn: Turn): Promise<string | null> => steerRun(developerBase, runId, turn.message, turn.images.length ? turn.images : undefined);

// Composer: `@` files and `/` commands (docs/develop.md#composer)

export type CommandsView = { skills: ProjectSkill[]; runtimes: Record<string, RuntimeFeatures> };

export const searchFiles = (session: number, q: string) => getJson<FileSearch>(`/api/develop/sessions/${session}/files?q=${encodeURIComponent(q)}`);
export const loadCommands = (session: number) => getJson<CommandsView>(`/api/develop/sessions/${session}/commands`);
