import { type PendingRequest, type ReplyPort, type ReplyTarget, pendingOf } from "../notify/reply.ts";
import { RunStateError, type RunInfo, type RunRegistry } from "./runs.ts";
import type { Handler as ChatHandler } from "../http.ts";
import { startTurn } from "./turn.ts";

/**
 * A chat session as a notification's reply target (docs/notify.md#replying-from-the-inbox): an app's
 * notification names one of its own agents and a session, and a reply from the inbox is a message in
 * that session. While a turn runs there the message is added to it; otherwise it starts the next turn
 * through the agents' chat route, in process, interactive so its approvals can be answered from the
 * thread as from the chat.
 */
export function sessionReplyPort(opts: { chat: ChatHandler; runs: RunRegistry }): ReplyPort {
  const { chat, runs } = opts;
  const sessionOf = (target: ReplyTarget) => {
    if (target.kind !== "session") throw new Error("not a session");
    return target;
  };
  const running = (agent: string, session: string): RunInfo | undefined => runs.running().find((r) => r.agent === agent && (r.sessionId === session || r.sid === session));
  const waiting = (agent: string, session: string): PendingRequest[] => {
    const run = running(agent, session);
    return run ? runs.openRequests(run.id).flatMap((line) => pendingOf(run.id, line) ?? []) : [];
  };
  return {
    async view(target) {
      const { agent, session } = sessionOf(target);
      return { title: agent, state: running(agent, session) ? "running" : "idle", url: `/?page=chat&agent=${encodeURIComponent(agent)}&session=${encodeURIComponent(session)}`, waiting: waiting(agent, session) };
    },
    async reply(target, text) {
      const { agent, session } = sessionOf(target);
      const run = running(agent, session);
      if (run) {
        try {
          await runs.steer(run.id, { message: text });
          return { text: "added to the running turn", how: "steer" };
        } catch (e) {
          if (!(e instanceof RunStateError) || runs.get(run.id)?.status === "running") throw e;
          // The turn ended between the look and the message: start the next one.
        }
      }
      const turn = await startTurn(chat, agent, { message: text, sessionId: session, interactive: true });
      if (!turn.started) throw Object.assign(new Error(turn.reason.slice(0, 300) || `HTTP ${turn.status}`), { status: turn.status });
      return { text: "a new turn started", how: "turn" };
    },
    async answer(target, run, request, decision, answers, scope) {
      const { agent, session } = sessionOf(target);
      if (!waiting(agent, session).some((p) => p.run === run && p.id === request && (!scope || p.scopes?.includes(scope)))) return false;
      return scope ? runs.respond(run, request, decision, answers, scope) : runs.respond(run, request, decision, answers);
    },
    // "Allow for this session" from the thread, when the request offers it.
    scoped: true,
  };
}
