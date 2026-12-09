import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import type { ChatCallbacks, ChatTurn, RuntimeAdapter, SteerInput } from "../runtimes/types.ts";
import { sessionReplyPort } from "./inbox-reply.ts";
import { RunRegistry } from "./runs.ts";

/** A live runtime stand-in: steering is recorded, an answer resolves the request. */
function harness() {
  const runs = new RunRegistry(new Database(":memory:"));
  const turns: { turn: ChatTurn; cb: ChatCallbacks; steered: SteerInput[] }[] = [];
  const runtime = {
    name: "fake",
    kind: "claude-code",
    capabilities: { chat: true },
    chat(turn: ChatTurn, cb: ChatCallbacks) {
      const t = { turn, cb, steered: [] as SteerInput[] };
      turns.push(t);
      return {
        kill: () => queueMicrotask(() => cb.onFinish("aborted")),
        steer: async (input: SteerInput) => void t.steered.push(input),
        respond: (id: string, decision: string) => {
          cb.onEvent(JSON.stringify({ type: "approval_resolved", id, decision }));
          return true;
        },
      };
    },
  } as unknown as RuntimeAdapter;
  const bodies: { params: Record<string, string>; body: unknown }[] = [];
  const chat = async (req: Request & { params: Record<string, string> }) => {
    const body: unknown = await req.json();
    bodies.push({ params: req.params, body });
    const run = runs.start({ agent: "my-app/helper", runtime, turn: { message: "m", images: [], sessionId: "sess-0001", interactive: true, cwd: "/" } });
    return new Response("data: {}\n\n", { headers: { "x-run-id": run.id } });
  };
  return { runs, turns, bodies, port: sessionReplyPort({ chat, runs }), runtime };
}

const target = { kind: "session" as const, agent: "my-app/helper", session: "sess-0001" };

describe("a chat session as a reply target", () => {
  test("idle: a reply starts the next turn on the session, interactive; running: it is added to the turn", async () => {
    const h = harness();
    expect(await h.port.view(target)).toEqual({ title: "my-app/helper", state: "idle", url: "/?page=chat&agent=my-app%2Fhelper&session=sess-0001", waiting: [] });
    expect(await h.port.reply(target, "go on")).toEqual({ text: "a new turn started", how: "turn" });
    expect(h.bodies).toEqual([{ params: { app: "my-app", agent: "helper" }, body: { message: "go on", sessionId: "sess-0001", interactive: true } }]);
    expect((await h.port.view(target))!.state).toBe("running");
    expect(await h.port.reply(target, "and this")).toEqual({ text: "added to the running turn", how: "steer" });
    expect(h.turns[0]!.steered).toEqual([{ message: "and this" }]);
  });

  test("the running turn's approval is shown and answered; another session's run is refused", async () => {
    const h = harness();
    await h.port.reply(target, "start");
    const run = h.runs.running()[0]!;
    h.turns[0]!.cb.onEvent(JSON.stringify({ type: "approval_request", id: "a1", tool: "Bash", title: "Run ls" }));
    expect((await h.port.view(target))!.waiting).toEqual([{ run: run.id, id: "a1", tool: "Bash", title: "Run ls", detail: "" }]);
    expect(await h.port.answer({ ...target, session: "sess-0002" }, run.id, "a1", "allow")).toBe(false);
    expect(await h.port.answer(target, run.id, "a1", "allow")).toBe(true);
    expect((await h.port.view(target))!.waiting).toEqual([]);
  });

  test("a refusal of the chat route is the reply's error, with its status", async () => {
    const runs = new RunRegistry(new Database(":memory:"));
    const port = sessionReplyPort({ runs, chat: async () => Response.json({ ok: false, error: "unknown agent" }, { status: 404 }) });
    await expect(port.reply(target, "x")).rejects.toMatchObject({ message: "unknown agent", status: 404 });
  });
});
