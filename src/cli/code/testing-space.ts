import { Database } from "bun:sqlite";
import { mkdir, mkdtemp, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgentRoutes } from "../../space/agents/api.ts";
import { DEVELOPER_AGENT } from "../../space/agents/builtin.ts";
import { type RunInfo, RunRegistry } from "../../space/agents/runs.ts";
import { SentMessages } from "../../space/agents/sent.ts";
import { SessionStore } from "../../space/agents/sessions.ts";
import type { ConversationList, ConversationView } from "../../space/conversations/types.ts";
import { createDevelopRoutes } from "../../space/develop/api.ts";
import { DevelopService, type SessionView } from "../../space/develop/service.ts";
import { DevelopStore } from "../../space/develop/store.ts";
import { LayoutStore } from "../../space/panel/layout.ts";
import { AppRegistry } from "../../space/panel/registry.ts";
import { RuntimeRegistry } from "../../space/runtimes/registry.ts";
import { fakeLiveBin } from "../../space/runtimes/testing-live.ts";
import { removeTemp } from "../../space/testing.ts";
import { workspacePaths } from "../../space/workspace.ts";
import { Client } from "../client.ts";
import { createCodeSpace } from "./space.ts";
import type { CodeSession, CodeView } from "./types.ts";

/**
 * A Space for the terminal chat's tests: the real chat and Develop routes with a stand-in Claude Code
 * (space/runtimes/testing-live.ts), behind a front that logs what is asked, loses answers and cuts streams. As
 * `box` it is a peer behind its hub: only what the hub forwards is there, and any other path is a stray.
 */

/** What the hub forwards of a peer (space/peers/api.ts), as far as the chat may ask for it. */
const FORWARDED = [
  /^(GET|POST) \/develop\/projects$/,
  /^GET \/develop\/dirs$/,
  /^POST \/develop\/sessions$/,
  /^GET \/permissions\/resolve$/,
  /^POST \/agents\/space\/developer\/(chat|warm)$/,
  /^GET \/agents\/space\/developer\/(runs|runs\/[^/]+|runs\/[^/]+\/events|sessions|sessions\/[^/]+|watch)$/,
  /^POST \/agents\/space\/developer\/runs\/[^/]+\/(stop|steer|approvals\/[^/]+)$/,
];
/** Of the hub itself. */
const HUBS_OWN = /^GET \/api\/(agents|conversations)$/;

export type Asked = { method: string; path: string; query: URLSearchParams; body: Record<string, unknown> };
/** What the front does with a request instead of answering as the Space did; null lets it pass. `lost`: the Space had it, its answer never arrives. */
type Fault = (asked: Asked) => Response | "lost" | null;

export async function testSpace(machine: string | null = null) {
  const home = await realpath(await mkdtemp(join(tmpdir(), "space-code-")));
  const ws = workspacePaths(join(home, "space"));
  const path = join(home, "work", "shop");
  await mkdir(path, { recursive: true });
  await mkdir(ws.apps, { recursive: true });
  // The stand-in keeps its transcripts below the home directory, each conversation under a name of its own.
  const env = { HOME: home, USERPROFILE: home, FAKE_LIVE_SESSION: "unique", FAKE_LIVE_RECORD: "1" };
  const before = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  Object.assign(process.env, env);
  const db = new Database(":memory:");
  const runs = new RunRegistry(db);
  const sessions = new SessionStore(db);
  const runtimes = new RuntimeRegistry({ default: "claude", runtimes: [{ name: "claude", kind: "claude-code", bin: fakeLiveBin("claude"), chatArgs: [] }] });
  const develop = new DevelopService({ store: new DevelopStore(db), runs, worktrees: { add: () => Promise.reject(new Error("not here")), get: () => undefined } });
  const routes = {
    ...createAgentRoutes({ ws, registry: new AppRegistry(), layout: new LayoutStore(db), sessions, runtimes, runs, home, develop }),
    ...createDevelopRoutes({ service: develop, sent: new SentMessages(db), callerApp: async () => null }),
  };
  const inner = Bun.serve({ port: 0, hostname: "127.0.0.1", idleTimeout: 0, routes, fetch: () => Response.json({ ok: false, error: "no such path" }, { status: 404 }) });

  const asked: Asked[] = [];
  const strays: string[] = [];
  const streams = new Set<{ path: string; cut: () => void }>();
  let fault: Fault = () => null;
  const state = { level: "ask", online: true };

  const conversations = async (): Promise<ConversationView[]> =>
    (await develop.views()).map((s: SessionView) => ({
      id: `${machine ? `${machine}/` : ""}00000000-0000-4000-8000-${String(s.id).padStart(12, "0")}`,
      machine, source: "develop", agent: DEVELOPER_AGENT, sid: s.sid, ref: s.id, app: null, title: s.title, state: s.state, runId: s.runId, unread: s.unread, pinned: s.pinned, archived: s.archived, parentId: null,
      createdAt: Date.parse(s.createdAt), lastActiveAt: Date.parse(s.lastActiveAt),
    }));

  async function answer(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const text = await req.text();
    const at = { method: req.method, path: url.pathname, query: url.searchParams, body: (text ? JSON.parse(text) : {}) as Record<string, unknown> };
    asked.push(at);
    const key = `${req.method} ${url.pathname}`;
    let path = url.pathname;
    if (machine && !HUBS_OWN.test(key)) {
      const prefix = `/api/peers/${machine}`;
      const rest = path.startsWith(prefix) ? path.slice(prefix.length) : "";
      if (!FORWARDED.some((r) => r.test(`${req.method} ${rest}`))) {
        strays.push(key);
        return Response.json({ ok: false, error: "no such path" }, { status: 404 });
      }
      path = `/api${rest}`;
    }
    const spoiled = fault({ ...at, path });
    if (spoiled instanceof Response) return spoiled;
    if (path === "/api/conversations") return Response.json({ ok: true, conversations: await conversations(), machines: machine ? [{ name: machine, online: state.online, heardAt: Date.now() }] : [] } satisfies ConversationList);
    if (path === "/api/permissions/resolve") return Response.json({ ok: true, resolved: { level: state.level } });
    const gone = new AbortController();
    const res = await fetch(`${inner.url.origin}${path}${url.search}`, { method: req.method, headers: { "content-type": "application/json" }, ...(text ? { body: text } : {}), signal: gone.signal });
    if (spoiled === "lost") {
      gone.abort();
      return new Response("bad gateway", { status: 502 });
    }
    if (path === "/api/agents") {
      const list = (await res.json()) as { agents: Record<string, unknown>[] };
      // A peer's Developer is not listed, its Engineer is.
      return Response.json(machine ? { ok: true, agents: list.agents.filter((a) => a.name !== "developer").map((a) => ({ ...a, id: `${machine}/${a.id}`, peer: machine })) } : list);
    }
    if (!res.body || !res.headers.get("content-type")?.startsWith("text/event-stream")) return new Response(res.body, { status: res.status, headers: res.headers });
    const reader = res.body.getReader();
    const stream = { path, cut: () => gone.abort() };
    streams.add(stream);
    const over = () => void streams.delete(stream);
    return new Response(
      new ReadableStream<Uint8Array>({
        async pull(out) {
          const next = await reader.read().catch(() => null);
          if (next?.value) return out.enqueue(next.value);
          over();
          out.close();
        },
        cancel() {
          over();
          gone.abort();
        },
      }),
      { headers: res.headers },
    );
  }
  const front = Bun.serve({ port: 0, hostname: "127.0.0.1", idleTimeout: 0, fetch: answer });
  const client = new Client({ url: front.url.origin, token: "", appToken: "" }, fetch);
  const opened: CodeSession[] = [];
  const code = createCodeSpace(client, { timing: { firstWaitMs: 10, maxWaitMs: 40, sendForMs: 400, answerMs: 20_000 } });

  return {
    machine, path, runs, develop, asked, strays, streams, state, client,
    code: {
      ...code,
      start: async (...a: Parameters<typeof code.start>) => keep(await code.start(...a)),
      resume: async (...a: Parameters<typeof code.resume>) => keep(await code.resume(...a)),
    },
    /** How often a route of the Space was asked, by its path's end. */
    count: (method: string, end: string) => asked.filter((a) => a.method === method && a.path.endsWith(end)).length,
    spoil: (f: Fault) => void (fault = f),
    heal: () => void (fault = () => null),
    /** Ask the Space itself, as the panel would. */
    panel: (method: string, path: string, body?: unknown) => fetch(`${inner.url.origin}/api${path}`, { method, headers: { "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) }),
    running: (): RunInfo[] => runs.list({ agent: DEVELOPER_AGENT }).filter((r) => r.status === "running"),
    async close() {
      for (const s of opened) s.close();
      await front.stop(true);
      await inner.stop(true);
      develop.close();
      await runs.shutdown(0);
      await runtimes.closeLive();
      db.close();
      for (const [k, v] of Object.entries(before)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      await removeTemp(home);
    },
  };
  function keep(s: CodeSession): CodeSession {
    opened.push(s);
    return s;
  }
}

/** The view once it is as asked for; each change is looked at. */
export function until(s: CodeSession, is: (v: CodeView) => boolean): Promise<CodeView> {
  return new Promise((resolve) => {
    const look = () => {
      if (!is(s.view())) return;
      off();
      resolve(s.view());
    };
    const off = s.subscribe(look);
    look();
  });
}
