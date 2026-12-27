import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RouteRequest } from "../http.ts";
import { LayoutStore } from "../panel/layout.ts";
import { AppRegistry } from "../panel/registry.ts";
import { liveFingerprint } from "../runtimes/live.ts";
import { claudeOnly } from "../runtimes/registry.ts";
import type { ChatCallbacks, ChatTurn } from "../runtimes/types.ts";
import { workspacePaths } from "../workspace.ts";
import { createAgentRoutes } from "./api.ts";
import { RunTokens } from "./run-tokens.ts";
import { RunRegistry } from "./runs.ts";
import { SessionStore } from "./sessions.ts";

/** `POST /api/agents/:app/:agent/warm`: the process it starts is the one the message then goes to (docs/runtimes.md#a-process-before-the-turn). */
async function setup() {
  const home = await realpath(await mkdtemp(join(tmpdir(), "space-warm-")));
  await mkdir(workspacePaths(home).apps, { recursive: true });
  const db = new Database(":memory:");
  const runs = new RunRegistry(db);
  const runtimes = claudeOnly(["false"]);
  const warmed: ChatTurn[] = [], turns: { turn: ChatTurn; cb: ChatCallbacks }[] = [];
  Object.assign(runtimes.get("claude")!, {
    warm: (turn: ChatTurn) => void warmed.push(turn),
    chat: (turn: ChatTurn, cb: ChatCallbacks) => (turns.push({ turn, cb }), { kill: () => cb.onFinish(null) }),
  });
  const asked: string[] = [];
  const routes = createAgentRoutes({
    ws: workspacePaths(home), registry: new AppRegistry(), layout: new LayoutStore(db), sessions: new SessionStore(db), runtimes, runs, runTokens: new RunTokens(runs), apiUrl: "http://127.0.0.1:1",
    callerApp: async (req) => req.headers.get("x-app"),
    develop: {
      turn: async (id) => (asked.push(`turn ${id}`), { ok: true, cwd: home, sid: null }),
      place: async (at) => (asked.push(`place ${JSON.stringify(at)}`), { ok: true, cwd: home, sid: null }),
      started: () => {},
      sessionStarted: () => {},
    },
  });
  const post = async (agent: string, what: "chat" | "warm", body: object, headers: Record<string, string> = {}) => {
    const route = routes[`/api/agents/:app/:agent/${what}`] as { POST: (r: RouteRequest) => Promise<Response> };
    const req = Object.assign(new Request("http://x/", { method: "POST", body: JSON.stringify(body), headers }), { params: { app: "space", agent } }) as unknown as RouteRequest;
    return route.POST(req);
  };
  return { runs, warmed, turns, asked, post };
}
const same = (a: ChatTurn, b: ChatTurn) => {
  expect(liveFingerprint(a)).toBe(liveFingerprint(b));
  expect([a.model, a.sessionId, a.permissionMode]).toEqual([b.model, b.sessionId, b.permissionMode]);
};

test("the process of a new conversation, and of one that goes on, is the one its message gets", async () => {
  const { runs, warmed, turns, post } = await setup();
  const r = await post("assistant", "warm", { interactive: true, permissionMode: "default" });
  expect(await r.json()).toEqual({ ok: true, warm: true });
  // No turn: no run, nothing in the lists.
  expect(runs.list({})).toEqual([]);
  await post("assistant", "chat", { message: "hi", interactive: true, permissionMode: "default" });
  same(warmed[0]!, turns[0]!.turn);
  expect(warmed[0]!.env?.SPACE_RUN_TOKEN).toStartWith("srt_");
  turns[0]!.cb.onSession?.("11111111-1111-4111-8111-111111111111");
  turns[0]!.cb.onFinish(null);
  const on = { sessionId: "11111111-1111-4111-8111-111111111111", interactive: true };
  await post("assistant", "warm", on);
  await post("assistant", "chat", { ...on, message: "more" });
  same(warmed[1]!, turns[1]!.turn);
  // A side question goes to a copy, without the conversation's token; a compaction to the conversation itself.
  turns[1]!.cb.onFinish(null);
  await post("assistant", "warm", { interactive: true });
  await post("assistant", "chat", { ...on, message: "why?", aside: true });
  expect(turns[2]!.turn).toMatchObject({ aside: true, fork: true, sessionId: on.sessionId });
  expect(turns[2]!.turn.env?.SPACE_RUN_TOKEN).toBeUndefined();
  await post("assistant", "chat", { ...on, command: "compact", message: "" });
  same(warmed[1]!, turns[3]!.turn);
  // The next new conversation has a token of its own.
  expect(liveFingerprint(warmed[2]!)).not.toBe(liveFingerprint(warmed[0]!));
});

test("the Developer's is started in the project's directory before its session is made, and takes no snapshot", async () => {
  const { warmed, turns, asked, post } = await setup();
  expect((await post("developer", "warm", { project: 3, interactive: true })).status).toBe(200);
  expect(asked).toEqual([`place {"project":3}`]);
  await post("developer", "chat", { develop: 7, message: "hi", interactive: true });
  same(warmed[0]!, turns[0]!.turn);
  await post("developer", "warm", { develop: 7, interactive: true });
  expect(asked.slice(1)).toEqual(["turn 7", `place {"session":7}`]);
  // A project is no place for a turn: that needs its session.
  expect((await post("developer", "chat", { project: 3, message: "hi", interactive: true })).status).toBe(400);
});

test("a one-shot turn and a copy have none to start; an app may not ask; nor for a command; a message is still required to chat", async () => {
  const { warmed, post } = await setup();
  expect(await (await post("assistant", "warm", {})).json()).toEqual({ ok: true, warm: false });
  expect((await post("assistant", "warm", { interactive: true }, { "x-app": "notes" })).status).toBe(403);
  expect((await post("assistant", "warm", { command: "compact", interactive: true })).status).toBe(400);
  expect((await post("assistant", "chat", { interactive: true })).status).toBe(400);
  expect(warmed).toEqual([]);
});
