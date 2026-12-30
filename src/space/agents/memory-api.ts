import { bodyFields } from "../decode.ts";
import type { AppRegistry } from "../panel/registry.ts";
import type { Workspace } from "../workspace.ts";
import { type MemoryScope, INDEX_MAX_CHARS, INDEX_MAX_LINES, MEMORY_FILE_MAX_BYTES, MEMORY_INDEX, MemoryError, deleteMemory, listMemory, memoryDir, readMemory, writeMemory } from "./memory.ts";
import type { MemorySync } from "./memory-sync.ts";
import { error, json, type Handler } from "../http.ts";

/**
 * HTTP surface of the agents' memory (docs/app-spec.md#memory), shaped as a Bun.serve `routes` table.
 * Owner routes: the panel's Settings › Memory and `space memory`.
 *
 *   GET    /api/memory                          the scopes: shared, then each app whose agents keep `memory: app` or
 *                                               that has a memory directory; with the directory, file count and agents
 *   GET    /api/memory/shared                   the scope's files (index first, local/ last) and limits
 *   GET    /api/memory/shared/:file             { name, text, hash }; `:file` may be `local%2F<name>.md`
 *   PUT    /api/memory/shared/:file             { text, base? } → write the file whole (at most 64 KB); MEMORY.md is generated,
 *                                               refused. `base` is the `hash` the text was edited from, or null for a file
 *                                               that must not exist yet: 409 when the file is another by now
 *   DELETE /api/memory/shared/:file             delete it; the index is generated again
 *   …and the same under /api/memory/apps/:app for an app's own memory.
 *   GET    /api/memory/sync                     the workspace memory's sync with the peers (memory-sync.ts): peers, held, conflicts
 *   POST   /api/memory/sync                     run a round now and answer its status
 *   POST   /api/memory/sync/approve             { file } → let the held versions of the file travel as they are
 *
 * A file is a flat `.md` name in the directory or under its `local/`, never another path, and never a link
 * (memory.ts `memoryPath`).
 */

export type MemoryApiOptions = {
  ws: Pick<Workspace, "home" | "data">;
  registry: AppRegistry;
  /** The built-in agents that keep the workspace memory, by id (agents/builtin.ts `BUILTIN_MEMORY`). */
  builtinShared: string[];
  /** This machine's name (`SPACE_NAME`): the index lists the facts whose `machine:` names it, or none. */
  machine?: string;
  /** The hub's sync of the workspace memory; absent on a Space without peers. */
  sync?: MemorySync;
};

/** One scope as `GET /api/memory` lists it. */
export type MemoryScopeView = { scope: "shared" | "app"; app?: string; title?: string; i18n?: Record<string, { title?: string }>; dir: string; files: number; agents: string[] };

/** What a save is checked against: the text as it was read. */
const hashOf = (text: string) => new Bun.CryptoHasher("sha256").update(text).digest("hex");

/** The file's hash, or null when there is no such file. */
async function currentHash(dir: string, name: string): Promise<string | null> {
  try {
    return hashOf(await readMemory(dir, name));
  } catch (e) {
    if (e instanceof MemoryError && e.status === 404) return null;
    throw e;
  }
}

export function createMemoryRoutes(opts: MemoryApiOptions): Record<string, Partial<Record<"GET" | "PUT" | "POST" | "DELETE", Handler>>> {
  const { ws, registry, machine } = opts;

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
    return json({ ok: true, scope: scope.kind, ...(scope.kind === "app" ? { app: scope.app } : {}), dir, index: MEMORY_INDEX, ...(machine ? { machine } : {}), limits: { indexLines: INDEX_MAX_LINES, indexChars: INDEX_MAX_CHARS, fileBytes: MEMORY_FILE_MAX_BYTES }, files: await listMemory(dir, machine) });
  };

  const file: Partial<Record<"GET" | "PUT" | "DELETE", Handler>> = {
    GET: wrap(async (req) => {
      const name = req.params.file ?? "";
      const text = await readMemory(memoryDir(ws, scopeOf(req)), name);
      return json({ ok: true, name, text, hash: hashOf(text) });
    }),
    PUT: wrap(async (req) => {
      const body = await bodyFields(req);
      if (typeof body?.text !== "string") return error(400, "text is required");
      if (body.base !== undefined && body.base !== null && typeof body.base !== "string") return error(400, "base is a hash or null");
      const name = req.params.file ?? "";
      const dir = memoryDir(ws, scopeOf(req));
      if (body.base !== undefined) {
        const now = await currentHash(dir, name);
        if (now !== body.base) return json({ ok: false, code: now === null ? "deleted" : "changed", error: now === null ? `${name} was deleted meanwhile` : `${name} was changed meanwhile` }, { status: 409 });
      }
      await writeMemory(dir, name, body.text, machine);
      return json({ ok: true, name, hash: hashOf(body.text) });
    }),
    DELETE: wrap(async (req) => {
      const name = req.params.file ?? "";
      await deleteMemory(memoryDir(ws, scopeOf(req)), name, machine);
      return json({ ok: true, name });
    }),
  };

  /** Not a hub: the routes say so instead of a 404, so `space memory sync` can tell the two apart. */
  const noSync = () => json({ ok: true, hub: false, machine: machine ?? "", dir: memoryDir(ws, { kind: "shared" }), peers: [], held: [], conflicts: [] });

  return {
    "/api/memory": { GET: wrap(async () => json({ ok: true, scopes: await scopes() })) },
    "/api/memory/sync": {
      GET: wrap(async () => (opts.sync ? json({ ok: true, ...(await opts.sync.status()) }) : noSync())),
      POST: wrap(async () => (opts.sync ? json({ ok: true, ...(await opts.sync.sync()) }) : noSync())),
    },
    "/api/memory/sync/approve": {
      POST: wrap(async (req) => {
        const body = await bodyFields(req);
        if (typeof body?.file !== "string" || !body.file) return error(400, "file is required");
        if (!opts.sync) return error(409, "this Space syncs no memory: it lists no peers");
        const approved = await opts.sync.approve(body.file);
        if (!approved) return error(404, `${body.file} is not held back`);
        return json({ ok: true, file: body.file, approved });
      }),
    },
    "/api/memory/shared": { GET: wrap(scopeView) },
    "/api/memory/shared/:file": file,
    "/api/memory/apps/:app": { GET: wrap(scopeView) },
    "/api/memory/apps/:app/:file": file,
  };
}
