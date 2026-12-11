import { bodyFields } from "../decode.ts";
import type { AppRegistry } from "../panel/registry.ts";
import type { Workspace } from "../workspace.ts";
import { type MemoryScope, INDEX_MAX_CHARS, INDEX_MAX_LINES, MEMORY_FILE_MAX_BYTES, MEMORY_INDEX, MemoryError, deleteMemory, listMemory, memoryDir, readMemory, writeMemory } from "./memory.ts";

/**
 * HTTP surface of the agents' memory (docs/app-spec.md#memory), shaped as a Bun.serve `routes` table.
 * Owner routes: the panel's Settings › Memory and `space memory`.
 *
 *   GET    /api/memory                          the scopes: shared, then each app whose agents keep `memory: app` or
 *                                               that has a memory directory; with the directory, file count and agents
 *   GET    /api/memory/shared                   the scope's files (index first) and limits
 *   GET    /api/memory/shared/:file             { name, text }
 *   PUT    /api/memory/shared/:file             { text } → write the file whole (at most 64 KB)
 *   DELETE /api/memory/shared/:file             delete it and its line in MEMORY.md
 *   …and the same under /api/memory/apps/:app for an app's own memory.
 *
 * A file is a flat `.md` name in the directory, never a path, and never a link (memory.ts `memoryPath`).
 */

export type MemoryApiOptions = {
  ws: Pick<Workspace, "home" | "data">;
  registry: AppRegistry;
  /** The built-in agents that keep the workspace memory, by id (agents/builtin.ts `BUILTIN_MEMORY`). */
  builtinShared: string[];
};

/** One scope as `GET /api/memory` lists it. */
export type MemoryScopeView = { scope: "shared" | "app"; app?: string; title?: string; i18n?: Record<string, { title?: string }>; dir: string; files: number; agents: string[] };

type Handler = (req: Request & { params: Record<string, string> }) => Response | Promise<Response>;

export function createMemoryRoutes(opts: MemoryApiOptions): Record<string, Partial<Record<"GET" | "PUT" | "DELETE", Handler>>> {
  const { ws, registry } = opts;

  /** The scope a request names; a 404 for an app this space does not have. */
  const scopeOf = (req: Request & { params: Record<string, string> }): MemoryScope => {
    const app = req.params.app;
    if (app === undefined) return { kind: "shared" };
    if (!registry.get(app)) throw new MemoryError(`unknown app: ${app}`, 404);
    return { kind: "app", app };
  };

  const wrap = (h: Handler): Handler => async (req) => {
    try {
      return await h(req);
    } catch (e) {
      return e instanceof MemoryError ? error(e.status, e.message) : error(400, (e as Error).message ?? String(e));
    }
  };

  const scopes = async (): Promise<MemoryScopeView[]> => {
    const shared: string[] = [...opts.builtinShared];
    const apps: MemoryScopeView[] = [];
    for (const { manifest } of registry.list()) {
      if (manifest.status === "archived") continue;
      for (const a of manifest.agents) if (a.memory === "shared") shared.push(`${manifest.app}/${a.name}`);
      const own = manifest.agents.filter((a) => a.memory === "app").map((a) => `${manifest.app}/${a.name}`);
      const dir = memoryDir(ws, { kind: "app", app: manifest.app });
      const files = (await listMemory(dir)).length;
      if (!own.length && !files) continue;
      apps.push({ scope: "app", app: manifest.app, ...(manifest.title ? { title: manifest.title } : {}), ...(manifest.i18n ? { i18n: Object.fromEntries(Object.entries(manifest.i18n).map(([l, t]) => [l, { ...(t.title ? { title: t.title } : {}) }])) } : {}), dir, files, agents: own });
    }
    const dir = memoryDir(ws, { kind: "shared" });
    return [{ scope: "shared", dir, files: (await listMemory(dir)).length, agents: shared }, ...apps.sort((a, b) => a.app!.localeCompare(b.app!))];
  };

  const scopeView = async (req: Request & { params: Record<string, string> }) => {
    const scope = scopeOf(req);
    const dir = memoryDir(ws, scope);
    return json({ ok: true, scope: scope.kind, ...(scope.kind === "app" ? { app: scope.app } : {}), dir, index: MEMORY_INDEX, limits: { indexLines: INDEX_MAX_LINES, indexChars: INDEX_MAX_CHARS, fileBytes: MEMORY_FILE_MAX_BYTES }, files: await listMemory(dir) });
  };

  const file: Partial<Record<"GET" | "PUT" | "DELETE", Handler>> = {
    GET: wrap(async (req) => {
      const name = req.params.file ?? "";
      return json({ ok: true, name, text: await readMemory(memoryDir(ws, scopeOf(req)), name) });
    }),
    PUT: wrap(async (req) => {
      const body = await bodyFields(req);
      if (typeof body?.text !== "string") return error(400, "text is required");
      const name = req.params.file ?? "";
      await writeMemory(memoryDir(ws, scopeOf(req)), name, body.text);
      return json({ ok: true, name });
    }),
    DELETE: wrap(async (req) => {
      const name = req.params.file ?? "";
      await deleteMemory(memoryDir(ws, scopeOf(req)), name);
      return json({ ok: true, name });
    }),
  };

  return {
    "/api/memory": { GET: wrap(async () => json({ ok: true, scopes: await scopes() })) },
    "/api/memory/shared": { GET: wrap(scopeView) },
    "/api/memory/shared/:file": file,
    "/api/memory/apps/:app": { GET: wrap(scopeView) },
    "/api/memory/apps/:app/:file": file,
  };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
}

function error(status: number, message: string): Response {
  return json({ ok: false, error: message }, status);
}
