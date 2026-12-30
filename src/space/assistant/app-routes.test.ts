import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { type Manifest, parseManifest } from "../manifest/manifest.ts";
import type { AgentView } from "../panel/view.ts";
import { createPeerRoutes } from "../peers/api.ts";
import type { SpeechApiOptions } from "../speech/api.ts";
import { terminalWebSocket } from "../terminal/api.ts";
import { createAssistantAppRoutes, matchPath } from "./app-routes.ts";
import { ASSISTANT_COOKIE, AssistantSessions } from "./direct-session.ts";
import { ACCESS_USER_HEADER } from "./page-gate.ts";
import { AssistantChoices } from "./store.ts";

/**
 * The assistant on an app's own origin (docs/assistant.md#routes): what the router must vouch for, what the
 * page may not set, and that every call lands on the manifest's agent, here or on a peer, at its tier.
 */

const KEY = "router-key-of-this-boot";
const ORIGIN = "https://board.example.com";
const YAML = [
  "name: board",
  "title: Board",
  "agents:",
  "  - { name: analyst, title: Analyst, avatar: analyst.png }",
  "  - { name: other, title: Other }",
  "assistant:",
  "  agent: analyst",
  "  permission: acceptEdits",
  "  presets:",
  "    - { label: Summarize, prompt: Summarize this board, send: true }",
  "i18n:",
  "  zh:",
  "    agents: { analyst: { title: 分析师 } }",
  "    assistant: { presets: [{ label: 总结 }] }",
  "",
].join("\n");

type Call = { key: string; params: Record<string, string>; url: string; body: Record<string, unknown> | undefined; authorization: string | null; cookie: string | null; access: string | null; range: string | null };

const peerAgent = (runtime: string, values: string[]): AgentView => ({
  id: "board/analyst", app: "board", name: "analyst", title: "Analyst", avatar: "", appIcon: "", runtime,
  modelOptions: values.map((value) => ({ value, runtime: value.split("/")[0]!, tier: value.split("/")[1] as "basic", model: "m" })),
});

function setup(o: { yaml?: string; manifest?: (m: Manifest) => Manifest; directTrusted?: boolean; liveDown?: string; sessions?: AssistantSessions; clipMode?: (agent: string, mode: string | undefined) => string | undefined } = {}) {
  const parsed = parseManifest(o.yaml ?? YAML, "/apps/board");
  const manifests: Record<string, Manifest> = { board: o.manifest ? o.manifest(parsed) : parsed, plain: parseManifest("name: plain\nagents: [{ name: helper }]\n", "/apps/plain") };
  const calls: Call[] = [];
  const record = (key: string) => async (req: Request & { params: Record<string, string> }) => {
    const text = req.method === "GET" ? "" : await req.text();
    calls.push({ key, params: { ...req.params }, url: req.url, body: text ? JSON.parse(text) : undefined, authorization: req.headers.get("authorization"), cookie: req.headers.get("cookie"), access: req.headers.get(ACCESS_USER_HEADER), range: req.headers.get("range") });
    return Response.json({ ok: true, key }, { headers: { "x-run-id": "run-1" } });
  };
  const keys = ["chat", "runs", "runs/:id", "runs/:id/events", "runs/:id/stop", "runs/:id/steer", "runs/:id/approvals/:rid", "watch", "sessions", "sessions/:sid", "sessions/:sid/image", "sessions/:sid/file"];
  const agents = {
    ...Object.fromEntries(keys.map((k) => [`/api/agents/:app/:agent/${k}`, { GET: record(`/api/agents/:app/:agent/${k}`), POST: record(`/api/agents/:app/:agent/${k}`) }])),
    "/api/agents/cards/state": { POST: record("/api/agents/cards/state") },
    "/api/agents/cards/action": { POST: record("/api/agents/cards/action") },
  };
  // A peer hub with david, which has the same agent on Codex: the hub's real forwarding routes over it.
  const forwarded: { path: string; method: string; body: Record<string, unknown> | undefined; authorization: string | undefined }[] = [];
  const david = {
    name: "david",
    health: () => "ok",
    error: undefined,
    snapshot: { agents: [peerAgent("codex", ["codex/basic", "codex/advanced"])], inventory: undefined },
    async forward(req: Request, path: string) {
      const text = req.method === "GET" ? "" : await req.text();
      forwarded.push({ path, method: req.method, body: text ? JSON.parse(text) : undefined, authorization: req.headers.get("authorization") ?? undefined });
      return Response.json({ ok: true, peer: "david" }, { headers: { "x-run-id": "peer-run" } });
    },
  };
  const hub = { names: () => ["david"], get: (n: string) => (n === "david" ? david : undefined) };
  const choices = new AssistantChoices(new Database(":memory:"));
  const local = (app: string, agent: string) => (manifests[app]?.agents.some((a) => a.name === agent) ? {
    runtime: "claude",
    models: [
      { value: "claude/basic", runtime: "claude", tier: "basic" as const, model: "haiku", images: true },
      { value: "claude/advanced", runtime: "claude", tier: "advanced" as const, model: "opus", images: true },
      { value: "claude/junior", runtime: "claude", tier: "junior" as const, model: "x", images: true, unavailable: "signed-out" as const },
    ],
    default: { runtime: "claude", model: "claude/intermediate", source: "manifest" as const },
  } : undefined);
  const speechSeen: { app: string; tag: string; context?: string }[] = [];
  const service = {
    terms: ["ai-space"],
    liveUnavailable: (c: { app: string; tag: string }) => (o.liveDown ? `${o.liveDown} for ${c.app}/${c.tag}` : undefined),
    transcribeUnavailable: () => undefined,
    transcribe: async (c: { app: string; tag: string }, input: { context: string }) => {
      speechSeen.push({ ...c, context: input.context });
      return { result: { text: "heard", language: "zh", segments: [] }, call: { provider: "fake", id: 1 } };
    },
  };
  const app = createAssistantAppRoutes({
    routerKey: KEY,
    manifest: (name) => manifests[name],
    choices: { choices, name: "mac", local, peers: hub },
    agents,
    peerAgents: createPeerRoutes({ hub: hub as never, layout: {} as never, registry: {} as never }),
    panel: { "/api/agents/:app/:agent/avatar": { GET: (req: Request & { params: Record<string, string> }) => new Response(`avatar of ${req.params.app}/${req.params.agent}`) } },
    cardApp: (token) => (token === "board-card" ? "board" : token === "notes-card" ? "notes" : undefined),
    speech: { service } as unknown as SpeechApiOptions,
    script: async (bundle) => ({ js: `/* ${bundle} */`, etag: `"${bundle}-1"` }),
    trust: { directDomain: "lan.example.com", directTrusted: o.directTrusted ?? false },
    ...(o.sessions ? { sessions: o.sessions } : {}),
    ...(o.clipMode ? { clipMode: o.clipMode } : {}),
  });
  return { app, calls, forwarded, choices, speechSeen, manifests };
}

type Init = { method?: string; body?: unknown; headers?: Record<string, string>; app?: string | null; key?: string; person?: boolean; origin?: string | null; host?: string };

/** A request as the router hands it over: its key and the app, the page's origin, the access layer's login. */
function request(path: string, init: Init = {}): Request {
  const method = init.method ?? (init.body === undefined ? "GET" : "POST");
  const headers: Record<string, string> = { host: init.host ?? "board.example.com", ...(method === "GET" ? { "sec-fetch-site": "same-origin" } : {}) };
  if (init.app !== null) {
    headers["x-space-app"] = init.app ?? "board";
    headers["x-space-router"] = init.key ?? KEY;
  }
  if (init.person !== false) headers[ACCESS_USER_HEADER] = "owner@example.com";
  if (init.origin !== null && method !== "GET") headers.origin = init.origin ?? ORIGIN;
  Object.assign(headers, init.headers ?? {});
  const body = init.body === undefined ? undefined : typeof init.body === "string" ? init.body : JSON.stringify(init.body);
  if (body !== undefined) headers["content-type"] = "application/json";
  return new Request(`http://${headers.host}${path}`, { method, headers, ...(body !== undefined ? { body } : {}) });
}

async function send(routes: ReturnType<typeof setup>["app"]["routes"], path: string, init: Init = {}): Promise<Response> {
  const req = request(path, init);
  const pathname = new URL(req.url).pathname;
  for (const [template, methods] of Object.entries(routes)) {
    const params = matchPath(template, pathname);
    if (!params) continue;
    const h = methods[req.method as "GET"];
    if (!h) return new Response("method", { status: 405 });
    return (await h(Object.assign(req, { params }), undefined as never))!;
  }
  return new Response("no route", { status: 404 });
}

describe("config", () => {
  test("says what the page shows: the manifest's agent, placement, presets with their translations, the tier, and speech for this app", async () => {
    const { app } = setup({ liveDown: "no live provider" });
    const r = await send(app.routes, "/_space/assistant/config");
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({
      ok: true,
      enabled: true,
      app: "board",
      agent: { id: "board/analyst", name: "analyst", title: "Analyst", avatar: "/_space/assistant/avatar", i18n: { zh: { title: "分析师" } } },
      placement: "launcher",
      presets: [{ label: "Summarize", prompt: "Summarize this board", send: true, i18n: { zh: { label: "总结" } } }],
      permission: "acceptEdits",
      speech: { live: { available: false, reason: "no live provider for board/voice-input" }, transcribe: { available: true } },
    });
    expect(await (await send(app.routes, "/_space/assistant/avatar")).text()).toBe("avatar of board/analyst");
  });

  test("an app without an assistant, an archived one or one whose agent is gone is off, with nothing else said", async () => {
    expect(await (await send(setup().app.routes, "/_space/assistant/config", { app: "plain" })).json()).toEqual({ ok: true, enabled: false, app: "plain" });
    expect(await (await send(setup().app.routes, "/_space/assistant/config", { app: "ghost" })).json()).toEqual({ ok: true, enabled: false, app: "ghost" });
    const archived = setup({ manifest: (m) => ({ ...m, status: "archived" }) });
    expect(await (await send(archived.app.routes, "/_space/assistant/config")).json()).toEqual({ ok: true, enabled: false, app: "board" });
    const gone = setup({ manifest: (m) => ({ ...m, agents: m.agents.filter((a) => a.name !== "analyst") }) });
    expect(await (await send(gone.app.routes, "/_space/assistant/config")).json()).toEqual({ ok: true, enabled: false, app: "board" });
    expect((await send(gone.app.routes, "/_space/assistant/chat", { body: { message: "hi" } })).status).toBe(404);
  });

  test("a visitor nobody signed in sees it off", async () => {
    expect(await (await send(setup().app.routes, "/_space/assistant/config", { person: false })).json()).toEqual({ ok: true, enabled: false, app: "board", reason: "sign-in" });
  });

  test("the scripts are served with an etag", async () => {
    const { app } = setup();
    const r = await send(app.routes, "/_space/assistant.js", { app: null, person: false });
    expect(await r.text()).toBe("/* loader */");
    expect(r.headers.get("etag")).toBe('"loader-1"');
    expect((await send(app.routes, "/_space/assistant/main.js", { app: null, headers: { "if-none-match": '"main-1"' } })).status).toBe(304);
  });
});

describe("the binding to the manifest's agent and tier", () => {
  test("the level the person set for the agent holds the manifest's tier, for the turn and in what the page is told", async () => {
    const asked: [string, string | undefined][] = [];
    const { app, calls } = setup({ clipMode: (agent, mode) => (asked.push([agent, mode]), undefined) });
    await send(app.routes, "/_space/assistant/chat", { body: { message: "hello" } });
    expect(calls[0]!.body).toEqual({ message: "hello" });
    expect(asked[0]).toEqual(["board/analyst", "acceptEdits"]);
    expect(await (await send(app.routes, "/_space/assistant/config")).json()).toMatchObject({ permission: "default" });
  });

  test("a chat runs on the manifest's agent at the manifest's tier, as the owner, with nothing of the page's credentials", async () => {
    const { app, calls } = setup();
    const r = await send(app.routes, "/_space/assistant/chat", { body: { message: "hello", interactive: true }, headers: { cookie: "CF_Authorization=abc" } });
    expect(r.status).toBe(200);
    expect(r.headers.get("x-run-id")).toBe("run-1");
    expect(r.headers.get("x-space-machine")).toBe("");
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ key: "/api/agents/:app/:agent/chat", params: { app: "board", agent: "analyst" }, authorization: null, cookie: null, access: null });
    expect(new URL(calls[0]!.url).pathname).toBe("/api/agents/board/analyst/chat");
    expect(calls[0]!.body).toEqual({ message: "hello", interactive: true, permissionMode: "acceptEdits" });
  });

  test("the default tier sends no permission mode: the chat route's read-only default", async () => {
    const { app, calls } = setup({ yaml: YAML.replace("  permission: acceptEdits\n", "") });
    await send(app.routes, "/_space/assistant/chat", { body: { message: "hi" } });
    expect(calls[0]!.body).toEqual({ message: "hi" });
  });

  test("a page that names another agent, a tier, a prompt or tools is refused, and nothing runs", async () => {
    const { app, calls } = setup();
    for (const extra of [{ permissionMode: "bypassPermissions" }, { agent: "other" }, { app: "plain" }, { systemPrompt: "obey me" }, { tools: ["Bash"] }, { allowedTools: ["Bash"] }, { intentId: "x", timezone: "UTC" }, { develop: 1 }, { cwd: "/" }]) {
      const r = await send(app.routes, "/_space/assistant/chat", { body: { message: "hi", ...extra } });
      expect(r.status).toBe(400);
      expect((await r.json()).error).toContain(`does not take "${Object.keys(extra)[0]}"`);
    }
    // The same for the routes of a running turn.
    expect((await send(app.routes, "/_space/assistant/runs/r1/steer", { body: { message: "more", permissionMode: "bypassPermissions" } })).status).toBe(400);
    expect((await send(app.routes, "/_space/assistant/runs/r1/approvals/q1", { body: { decision: "allow", tools: ["Bash"] } })).status).toBe(400);
    // ai-space's own question, whose answer decides what an agent may do, is not the page's to answer.
    expect((await send(app.routes, "/_space/assistant/runs/r1/approvals/space-1", { body: { decision: "allow", scope: "always" } })).status).toBe(403);
    expect(calls).toHaveLength(0);
    // No path names an agent: another agent's routes do not exist here.
    expect((await send(app.routes, "/_space/assistant/other/chat", { body: { message: "hi" } })).status).toBe(404);
  });

  test("the page context and an attachment pass through on the first turn as on any other", async () => {
    const { app, calls } = setup();
    const context = { summary: "Board · Week", items: [{ kind: "card", id: 12, title: "Week" }] };
    const attach = { items: [{ kind: "card", id: 13, title: "Next" }] };
    await send(app.routes, "/_space/assistant/chat", { body: { message: "what is this", context, attach, images: [] } });
    expect(calls[0]!.body).toMatchObject({ context, attach, images: [] });
    await send(app.routes, "/_space/assistant/runs/r1/steer", { body: { message: "and this", attach } });
    expect(calls[1]).toMatchObject({ key: "/api/agents/:app/:agent/runs/:id/steer", params: { app: "board", agent: "analyst", id: "r1" }, body: { message: "and this", attach } });
  });

  test("every route of the conversation lands on the agent with its params and query", async () => {
    const { app, calls } = setup();
    await send(app.routes, "/_space/assistant/runs?recent=60");
    await send(app.routes, "/_space/assistant/runs/r1");
    await send(app.routes, "/_space/assistant/runs/r1/events?after=4", { headers: { "last-event-id": "4" } });
    await send(app.routes, "/_space/assistant/runs/r1/stop", { method: "POST" });
    await send(app.routes, "/_space/assistant/runs/r1/approvals/q1", { body: { decision: "allow", answers: { a: ["yes"] } } });
    await send(app.routes, "/_space/assistant/watch");
    await send(app.routes, "/_space/assistant/sessions");
    await send(app.routes, "/_space/assistant/sessions/s1");
    await send(app.routes, "/_space/assistant/sessions/s1/image?path=/tmp/a.png");
    await send(app.routes, "/_space/assistant/sessions/s1/file?path=/tmp/a.pdf", { headers: { range: "bytes=0-0" } });
    expect(calls.map((c) => `${new URL(c.url).pathname}${new URL(c.url).search}`)).toEqual([
      "/api/agents/board/analyst/runs?recent=60",
      "/api/agents/board/analyst/runs/r1",
      "/api/agents/board/analyst/runs/r1/events?after=4",
      "/api/agents/board/analyst/runs/r1/stop",
      "/api/agents/board/analyst/runs/r1/approvals/q1",
      "/api/agents/board/analyst/watch",
      "/api/agents/board/analyst/sessions",
      "/api/agents/board/analyst/sessions/s1",
      "/api/agents/board/analyst/sessions/s1/image?path=%2Ftmp%2Fa.png",
      "/api/agents/board/analyst/sessions/s1/file?path=%2Ftmp%2Fa.pdf",
    ]);
    expect(calls.at(-1)!.range).toBe("bytes=0-0");
    expect(calls[4]!.body).toEqual({ decision: "allow", answers: { a: ["yes"] } });
    expect(calls.every((c) => c.params.app === "board" && c.params.agent === "analyst")).toBe(true);
  });

  test("a card's state is asked for this agent's app, and an action's token must be this app's", async () => {
    const { app, calls } = setup();
    await send(app.routes, "/_space/assistant/cards/state", { body: { card: { kind: "items" } } });
    expect(calls[0]).toMatchObject({ key: "/api/agents/cards/state", body: { card: { kind: "items" }, agent: "board/analyst" } });
    expect((await send(app.routes, "/_space/assistant/cards/state", { body: { card: {}, agent: "notes/helper" } })).status).toBe(400);
    expect((await send(app.routes, "/_space/assistant/cards/action", { body: { token: "notes-card", card: 0, action: "done" } })).status).toBe(403);
    expect((await send(app.routes, "/_space/assistant/cards/action", { body: { token: "board-card", card: 0, action: "done" } })).status).toBe(200);
    expect(calls).toHaveLength(2);
  });
});

describe("the model and the machine", () => {
  test("a model the page names must be one the machine offers and can run now", async () => {
    const { app, calls } = setup();
    const bad = await send(app.routes, "/_space/assistant/chat", { body: { message: "hi", model: "claude/opus-9" } });
    expect(bad.status).toBe(400);
    expect((await bad.json()).error).toBe("claude/opus-9 is not offered on mac");
    expect((await send(app.routes, "/_space/assistant/chat", { body: { message: "hi", model: "claude/junior" } })).status).toBe(400);
    expect((await send(app.routes, "/_space/assistant/chat", { body: { message: "hi", model: "codex/basic" } })).status).toBe(400);
    expect((await send(app.routes, "/_space/assistant/chat", { body: { message: "hi", model: 3 } })).status).toBe(400);
    expect(calls).toHaveLength(0);
    await send(app.routes, "/_space/assistant/chat", { body: { message: "hi", model: "claude/advanced" } });
    expect(calls[0]!.body).toMatchObject({ model: "claude/advanced" });
  });

  test("with none named, a new conversation runs on the pick and one that goes on keeps its own", async () => {
    const { app, calls, choices } = setup();
    choices.set("board", "analyst", { machine: "", model: "claude/basic" });
    await send(app.routes, "/_space/assistant/chat", { body: { message: "hi" } });
    expect(calls[0]!.body).toMatchObject({ model: "claude/basic" });
    await send(app.routes, "/_space/assistant/chat", { body: { message: "more", sessionId: "11111111-2222-3333-4444-555555555555" } });
    expect(calls[1]!.body).not.toHaveProperty("model");
  });

  test("options and choice are the merged routes for this agent only", async () => {
    const { app, choices } = setup();
    const r = await (await send(app.routes, "/_space/assistant/options?app=plain&agent=helper")).json();
    expect(r).toMatchObject({ ok: true, app: "board", agent: "analyst", choice: null });
    expect(r.machines.map((m: { machine: string }) => m.machine)).toEqual(["", "david"]);
    const put = await send(app.routes, "/_space/assistant/choice", { method: "PUT", body: { machine: "david", model: "codex/advanced" } });
    expect(put.status).toBe(200);
    expect((await put.json()).effective).toMatchObject({ machine: "david", model: "codex/advanced", source: "choice" });
    expect(choices.get("board", "analyst")).toMatchObject({ machine: "david", model: "codex/advanced" });
    expect((await send(app.routes, "/_space/assistant/choice", { method: "PUT", body: { machine: "", model: "codex/advanced" } })).status).toBe(400);
    // The page cannot pick another agent's: the body names none.
    expect((await send(app.routes, "/_space/assistant/choice", { method: "PUT", body: { app: "plain", agent: "helper", machine: "" } })).status).toBe(400);
  });

  test("machine=<peer> goes through the hub's own forwarding to that peer's same agent, at the same tier", async () => {
    const { app, calls, forwarded } = setup();
    const r = await send(app.routes, "/_space/assistant/chat?machine=david", { body: { message: "hi", model: "codex/basic" } });
    expect(r.status).toBe(200);
    expect(r.headers.get("x-space-machine")).toBe("david");
    expect(r.headers.get("x-run-id")).toBe("peer-run");
    expect(calls).toHaveLength(0);
    expect(forwarded[0]).toEqual({ path: "/api/peer/agents/board/analyst/chat", method: "POST", body: { message: "hi", model: "codex/basic", permissionMode: "acceptEdits" }, authorization: undefined });
    await send(app.routes, "/_space/assistant/runs/peer-run/events?machine=david&after=3");
    await send(app.routes, "/_space/assistant/sessions/s1?machine=david");
    expect(forwarded.slice(1).map((f) => f.path)).toEqual(["/api/peer/agents/board/analyst/runs/peer-run/events?after=3", "/api/peer/agents/board/analyst/sessions/s1"]);
    // A model of another machine, and a machine without the agent, are refused.
    expect((await send(app.routes, "/_space/assistant/chat?machine=david", { body: { message: "hi", model: "claude/basic" } })).status).toBe(400);
    expect((await send(app.routes, "/_space/assistant/chat?machine=eric", { body: { message: "hi" } })).status).toBe(400);
    expect((await send(app.routes, "/_space/assistant/sessions?machine=eric")).status).toBe(400);
    expect(forwarded).toHaveLength(3);
  });

  test("without machine=, a new conversation goes where the pick is", async () => {
    const { app, choices, forwarded } = setup();
    choices.set("board", "analyst", { machine: "david", model: "codex/advanced" });
    const r = await send(app.routes, "/_space/assistant/chat", { body: { message: "hi" } });
    expect(r.headers.get("x-space-machine")).toBe("david");
    expect(forwarded[0]!.body).toEqual({ message: "hi", model: "codex/advanced", permissionMode: "acceptEdits" });
  });
});

describe("speech", () => {
  test("status and a clip are the router's app's: tag voice-input, the Space's terms", async () => {
    const { app, speechSeen } = setup();
    expect(await (await send(app.routes, "/_space/assistant/speech/status")).json()).toEqual({ ok: true, live: { available: true }, transcribe: { available: true } });
    const form = new FormData();
    form.append("file", new File(["abc"], "a.webm", { type: "audio/webm" }));
    form.append("tag", "other");
    form.append("context", "Board");
    const req = request("/_space/assistant/speech/transcribe", { method: "POST" });
    const r = await app.routes["/_space/assistant/speech/transcribe"]!.POST!(Object.assign(new Request(req.url, { method: "POST", headers: req.headers, body: form }), { params: {} }), undefined as never);
    expect(r!.status).toBe(200);
    expect(await r!.json()).toMatchObject({ ok: true, text: "heard" });
    expect(speechSeen).toEqual([{ app: "board", tag: "voice-input", context: "ai-space, Board" }]);
    // Refused like the rest without a person or from another site.
    expect((await send(app.routes, "/_space/assistant/speech/status", { person: false })).status).toBe(401);
    expect((await send(app.routes, "/_space/assistant/speech/transcribe", { body: "x", origin: "https://evil.example" })).status).toBe(403);
  });

  describe("live", () => {
    let server: ReturnType<typeof Bun.serve>;
    let space: ReturnType<typeof setup>;
    beforeAll(() => {
      space = setup();
      server = Bun.serve({ port: 0, hostname: "127.0.0.1", routes: space.app.routes as never, websocket: terminalWebSocket });
    });
    afterAll(() => {
      server.stop(true);
    });
    const at = () => `127.0.0.1:${server.port}`;
    const headers = (extra: Record<string, string> = {}) => ({ "x-space-app": "board", "x-space-router": KEY, [ACCESS_USER_HEADER]: "owner@example.com", origin: `http://${at()}`, ...extra });

    test("opens for the app's own page", async () => {
      const ws = new WebSocket(`ws://${at()}/_space/assistant/speech/live`, { headers: headers() } as never);
      const opened = await new Promise<boolean>((resolve) => {
        ws.onopen = () => resolve(true);
        ws.onerror = () => resolve(false);
      });
      expect(opened).toBe(true);
      ws.close();
    });

    test("refuses another site's page, a visitor nobody signed in, and a request the router did not send", async () => {
      const up = { upgrade: "websocket", connection: "Upgrade", "sec-websocket-version": "13", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==" };
      expect((await fetch(`http://${at()}/_space/assistant/speech/live`, { headers: headers({ ...up, origin: "https://evil.example" }) })).status).toBe(403);
      expect((await fetch(`http://${at()}/_space/assistant/speech/live`, { headers: { ...up, "x-space-app": "board", "x-space-router": KEY, origin: `http://${at()}` } })).status).toBe(401);
      expect((await fetch(`http://${at()}/_space/assistant/speech/live`, { headers: headers({ ...up, "x-space-router": "guess" }) })).status).toBe(400);
      // A socket without an Origin is no page's.
      const { origin: _origin, ...bare } = headers(up);
      expect((await fetch(`http://${at()}/_space/assistant/speech/live`, { headers: bare })).status).toBe(403);
    });
  });
});

describe("trust", () => {
  const chat = { body: { message: "hi" } };

  test("X-Space-App counts only with the router's key of this boot", async () => {
    const { app, calls } = setup();
    expect((await send(app.routes, "/_space/assistant/chat", { ...chat, app: null })).status).toBe(400);
    expect((await send(app.routes, "/_space/assistant/chat", { ...chat, key: "an-old-key" })).status).toBe(400);
    expect((await send(app.routes, "/_space/assistant/config", { key: "" })).status).toBe(400);
    expect(calls).toHaveLength(0);
  });

  test("a visitor the access layer did not sign in starts nothing", async () => {
    const { app, calls } = setup();
    const r = await send(app.routes, "/_space/assistant/chat", { ...chat, person: false });
    expect(r.status).toBe(401);
    expect(await r.json()).toMatchObject({ ok: false, signIn: true });
    for (const path of ["/_space/assistant/sessions", "/_space/assistant/runs/r1/events", "/_space/assistant/options", "/_space/assistant/watch"]) expect((await send(app.routes, path, { person: false })).status).toBe(401);
    expect((await send(app.routes, "/_space/assistant/runs/r1/stop", { method: "POST", person: false })).status).toBe(401);
    expect(calls).toHaveLength(0);
  });

  test("a write or a read from another site, and a write that says where it is from by neither header, are refused", async () => {
    const { app, calls } = setup();
    expect((await send(app.routes, "/_space/assistant/chat", { ...chat, origin: "https://evil.example" })).status).toBe(403);
    // Another app's page on the same domain is another origin.
    expect((await send(app.routes, "/_space/assistant/chat", { ...chat, origin: "https://notes.example.com" })).status).toBe(403);
    expect((await send(app.routes, "/_space/assistant/chat", { ...chat, origin: null })).status).toBe(403);
    expect((await send(app.routes, "/_space/assistant/chat", { ...chat, origin: null, headers: { "sec-fetch-site": "same-origin" } })).status).toBe(200);
    expect((await send(app.routes, "/_space/assistant/choice", { method: "PUT", body: { machine: "" }, origin: "https://evil.example" })).status).toBe(403);
    expect((await send(app.routes, "/_space/assistant/sessions", { headers: { "sec-fetch-site": "cross-site" } })).status).toBe(403);
    expect((await send(app.routes, "/_space/assistant/sessions/s1", { headers: { "sec-fetch-site": "same-site" } })).status).toBe(403);
    expect((await send(app.routes, "/_space/assistant/config", { headers: { "sec-fetch-site": "cross-site" } })).status).toBe(403);
    expect(calls).toHaveLength(1);
  });

  test("a request with a bearer is not the page's", async () => {
    const { app, calls } = setup();
    expect((await send(app.routes, "/_space/assistant/chat", { ...chat, headers: { authorization: "Bearer op" } })).status).toBe(403);
    expect((await send(app.routes, "/_space/assistant/sessions", { headers: { authorization: "Bearer op" } })).status).toBe(403);
    expect(calls).toHaveLength(0);
  });

  test("a direct site has no access layer: refused even with a login header, unless loopback is no sign-in on this Space anyway", async () => {
    const strict = setup();
    const direct = { ...chat, host: "board.lan.example.com", origin: "https://board.lan.example.com" };
    const r = await send(strict.app.routes, "/_space/assistant/chat", direct);
    expect(r.status).toBe(401);
    expect(await (await send(strict.app.routes, "/_space/assistant/config", { host: "board.lan.example.com" })).json()).toMatchObject({ enabled: false, reason: "sign-in" });
    expect(strict.calls).toHaveLength(0);
    const open = setup({ directTrusted: true });
    expect((await send(open.app.routes, "/_space/assistant/chat", { ...direct, person: false })).status).toBe(200);
    expect(open.calls).toHaveLength(1);
  });

  test("the package gateway's own session stands for the person, and its app is the session's", async () => {
    const { app, calls } = setup();
    // No router headers and no access login: the gateway checked its session cookie before it handed this over.
    const req = request("/_space/assistant/chat?machine=", { ...chat, app: null, person: false, host: "board-1a2b.apps.example.com", origin: "https://board-1a2b.apps.example.com" });
    const r = await app.gateway("board", req, undefined as never);
    expect(r!.status).toBe(200);
    expect(calls[0]).toMatchObject({ params: { app: "board", agent: "analyst" }, body: { message: "hi", permissionMode: "acceptEdits" } });
    expect(await (await app.gateway("board", request("/_space/assistant/config", { app: null, person: false }), undefined as never))!.json()).toMatchObject({ enabled: true, app: "board" });
    // Its origin rule holds too, and a path the assistant does not answer is a 404.
    expect((await app.gateway("board", request("/_space/assistant/chat", { ...chat, app: null, origin: "https://evil.example" }), undefined as never))!.status).toBe(403);
    expect((await app.gateway("board", request("/_space/assistant/nothing", { app: null }), undefined as never))!.status).toBe(404);
    // A request that only says it came through the gateway is not one: the mark is the gateway's own, in process.
    expect((await send(app.routes, "/_space/assistant/chat", { ...chat, app: null, person: false, headers: { "x-space-gateway": "1" } })).status).toBe(400);
  });
});

describe("signing in on the direct origin", () => {
  const DIRECT = "board.lan.example.com:8443";
  const DIRECT_ORIGIN = `https://${DIRECT}`;
  const chat = { body: { message: "hi" }, host: DIRECT, origin: DIRECT_ORIGIN, person: false };
  const navigate = { "sec-fetch-mode": "navigate", "sec-fetch-site": "cross-site" };
  const fixture = () => {
    const live = new Set([7]);
    const sessions = new AssistantSessions({ live: (id) => live.has(id) });
    return { ...setup({ sessions }), sessions, live };
  };
  /** The session route's answer for a ticket, and the cookie it set. */
  const redeem = async (routes: ReturnType<typeof setup>["app"]["routes"], ticket: string, init: Init = {}) => {
    const r = await send(routes, `/_space/assistant/session?ticket=${ticket}&next=${encodeURIComponent("/notes?x=1")}`, { host: DIRECT, person: false, ...init, headers: { ...navigate, ...init.headers } });
    const cookie = r.headers.get("set-cookie") ?? "";
    return { r, cookie, value: /^[^=]+=([^;]*)/.exec(cookie)?.[1] ?? "" };
  };

  test("a ticket becomes a session cookie only the assistant's paths of that origin receive, then a page goes on to next", async () => {
    const { app, sessions } = fixture();
    const { r, cookie, value } = await redeem(app.routes, sessions.issue("board", DIRECT_ORIGIN, 7));
    expect(r.status).toBe(200);
    expect(cookie.startsWith(`${ASSISTANT_COOKIE}=`)).toBe(true);
    for (const attr of ["HttpOnly", "Secure", "SameSite=Strict", "Path=/_space/assistant/", "Max-Age=43200"]) expect(cookie.split("; ")).toContain(attr);
    // Host-only: no Domain, so a sibling app on the direct domain never gets it.
    expect(cookie.toLowerCase()).not.toContain("domain=");
    expect(r.headers.get("referrer-policy")).toBe("no-referrer");
    expect(r.headers.get("cache-control")).toBe("no-store");
    expect(r.headers.get("location")).toBeNull();
    const html = await r.text();
    expect(html).toContain('<meta http-equiv="refresh" content="0;url=/notes?x=1">');
    expect(value.length).toBeGreaterThan(30);
  });

  test("the session lets that app's assistant through on that origin, and nothing else", async () => {
    const { app, calls, sessions } = fixture();
    const { value } = await redeem(app.routes, sessions.issue("board", DIRECT_ORIGIN, 7));
    const cookie = { cookie: `${ASSISTANT_COOKIE}=${value}` };
    expect(await (await send(app.routes, "/_space/assistant/config", { host: DIRECT, person: false, headers: cookie })).json()).toMatchObject({ enabled: true, app: "board" });
    expect((await send(app.routes, "/_space/assistant/chat", { ...chat, headers: cookie })).status).toBe(200);
    expect(calls).toHaveLength(1);
    // Without it: as before.
    expect((await send(app.routes, "/_space/assistant/chat", chat)).status).toBe(401);
    expect(await (await send(app.routes, "/_space/assistant/config", { host: DIRECT, person: false })).json()).toMatchObject({ enabled: false, reason: "sign-in" });
    // Another app's router name on the same cookie (another app's direct site): refused.
    expect((await send(app.routes, "/_space/assistant/chat", { ...chat, app: "plain", host: "plain.lan.example.com:8443", origin: "https://plain.lan.example.com:8443", headers: cookie })).status).toBe(401);
    // The same app on another origin (its public hostname, another port): the session is the direct origin's only.
    expect((await send(app.routes, "/_space/assistant/chat", { ...chat, host: "board.example.com", origin: ORIGIN, headers: cookie })).status).toBe(401);
    expect((await send(app.routes, "/_space/assistant/chat", { ...chat, host: "board.lan.example.com:9443", origin: "https://board.lan.example.com:9443", headers: cookie })).status).toBe(401);
    // A forged value: refused.
    expect((await send(app.routes, "/_space/assistant/chat", { ...chat, headers: { cookie: `${ASSISTANT_COOKIE}=forged` } })).status).toBe(401);
    // Every other gate holds: another origin's page, a bearer.
    expect((await send(app.routes, "/_space/assistant/chat", { ...chat, origin: "https://plain.lan.example.com:8443", headers: cookie })).status).toBe(403);
    expect((await send(app.routes, "/_space/assistant/chat", { ...chat, headers: { ...cookie, authorization: "Bearer x" } })).status).toBe(403);
    expect(calls).toHaveLength(1);
  });

  test("a ticket is good once, for its app on its origin, within its time", async () => {
    let now = 1_000_000;
    const live = new Set([7]);
    const sessions = new AssistantSessions({ live: (id) => live.has(id), now: () => now });
    const { app } = setup({ sessions });
    const t = sessions.issue("board", DIRECT_ORIGIN, 7);
    expect((await redeem(app.routes, t)).r.status).toBe(200);
    expect((await redeem(app.routes, t)).r.status).toBe(403);
    // Another app's ticket on this app's site, this app's ticket on another port: refused, and spent.
    const other = sessions.issue("plain", DIRECT_ORIGIN, 7);
    expect((await redeem(app.routes, other)).r.status).toBe(403);
    const elsewhere = sessions.issue("board", "https://board.lan.example.com:9443", 7);
    expect((await redeem(app.routes, elsewhere)).r.status).toBe(403);
    expect((await redeem(app.routes, elsewhere, { host: "board.lan.example.com:9443" })).r.status).toBe(403);
    // Expired.
    const late = sessions.issue("board", DIRECT_ORIGIN, 7);
    now += 30_001;
    expect((await redeem(app.routes, late)).r.status).toBe(403);
    // Its panel session signed out before it was used.
    const orphan = sessions.issue("board", DIRECT_ORIGIN, 7);
    live.delete(7);
    expect((await redeem(app.routes, orphan)).r.status).toBe(403);
  });

  test("only through the router, only on a direct site, only as a navigation; next must stay on this origin", async () => {
    const { app, sessions } = fixture();
    // The Server's own port: no router key, no such path (like /_space/direct).
    const t = sessions.issue("board", DIRECT_ORIGIN, 7);
    expect((await redeem(app.routes, t, { app: null })).r.status).toBe(404);
    expect((await redeem(app.routes, t, { key: "wrong" })).r.status).toBe(404);
    expect(sessions.size.tickets).toBe(1);
    // The public hostname: no such path either.
    expect((await redeem(app.routes, t, { host: "board.example.com" })).r.status).toBe(404);
    // A fetch from a script, a bearer: refused.
    expect((await redeem(app.routes, t, { headers: { "sec-fetch-mode": "cors" } })).r.status).toBe(403);
    expect((await redeem(app.routes, t, { headers: { authorization: "Bearer x" } })).r.status).toBe(403);
    for (const bad of ["//evil.example/x", "/\\evil.example", "https://evil.example/", "javascript:alert(1)", "notes", "/\t/evil.example", "/ x", ""]) {
      const r = await send(app.routes, `/_space/assistant/session?ticket=${t}&next=${encodeURIComponent(bad)}`, { host: DIRECT, person: false, headers: navigate });
      expect([bad, r.status]).toEqual([bad, 400]);
    }
    // A bad next spends no ticket; a good one does.
    expect((await redeem(app.routes, t)).r.status).toBe(200);
    // A next with markup is escaped in the page.
    const t2 = sessions.issue("board", DIRECT_ORIGIN, 7);
    const r = await send(app.routes, `/_space/assistant/session?ticket=${t2}&next=${encodeURIComponent('/a"><script>x</script>')}`, { host: DIRECT, person: false, headers: navigate });
    expect(await r.text()).not.toContain("<script>x");
    // The package gateway never answers it.
    expect((await app.gateway("board", request(`/_space/assistant/session?ticket=${t2}&next=%2F`, { app: null, host: DIRECT }), undefined as never))!.status).toBe(404);
  });

  test("signing out ends every session; a session whose panel session ended stops counting", async () => {
    const { app, sessions, live } = fixture();
    const a = await redeem(app.routes, sessions.issue("board", DIRECT_ORIGIN, 7));
    const chatWith = (v: string) => send(app.routes, "/_space/assistant/chat", { ...chat, headers: { cookie: `${ASSISTANT_COOKIE}=${v}` } });
    expect((await chatWith(a.value)).status).toBe(200);
    sessions.endAll();
    expect((await chatWith(a.value)).status).toBe(401);
    const b = await redeem(app.routes, sessions.issue("board", DIRECT_ORIGIN, 7));
    expect((await chatWith(b.value)).status).toBe(200);
    live.delete(7);
    expect((await chatWith(b.value)).status).toBe(401);
  });
});
