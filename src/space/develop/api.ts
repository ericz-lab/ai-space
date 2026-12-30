import { Database } from "bun:sqlite";
import { SentMessages, requestIdIn } from "../agents/sent.ts";
import { type Fields, bodyFields, fieldsOrNull } from "../decode.ts";
import type { ChatFeatures } from "../runtimes/types.ts";
import { projectSkills } from "./commands.ts";
import { FileIndex, GREP_LIMITS } from "./files-search.ts";
import { PathError, listDirs, typedPath } from "./paths.ts";
import { DevelopError, type DevelopService, isEffort, isPermission } from "./service.ts";
import { asksPart, linesPart } from "../agents/window.ts";
import { readSessionLines } from "./transcript.ts";
import { type DevelopStatus, type StatusNews } from "./status.ts";
import { type DevelopSession, NOTIFY_SETTINGS, type NotifySetting } from "./store.ts";
import { json as routeJson, type Handler, mayTakeLong } from "../http.ts";
import { gatewayModelOf } from "../runtimes/gateway-models.ts";

/**
 * HTTP surface of the Develop page (docs/develop.md#routes), the owner's only: an app's token, a
 * turn's run token or any other credential is refused (403), and a write from another site's page
 * is refused before it gets here (`guardBrowserWrites`).
 *
 *   GET    /api/develop                       { projects, sessions, limits, summary, runtimes }: the sidebar in one read (only archived sessions with ?archived=1, every session with ?archived=all)
 *   GET    /api/develop/projects              { projects }
 *   POST   /api/develop/projects              { path, name? } → 201 { project }: a directory, by its real path, once
 *                                             { in, name } → 201 { project }: a new folder `name` in the directory `in`; 409 when something has that name
 *   PATCH  /api/develop/projects/:id          { name?, pinned? } → { project }
 *   DELETE /api/develop/projects/:id          forget the project and its sessions' rows; no file is touched → { sessions }
 *   GET    /api/develop/dirs?path=            { path, parent, git, entries: [{ name, hidden, git }] }: sub-directories, for choosing a project
 *   GET    /api/develop/sessions?project=&archived=1   { sessions } newest first
 *   POST   /api/develop/sessions              { project, mode: checkout|worktree, branch?, base?, title?, model?, permission?, effort?, requestId? } → 201 { session }; base: a branch or #<pull request> to start the worktree from
 *   GET    /api/develop/sessions/:id/grep?q=   { matches: [{ path, line, text }], files, truncated }: the files' lines that hold q (Files' search)
 *   GET    /api/develop/projects/:id/branches { branches }: local, then remote-tracking, most recent first (the dialog's start points)
 *   GET    /api/develop/sessions/:id          { session }
 *   PATCH  /api/develop/sessions/:id          { title?, pinned?, archived?, read?, model?, permission?, effort? } → { session }
 *   DELETE /api/develop/sessions/:id          forget the session's row; its directory and transcript stay
 *   GET    /api/develop/sessions/:id/files?q=  { files: [{ path, dir }], source, truncated }: `@` search in the session's directory
 *   GET    /api/develop/sessions/:id/commands  { skills: [{ name, description, file }], runtimes: { <name>: { kind, plan, effort, steer, fork } } }
 *   GET    /api/develop/sessions/:id/transcript   { events, marks?, cutAfter? }: its Claude Code transcript lines as the page reads them; null when it has none (then Codex's turns' marks by turn id)
 *   POST   /api/develop/sessions/:id/fork     → 201 { session }: a new session on a copy of its conversation (fork from here)
 *
 * Usage and status (docs/develop.md#usage-and-status):
 *
 *   GET    /api/develop/summary               { summary: { needsYou, working, failed, done } }: the tile's badge
 *   GET    /api/develop/watch?open=<id>       server-sent events: `{type:"session",id}` and `{type:"summary",summary}` as sessions change; `open` is the session a visible page shows
 *   GET    /api/develop/search?q=[&archived=1] { hits: [{ session, title, seq, role, snippet, archived }] }: sessions by title, then by transcript text; archived ones only with archived=1
 *   GET    /api/develop/settings              { notify: all|needs-you|off }
 *   PATCH  /api/develop/settings              { notify } → { notify }
 *   POST   /api/develop/sessions/:id/worktree make a removed worktree again on its branch → { session }
 *
 * `dirs` is the one route that looks outside the projects: it is how a project is chosen. It lists
 * directory names only, never a file or a file's contents. A new project's folder is the one thing made there.
 *
 * A hub reaches projects, dirs and the making of a session at `/api/peer/develop/*` (peers/serve.ts).
 */

type Method = "GET" | "POST" | "PATCH" | "DELETE";
type Routes = Record<string, Partial<Record<Method, Handler>>>;

export type DevelopApiOptions = {
  service: DevelopService;
  /** The requests this Space took, by their id (agents/sent.ts); in memory when absent. */
  sent?: SentMessages;
  /** Where Claude Code keeps its transcripts (the home directory); for tests. */
  claudeHome?: string;
  /** `null` for the owner; anything else is refused. Absent: everyone is the owner. */
  callerApp?: (req: Request) => Promise<string | null>;
  // Composer
  /** What each runtime's chat can do, by runtime name (`chatFeatures`), for the composer's commands. */
  runtimes?: () => Record<string, RuntimeFeatures>;
  // Usage and status (docs/develop.md#usage-and-status)
  status?: DevelopStatus;
  /** The sessions index (agents/search.ts), the Developer's sessions only; absent: search by title only. */
  search?: (q: string, limit: number) => Promise<{ sid: string; seq: number; role: "user" | "ai"; snippet: string }[]>;
  /** SSE keepalive interval (tests). */
  heartbeatMs?: number;
  // Rewind (docs/develop.md#checkpoints-and-rewind): each turn's snapshot, and a rewound conversation cut where it resumes
  rewind?: {
    annotate(s: DevelopSession, lines: Record<string, unknown>[] | null): Promise<Record<string, unknown>[] | null>;
    // Transcript figures (docs/develop.md#transcript): a Codex conversation's turns by their ids
    runtimeMarks?(s: DevelopSession): Promise<{ marks: Record<string, unknown>; cutAfter?: string } | null>;
  };
};

/** A runtime as the composer needs it: its kind and its chat features. */
export type RuntimeFeatures = ChatFeatures & { kind: string };

const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,119}$/;
const NAME_MAX = 80;

// Every develop answer carries `ok`, false from status 400 on (docs/develop.md).
function json(body: unknown, status = 200): Response {
  return routeJson({ ok: status < 400, ...(body as object) }, status);
}
const error = (status: number, message: string) => json({ error: message }, status);

/** What the ids of these requests are kept under, beside the agents' names. */
export const SESSIONS = "develop:sessions";
/** The session an answer of `POST /api/develop/sessions` names; null for a refusal. */
export async function sessionMade(res: Response): Promise<{ runId: string; conversation: null; session: number } | null> {
  const id = res.ok ? fieldsOrNull(fieldsOrNull(await res.clone().json().catch(() => null))?.session)?.id : null;
  return typeof id === "number" ? { runId: "", conversation: null, session: id } : null;
}

const idOf = (raw: string | undefined): number => {
  const id = Number(raw);
  if (!Number.isSafeInteger(id) || id <= 0) throw new DevelopError(400, `not an id: ${raw}`);
  return id;
};

export function createDevelopRoutes(opts: DevelopApiOptions): Routes {
  const { service } = opts;
  const sent = opts.sent ?? new SentMessages(new Database(":memory:"));
  const owner =
    (h: Handler): Handler =>
    async (req, server) => {
      if (opts.callerApp && (await opts.callerApp(req)) !== null) return error(403, "the Develop page is the owner's");
      try {
        return await h(req, server);
      } catch (e) {
        if (e instanceof DevelopError || e instanceof PathError) return error(e.status, e.message);
        return error(400, (e as Error).message || String(e));
      }
    };
  const body = async (req: Request) => {
    const b = await bodyFields(req);
    if (!b) throw new DevelopError(400, "body must be a JSON object");
    return b;
  };
  const optString = (v: unknown, field: string, max: number): string | undefined => {
    if (v === undefined) return undefined;
    if (typeof v !== "string" || v.length > max || /[\x00-\x1f\x7f]/.test(v)) throw new DevelopError(400, `${field} must be a string of at most ${max} characters on one line`);
    return v;
  };
  const optBool = (v: unknown, field: string): boolean | undefined => {
    if (v === undefined) return undefined;
    if (typeof v !== "boolean") throw new DevelopError(400, `${field} must be true or false`);
    return v;
  };
  /** A model, `null` (the default) or absent. */
  const optModel = (v: unknown): string | null | undefined => {
    if (v === undefined || v === null) return v;
    if (typeof v !== "string" || !(MODEL_RE.test(v) || gatewayModelOf(v))) throw new DevelopError(400, "model must be runtime/tier or runtime/model");
    return v;
  };
  const optEffort = (v: unknown): string | null | undefined => {
    if (v === undefined || v === null) return v;
    if (!isEffort(v)) throw new DevelopError(400, "effort must be one of low, medium, high, xhigh, max");
    return v;
  };
  const optPermission = (v: unknown) => {
    if (v === undefined) return undefined;
    if (!isPermission(v)) throw new DevelopError(400, "permission must be one of ask, edit, plan, full");
    return v;
  };

  // Composer: `@` files and `/` commands (docs/develop.md#composer)
  const files = new FileIndex();
  /** A session's directory as a search root; 409 when it is gone. */
  const sessionDir = async (raw: string | undefined): Promise<string> => {
    const at = await service.dir(idOf(raw));
    if (!at.ok) throw new DevelopError(at.status, at.error);
    return at.session.cwd;
  };
  const composerRoutes: Routes = {
    "/api/develop/sessions/:id/files": {
      GET: owner(async (req) => {
        const cwd = await sessionDir(req.params.id);
        const q = new URL(req.url).searchParams.get("q") ?? "";
        if (q.includes("\0")) return error(400, "a query cannot hold a NUL character");
        return json(await files.search(cwd, [cwd], q));
      }),
    },
    // Search in the files' text (Files' search box, docs/develop.md#taken-from-orca)
    "/api/develop/sessions/:id/grep": {
      GET: owner(async (req) => {
        const cwd = await sessionDir(req.params.id);
        const q = (new URL(req.url).searchParams.get("q") ?? "").trim();
        if (q.includes("\0")) return error(400, "a query cannot hold a NUL character");
        if (q.length < GREP_LIMITS.minQuery) return error(400, `a query needs at least ${GREP_LIMITS.minQuery} characters`);
        return json(await files.grep(cwd, [cwd], q));
      }),
    },
    "/api/develop/sessions/:id/commands": {
      GET: owner(async (req) => {
        const cwd = await sessionDir(req.params.id);
        return json({ skills: await projectSkills(cwd), runtimes: opts.runtimes?.() ?? {} });
      }),
    },
  };

  const madeSession = async (b: Fields): Promise<Response> => {
    if (b.mode !== "checkout" && b.mode !== "worktree") return error(400, "mode must be checkout or worktree");
    const branch = optString(b.branch, "branch", 100);
    const base = optString(b.base, "base", 200);
    if (base && b.mode !== "worktree") return error(400, "base is for a new worktree");
    const s = await service.createSession({
      projectId: idOf(String(b.project)),
      mode: b.mode,
      ...(branch ? { branch } : {}),
      ...(base?.trim() ? { base: base.trim() } : {}),
      ...(b.title !== undefined ? { title: optString(b.title, "title", NAME_MAX) } : {}),
      ...(b.model !== undefined ? { model: optModel(b.model) } : {}),
      ...(b.permission !== undefined ? { permission: optPermission(b.permission) } : {}),
      ...(b.effort !== undefined ? { effort: optEffort(b.effort) } : {}),
    });
    return json({ session: await service.view(s) }, 201);
  };

  return {
    ...composerRoutes,
    "/api/develop": {
      GET: owner(async (req) => {
        // `?archived=all` lists the archived sessions with the others ("Show archived"); `=1` still lists only them.
        const raw = new URL(req.url).searchParams.get("archived");
        const sessions = await service.views(raw === "all" ? {} : { archived: raw === "1" });
        // Usage and status: the limit windows known for the runtimes the sessions use, and the counts.
        const status = opts.status ? { limits: opts.status.limits(sessions.flatMap((x) => (x.runtime ? [x.runtime] : []))), summary: opts.status.summary() } : {};
        // What each runtime's chat can do, for the new-session dialog's effort and plan.
        const runtimes = opts.runtimes ? { runtimes: opts.runtimes() } : {};
        return json({ projects: await service.projectViews(), sessions, ...status, ...runtimes });
      }),
    },
    "/api/develop/projects": {
      GET: owner(async () => json({ projects: await service.projectViews() })),
      POST: owner(async (req) => {
        const b = await body(req);
        const name = optString(b.name, "name", NAME_MAX);
        if (b.in !== undefined) {
          if (typeof b.in !== "string" || !b.in || b.path !== undefined) return error(400, "in is the directory a new project's folder is made in, instead of path");
          if (!name?.trim()) return error(400, "name is required: the new folder's name");
          return json({ project: await service.projectView(await service.makeProject(typedPath(b.in), name.trim())) }, 201);
        }
        if (typeof b.path !== "string" || !b.path) return error(400, "path is required: the directory to add");
        const project = await service.addProject(typedPath(b.path), name);
        return json({ project: await service.projectView(project) }, 201);
      }),
    },
    "/api/develop/projects/:id": {
      PATCH: owner(async (req) => {
        const b = await body(req);
        const name = optString(b.name, "name", NAME_MAX);
        if (name !== undefined && !name.trim()) return error(400, "name cannot be empty");
        const project = service.updateProject(idOf(req.params.id), { ...(name !== undefined ? { name: name.trim() } : {}), ...(b.pinned !== undefined ? { pinned: optBool(b.pinned, "pinned") } : {}) });
        return json({ project: await service.projectView(project) });
      }),
      DELETE: owner((req) => json(service.removeProject(idOf(req.params.id)))),
    },
    "/api/develop/projects/:id/branches": {
      GET: owner(async (req) => json({ branches: await service.branches(idOf(req.params.id)) })),
    },
    "/api/develop/dirs": {
      GET: owner(async (req) => json(await listDirs(new URL(req.url).searchParams.get("path")))),
    },
    "/api/develop/sessions": {
      GET: owner(async (req) => {
        const q = new URL(req.url).searchParams;
        const project = q.get("project");
        return json({ sessions: await service.views({ ...(project ? { projectId: idOf(project) } : {}), archived: q.get("archived") === "1" }) });
      }),
      POST: owner(async (req, server) => {
        mayTakeLong(req, server);
        const { requestId, ...b } = await body(req);
        const id = requestIdIn({ requestId });
        const make = () => madeSession(b);
        if (id === undefined) return make();
        return sent.once({ agent: SESSIONS, id, asks: b }, make, sessionMade, async ({ session }) => json({ session: await service.view(service.session(session ?? 0)) }, 201));
      }),
    },
    "/api/develop/sessions/:id": {
      GET: owner(async (req) => json({ session: await service.view(service.session(idOf(req.params.id))) })),
      PATCH: owner(async (req) => {
        const b = await body(req);
        const s = service.updateSession(idOf(req.params.id), {
          ...(b.title !== undefined ? { title: optString(b.title, "title", NAME_MAX) } : {}),
          ...(b.pinned !== undefined ? { pinned: optBool(b.pinned, "pinned") } : {}),
          ...(b.archived !== undefined ? { archived: optBool(b.archived, "archived") } : {}),
          ...(b.read !== undefined ? { read: optBool(b.read, "read") } : {}),
          ...(b.model !== undefined ? { model: optModel(b.model) } : {}),
          ...(b.permission !== undefined ? { permission: optPermission(b.permission) } : {}),
          ...(b.effort !== undefined ? { effort: optEffort(b.effort) } : {}),
        });
        return json({ session: await service.view(s) });
      }),
      DELETE: owner((req) => {
        service.removeSession(idOf(req.params.id));
        return json({});
      }),
    },
    // ---------------------------------------------------------------- the transcript (docs/develop.md#transcript)
    "/api/develop/sessions/:id/transcript": {
      GET: owner(async (req) => {
        const s = service.session(idOf(req.params.id));
        // A session made as a copy shows the conversation it copies until its first turn.
        const sid = s.sid ?? s.forkSid;
        // A part is counted from the conversation's beginning, so none of it is left out before the part is cut.
        const events = sid ? await readSessionLines(s.cwd, sid, opts.claudeHome, asksPart(req) ? Number.POSITIVE_INFINITY : undefined) : [];
        // Rewind: each message of the person's carries its turn's snapshot (`snapshot`), and the figures of its run (`turn`).
        // Transcript figures: a conversation the page reads elsewhere (Codex) gets its turns' marks by turn id.
        const marks = events === null && opts.rewind?.runtimeMarks ? await opts.rewind.runtimeMarks(s) : null;
        const lines = opts.rewind ? await opts.rewind.annotate(s, events) : events;
        return json({ ...(lines ? linesPart(req, lines) : { events: null }), ...(marks ?? {}) });
      }),
    },
    "/api/develop/sessions/:id/fork": {
      POST: owner(async (req) => json({ session: await service.view(service.fork(idOf(req.params.id))) }, 201)),
    },
    ...statusRoutes(opts, owner, body),
  };
}

// ------------------------------------------------------------------ usage and status (docs/develop.md#usage-and-status)

const SEARCH_LIMIT = 30;

function statusRoutes(opts: DevelopApiOptions, owner: (h: Handler) => Handler, body: (req: Request) => Promise<Record<string, unknown>>): Routes {
  const { service } = opts;
  const status = () => {
    if (!opts.status) throw new DevelopError(501, "usage and status are not served here");
    return opts.status;
  };
  return {
    "/api/develop/summary": {
      GET: owner(() => json({ summary: status().summary() })),
    },
    "/api/develop/watch": {
      GET: owner((req) => {
        const raw = new URL(req.url).searchParams.get("open");
        const open = raw && /^[1-9]\d{0,9}$/.test(raw) ? Number(raw) : null;
        return watchResponse(status(), open, opts.heartbeatMs);
      }),
    },
    "/api/develop/search": {
      GET: owner(async (req) => {
        const q = (new URL(req.url).searchParams.get("q") ?? "").trim();
        if (!q) return error(400, "q is required: the words to look for");
        if (q.length > 200) return error(400, "q is longer than 200 characters");
        const words = q.split(/\s+/).filter(Boolean).slice(0, 8);
        // Archived sessions only with `archived=1` (the sidebar's "Show archived").
        const withArchived = new URL(req.url).searchParams.get("archived") === "1";
        const hits: { session: number; title: string; seq: number | null; role: "user" | "ai" | null; snippet: string | null; archived: boolean }[] = [];
        const seen = new Set<number>();
        // By title first, then by what was said; a session once, at its first hit.
        for (const id of opts.status ? opts.status.byTitle(words, SEARCH_LIMIT * 2) : []) {
          const s = service.session(id);
          if (s.archived && !withArchived) continue;
          seen.add(id);
          hits.push({ session: id, title: s.title, seq: null, role: null, snippet: null, archived: s.archived });
        }
        for (const h of opts.search ? await opts.search(q, SEARCH_LIMIT * 2).catch(() => []) : []) {
          const s = service.sessionOfSid(h.sid);
          if (!s || seen.has(s.id) || (s.archived && !withArchived)) continue;
          seen.add(s.id);
          hits.push({ session: s.id, title: s.title, seq: h.seq, role: h.role, snippet: h.snippet, archived: s.archived });
        }
        return json({ hits: hits.slice(0, SEARCH_LIMIT) });
      }),
    },
    "/api/develop/settings": {
      GET: owner(() => json({ notify: status().notifySetting() })),
      PATCH: owner(async (req) => {
        const b = await body(req);
        if (!(NOTIFY_SETTINGS as readonly unknown[]).includes(b.notify)) return error(400, `notify must be one of ${NOTIFY_SETTINGS.join(", ")}`);
        status().setNotifySetting(b.notify as NotifySetting);
        return json({ notify: status().notifySetting() });
      }),
    },
    "/api/develop/sessions/:id/worktree": {
      POST: owner(async (req) => json({ session: await service.view(await service.recreateWorktree(idOf(req.params.id))) })),
    },
  };
}

/** The page's watch stream: the summary at once, then each change; `open` is the session the page shows while it is visible. */
function watchResponse(status: DevelopStatus, open: number | null, heartbeatMs = 20_000): Response {
  const enc = new TextEncoder();
  let stop: (() => void) | null = null;
  let beat: ReturnType<typeof setInterval> | undefined;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const write = (chunk: string) => {
        try {
          controller.enqueue(enc.encode(chunk));
        } catch {
          clearInterval(beat);
          stop?.();
        }
      };
      const send = (news: StatusNews) => write(`data: ${JSON.stringify(news)}\n\n`);
      beat = setInterval(() => write(": keepalive\n\n"), heartbeatMs);
      send({ type: "summary", summary: status.summary() });
      stop = status.watch(send, open);
    },
    cancel() {
      clearInterval(beat);
      stop?.();
    },
  });
  return new Response(stream, { headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache", connection: "keep-alive", "x-accel-buffering": "no" } });
}
